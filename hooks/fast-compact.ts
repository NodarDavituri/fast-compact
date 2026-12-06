/**
 * The Claude Code side of fast-compact: `/fast-compact` (and `/fc`) cut old
 * tool output down to its start and end, Jev (when a key is set and
 * `provider` is not `none`) choosing which outputs stay whole, and save
 * everything cut to a file named in its place. Claude Code's own `/compact` is
 * left alone: this module's `session.compact` hook acts on the compaction its
 * own command asked for, and never hands that one to the built-in summary.
 * Auto-compaction is left alone too, unless `autoCompact` is on: then it is cut
 * the same way when that frees enough, and summarised by Claude Code
 * otherwise. Unless `meter` is off, what /fc would free is shown after each
 * turn.
 */
import type { EngineInterface, PluginOptions, Register } from 'claude-code';
import { applyCuts, decide, estimate, fresh, freshBatches, mostFreed, sizeOf, type Decision, type Estimate, type JevAccess } from '../src/compact.js';
import { fromApi, withoutHostText } from '../src/api.js';
import { DEFAULT_MODEL, ENDPOINTS, type Provider } from '../src/jev.js';
import { DEFAULT_OPTIONS, type Cut, type Message, type Options } from '../src/types.js';

/** Where the meter shows what /fc would free: nowhere, a line under the prompt, a file a status line reads, or both. */
type Meter = 'off' | 'prompt' | 'statusline' | 'both';

interface Settings {
  options: Options;
  /** `none` never asks Jev, even with a key set: the newest outputs are kept whole and nothing is sent. */
  provider: Provider | 'none';
  /** Why `provider` is `none` when it was not set to it: a value this plugin does not know. */
  providerNote?: string;
  url: string;
  model: string;
  apiKey?: string;
  autoCompact: boolean;
  meter: Meter;
}

function numberOption(options: PluginOptions, key: string, fallback: number): number {
  const value = options[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function booleanOption(options: PluginOptions, key: string, fallback: boolean): boolean {
  const value = options[key];
  return typeof value === 'boolean' ? value : fallback;
}

function stringOption(options: PluginOptions, key: string): string | undefined {
  const value = options[key];
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

export function settingsOf(options: PluginOptions): Settings {
  // Anything but a known provider sends nothing: a mistyped `none` must not reach OpenRouter.
  const named = stringOption(options, 'provider')?.toLowerCase();
  const provider = named === undefined || named === 'openrouter' ? 'openrouter' : named === 'typesafe' ? 'typesafe' : 'none';
  const meter = stringOption(options, 'meter')?.toLowerCase();
  const d = DEFAULT_OPTIONS;
  return {
    provider,
    providerNote: provider === 'none' && named !== 'none' && named !== 'off' ? `unknown provider "${named}"` : undefined,
    url: stringOption(options, 'baseUrl') ?? (provider === 'none' ? '' : ENDPOINTS[provider]),
    model: stringOption(options, 'model') ?? DEFAULT_MODEL,
    apiKey: stringOption(options, 'apiKey'),
    autoCompact: booleanOption(options, 'autoCompact', false),
    meter: meter === 'off' || meter === 'statusline' || meter === 'both' ? meter : 'prompt',
    options: {
      ...d,
      keepRecentCalls: Math.max(0, Math.floor(numberOption(options, 'keepRecentCalls', d.keepRecentCalls))),
      cutTo: Math.max(200, Math.floor(numberOption(options, 'cutTo', d.cutTo))),
      keepWhole: Math.min(1, Math.max(0, numberOption(options, 'keepWhole', d.keepWhole))),
      minKeepScore: Math.min(1, Math.max(0, numberOption(options, 'minKeepScore', d.minKeepScore))),
      cutInputs: booleanOption(options, 'cutInputs', d.cutInputs),
      sendSamples: booleanOption(options, 'sendSamples', d.sendSamples),
      resumeSafe: booleanOption(options, 'resumeSafe', d.resumeSafe),
    },
  };
}

function pct(part: number, whole: number): string {
  return whole === 0 ? '0%' : `${Math.round((100 * part) / whole)}%`;
}

function kchars(n: number): string {
  return n >= 10_000 ? `${Math.round(n / 1000)}k` : `${(n / 1000).toFixed(1)}k`;
}

/** The one-line account the person sees under the command. */
export function reportOf(decision: Decision, before: number, after: number, cuts: readonly Cut[], dir: string): string {
  const count = (kind: Cut['kind']): number => cuts.filter((c) => c.kind === kind).length;
  const cut = (kind: Cut['kind']): string => `${count(kind)} ${kind}${count(kind) === 1 ? '' : 's'} cut`;
  const parts = [
    cut('output'),
    decision.whole.size > 0
      ? `${decision.whole.size} kept whole ${decision.ranking === 'jev' ? 'on Jev’s ranking' : 'as the newest'}`
      : '',
    count('input') > 0 ? cut('input') : '',
    count('notice') > 0 ? cut('notice') : '',
  ].filter(Boolean);
  const jev = decision.jev
    ? `Jev ${decision.jev.model || 'answered'}: ${decision.jev.requests} request${decision.jev.requests === 1 ? '' : 's'}, ${(decision.jev.ms / 1000).toFixed(1)} s, $${decision.jev.cost.toFixed(4)}`
    : `no Jev (${decision.jevSkipped ?? 'not asked'}), newest kept whole`;
  return `${kchars(before)} → ${kchars(after)} chars (−${pct(before - after, before)}); ${parts.join(', ')}; ${jev}. Full text of every cut: ${dir}/`;
}

/**
 * The instructions the scheduled `/compact` carries. A main-conversation
 * compaction whose instructions start with it is this plugin's, whatever else
 * is pending: it is answered here, never handed to the built-in summary.
 */
export const MARKER = '[fast-compact]';

export function markerOf(focus: string): string {
  return focus ? `${MARKER} ${focus}` : MARKER;
}

/** The focus a marked compaction carries ('' for none), or undefined for one that is not marked. */
export function focusOf(instructions: string | undefined): string | undefined {
  const text = instructions?.trimStart() ?? '';
  return text.startsWith(MARKER) ? text.slice(MARKER.length).trim() : undefined;
}

/** A /fc whose /compact has not settled holds off another; one stuck this long is let go. */
const STUCK_MS = 120_000;
/** The longest one Jev request may wait, and what is kept back of the hook's 10 s budget. */
const JEV_WAIT_MS = 6_000;
const BUDGET_RESERVE_MS = 2_500;
/** Characters per archive file: at most 3 MB of UTF-8 whatever the text (the host refuses writes over 4 MiB). */
const PART_CHARS = 1_000_000;

/** A short, stable hash of `text` (FNV-1a, 8 hex digits). */
function hashOf(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(16).padStart(8, '0');
}

/** `text` in pieces of at most `size` characters, never splitting a surrogate pair. */
function parts(text: string, size: number): string[] {
  const out: string[] = [];
  for (let at = 0; at < text.length; ) {
    let end = Math.min(text.length, at + size);
    const last = text.charCodeAt(end - 1);
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
    out.push(text.slice(at, end));
    at = end;
  }
  return out.length > 0 ? out : [''];
}

/**
 * An auto-compaction is answered with cuts only when they free at least this
 * share of the conversation: with less, the context stays near Claude Code's
 * threshold and it would compact again a few turns later, so its summary runs.
 */
const AUTO_MIN_FREED = 0.2;
/** Under this many tokens, the meter shows nothing. */
const METER_MIN_TOKENS = 2_000;
/** The meter's line says how to hide it this many times a session, then drops the hint. */
const METER_HINTS = 3;

/** Whether this is the main conversation's auto-compaction, and `autoCompact` gives it to this plugin. */
function takesAuto(settings: Settings, e: { trigger: string; agentId?: string }): boolean {
  return settings.autoCompact && e.trigger === 'auto' && !e.agentId;
}

/** What the log says when the compaction /fc scheduled never reached this plugin, after which /fc is off for the session. */
export const MISSED =
  'the compaction did not reach fast-compact, so Claude Code ran its own /compact instead and nothing was cut by this plugin. ' +
  'Where an organization manages Claude Code, plugins you install yourself get no compaction hooks; /fc is off for this session.';

/** The meter's line under the prompt, kept short: what /fc would free, its share of the window, and (with `hint`) how to hide it. */
export function meterLine(freed: Estimate, window?: number, hint = true): string {
  const share = window ? Math.round((100 * freed.tokens) / window) : 0;
  return `/fc frees ~${kchars(freed.tokens)} tokens${share > 0 ? ` (${share}%)` : ''}${hint ? ' · hide: /plugin configure fast-compact → meter' : ''}`;
}

/**
 * Shows what /fc would free (`freed` undefined clears it): a line under the
 * prompt, the token count in ~/.claude/fast-compact/meter/<session id> for a
 * status line command to read, or both.
 */
// ponytail: one small meter file per session, never deleted ($.fs has no delete)
async function showMeter($: EngineInterface, meter: Meter, freed: Estimate | undefined, window?: number, hint?: boolean): Promise<void> {
  try {
    if (meter === 'prompt' || meter === 'both') {
      $.ui.status(freed ? meterLine(freed, window, hint) : undefined);
    }
    if (meter === 'statusline' || meter === 'both') {
      const home = (await $.env.get('HOME')) ?? '';
      await $.fs.write(`${home}/.claude/fast-compact/meter/${await $.session.id()}`, freed ? String(freed.tokens) : '');
    }
  } catch {
    // the meter is a convenience; it never gets in the way of the session
  }
}

export const register: Register = (on, options) => {
  const settings = settingsOf(options);
  /** The /fc whose scheduled /compact has not settled yet. */
  let running: { at: number } | undefined;
  /** What the last compaction did, logged once the /compact it rode on has finished (a log line written during a compaction is lost with the screen). */
  let report: string | undefined;
  /** A /fc's compaction ran without reaching this plugin (an organization-managed Claude Code): /fc is refused and the meter hidden from then on. */
  let missed = false;
  /** Meter lines shown so far, the first METER_HINTS saying how to hide it. */
  let lines = 0;

  on('session.start', async ($, e, next) => {
    const started = await next(e);
    await $.command.register({
      name: 'fast-compact',
      description: 'Cut old tool output to its start and end, every cut saved to a file; /compact is untouched',
      argumentHint: '[what to keep]',
    });
    await $.command.register({
      name: 'fc',
      description: 'fast-compact: cut old tool output to its start and end, every cut saved',
      argumentHint: '[what to keep]',
    });
    return started;
  });

  // The host refuses a compaction started inside a command's own hook (the
  // command holds the turn) and skips this plugin's hooks on one it starts
  // itself, so the command schedules Claude Code's own /compact, marked, for
  // the moment after it returns; the session.compact hook below answers it.
  on('command.run', async ($, e, next) => {
    if (e.command !== 'fast-compact' && e.command !== 'fc') return next(e);
    if (missed) return { text: 'off for this session: its compaction did not reach this plugin last time (see the line above)' };
    const now = await $.clock.now();
    if (running && now - running.at < STUCK_MS) return { text: 'a compaction is already running' };
    const focus = e.args.trim();
    const mine = { at: now };
    running = mine;
    report = undefined;
    $.clock.after(0, () => {
      $.command
        .run({ command: 'compact', args: markerOf(focus) })
        .then(() => {
          if (report === undefined) missed = true;
          $.ui.log(report ?? MISSED);
        })
        .catch((error: unknown) => {
          $.ui.log(`could not compact (${error instanceof Error ? error.message : String(error)})`);
        })
        .finally(() => {
          report = undefined;
          if (running === mine) running = undefined;
        });
    });
    return { text: `compacting${focus ? ` (keeping: ${focus})` : ''}…` };
  });

  // After each turn: what /fc would free now, worked out without Jev, so no
  // request is made. A measurement where only the rate limits or the cost moved
  // leaves the line as it is, sparing a read of the conversation. The API form
  // is what the context holds; the rows form is the whole transcript, history
  // earlier compactions removed included. The host's text in it is left out
  // (see withoutHostText), and the estimate never shows more than the context
  // holds.
  on('session.measure', async ($, e, next) => {
    const result = await next(e);
    if (settings.meter !== 'off' && missed) await showMeter($, settings.meter, undefined);
    else if (settings.meter !== 'off' && e.changed.includes('context')) {
      const freed = await $.session
        .messages({ as: 'api' })
        .then((messages) => estimate(withoutHostText(fromApi(messages)), settings.options))
        .then((f) => (e.context.tokens !== undefined && f.tokens > e.context.tokens ? { ...f, tokens: e.context.tokens } : f))
        .catch(() => undefined);
      const shown = freed && freed.tokens >= METER_MIN_TOKENS ? freed : undefined;
      await showMeter($, settings.meter, shown, e.context.window, lines < METER_HINTS);
      if (shown) lines++;
    }
    return result;
  });

  on('session.compact', async ($, e, next) => {
    // Any compaction changes what /fc could free; the next turn measures again.
    if (!e.agentId && e.trigger !== 'precompute') await showMeter($, settings.meter, undefined);
    // Ours is the main conversation's manual or plugin compaction carrying the
    // marker (the scheduled /compact arrives as `manual` in 2.1.283), and its
    // auto-compaction when `autoCompact` is on; precompute and subagent
    // compactions, and every other one, pass on.
    const auto = takesAuto(settings, e);
    const mainManual = !e.agentId && (e.trigger === 'plugin' || e.trigger === 'manual');
    const focus = auto ? '' : mainManual ? focusOf(e.instructions) : undefined;
    if (focus === undefined) return next(e);
    const messages = e.messages as readonly Message[];
    // $.clock.sleep counts against the hook's 10 s budget ($.http.fetch does
    // not), so Jev's waits are sized from what is left, keeping a reserve for
    // the archive writes; running short only means ranking newest first.
    const left = (): number => next.budget.remainingMs;

    const home = (await $.env.get('HOME')) ?? '';
    const sessionId = await $.session.id();
    const dir = `${home}/.claude/fast-compact/${sessionId}`;
    const now = new Date(await $.clock.now()).toISOString();
    const stamp = now.replace(/[-:]/g, '').slice(0, 15);

    const off = settings.provider === 'none';
    let apiKey = off ? undefined : settings.apiKey;
    if (!apiKey && !off) {
      apiKey =
        settings.provider === 'typesafe'
          ? await $.env.get('TYPESAFE_API_KEY')
          : await $.env.get('OPENROUTER_API_KEY');
    }
    if (!apiKey && !off) {
      const env = (await $.settings.read())['env'];
      const name = settings.provider === 'typesafe' ? 'TYPESAFE_API_KEY' : 'OPENROUTER_API_KEY';
      const value = env && typeof env === 'object' ? (env as Record<string, unknown>)[name] : undefined;
      if (typeof value === 'string' && value) apiKey = value;
    }
    const jev: JevAccess | undefined = apiKey
      ? {
          config: { url: settings.url, apiKey, model: settings.model },
          now: () => $.clock.now(),
          transport: {
            post: async (url, headers, body) => {
              const wait = Math.min(JEV_WAIT_MS, left() - BUDGET_RESERVE_MS);
              if (wait < 1000) throw new Error('no time left in the hook budget');
              const stop = new AbortController();
              const timedOut = { status: 0, text: '' };
              try {
                const answer = await Promise.race([
                  $.http.fetch(url, { method: 'POST', headers, body }).then((r) => ({ status: r.status, text: r.text })),
                  $.clock.sleep(wait, { signal: stop.signal }).then(
                    () => timedOut,
                    () => timedOut,
                  ),
                ]);
                if (answer === timedOut) throw new Error(`no answer in ${(wait / 1000).toFixed(1)} s`);
                return answer;
              } finally {
                stop.abort();
              }
            },
            sleep: (ms) => $.clock.sleep(Math.max(0, Math.min(ms, left() - BUDGET_RESERVE_MS - 1000))),
          },
        }
      : undefined;

    const before = sizeOf(messages);
    const enough = (after: number): boolean => before - after >= AUTO_MIN_FREED * before;
    // An auto-compaction that even cutting everything would not shrink enough goes to the summary before Jev is asked.
    if (auto && !enough(before - mostFreed(messages, settings.options))) return next(e);
    const decision = await decide(messages, settings.options, off ? (settings.providerNote ?? 'provider none') : jev, focus || undefined);
    // An auto-compaction the cuts would not shrink enough goes to Claude Code's summary.
    if (auto && !enough(sizeOf(applyCuts(messages, decision.cuts, () => '', settings.options)))) return next(e);
    if (decision.cuts.length === 0) {
      const why = `nothing old enough and long enough to cut (the newest ${settings.options.keepRecentCalls} tool calls are kept as they are)`;
      report = why;
      return { skip: why };
    }

    // A key carries a tool_use_id and, for an input, the field name (an MCP
    // tool's own): only safe characters reach the file name, and a key that
    // had others gets a hash of itself, so `a/b` and `a_b` never share a file.
    const pathOf = (cut: Cut): string => {
      const key = cut.kind === 'notice' ? `${stamp}-${cut.key}` : cut.key;
      const safe = key.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '_');
      return `${dir}/${cut.kind}-${safe === key ? safe : `${safe}-${hashOf(key)}`}.txt`;
    };
    const partsOf = new Map<Cut, number>();
    const whereOf = (cut: Cut): string => {
      const n = partsOf.get(cut) ?? 1;
      return n > 1 ? `${pathOf(cut)} (continued in .part2 to .part${n} beside it)` : pathOf(cut);
    };
    const saved: Cut[] = [];
    await Promise.all(
      decision.cuts.map(async (cut) => {
        try {
          const pieces = parts(cut.original, PART_CHARS);
          for (const [i, piece] of pieces.entries()) {
            await $.fs.write(i === 0 ? pathOf(cut) : `${pathOf(cut)}.part${i + 1}`, piece);
          }
          partsOf.set(cut, pieces.length);
          saved.push(cut);
        } catch {
          // not saved, so not cut; counted in the report
        }
      }),
    );
    const unsaved = decision.cuts.length - saved.length;
    if (saved.length === 0) {
      if (auto) return next(e);
      report = `nothing cut: none of the ${unsaved} full texts could be saved under ${dir}/`;
      return { skip: 'the full texts could not be saved' };
    }

    const cut = applyCuts(messages, saved, whereOf, settings.options);
    const compacted = settings.options.resumeSafe ? fresh(cut) : freshBatches(cut);
    const after = sizeOf(compacted);
    if (auto && !enough(after)) return next(e);
    report = reportOf(decision, before, after, saved, dir) + (unsaved > 0 ? ` ${unsaved} left uncut: their full text could not be saved.` : '');

    // One ledger per month keeps each file far below the host's 4 MiB read limit.
    const ledger = `${home}/.claude/fast-compact/ledger-${now.slice(0, 7)}.jsonl`;
    const line = JSON.stringify({
      at: now,
      session: sessionId,
      trigger: auto ? 'auto' : 'fc',
      before,
      after,
      outputs: saved.filter((c) => c.kind === 'output').length,
      inputs: saved.filter((c) => c.kind === 'input').length,
      notices: saved.filter((c) => c.kind === 'notice').length,
      unsaved,
      whole: decision.whole.size,
      ranking: decision.ranking,
      jev: decision.jev
        ? { model: decision.jev.model, requests: decision.jev.requests, ms: decision.jev.ms, cost: decision.jev.cost, stage: decision.jev.stage, redacted: decision.jev.redacted }
        : { skipped: decision.jevSkipped },
      provider: settings.provider,
    });
    try {
      const previous = (await $.fs.exists(ledger)) ? await $.fs.read(ledger) : '';
      await $.fs.write(ledger, `${previous}${line}\n`);
    } catch {
      // the ledger is a convenience; a compaction never fails over it
    }
    return { messages: compacted };
  }).catch((_$, e, next) => {
    // A failure on this plugin's own compaction answers a skip, never the
    // built-in summary; one on a compaction it passed on stands as it was.
    // An auto-compaction it took goes to the summary: a skip would leave the
    // context full.
    if (next.called) return undefined;
    if (takesAuto(settings, e)) return next(e);
    const why = `failed (${next.error.kind}${next.error.message ? `: ${next.error.message}` : ''}); nothing was cut`;
    report = why;
    return { skip: `fast-compact ${why}` };
  });
};
