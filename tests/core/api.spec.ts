import { describe, expect, test } from 'bun:test';
import { type ApiMessage, fromApi, withoutHostText } from '../../src/api.js';
import { estimate } from '../../src/compact.js';
import { DEFAULT_OPTIONS, type Message } from '../../src/types.js';
import { big, session } from './fixtures.js';

/** Hook-shaped messages in Messages API form, one API message per message. */
function toApi(messages: readonly Message[]): ApiMessage[] {
  return messages.map((m) => ({
    role: m.role,
    content: [
      ...(m.text ? [{ type: 'text', text: m.text }] : []),
      ...m.toolUses.map((u) => ({ type: 'tool_use', id: u.tool_use_id, name: u.tool, input: u.input })),
      ...(m.toolResults ?? []).map((r) => ({ type: 'tool_result', tool_use_id: r.tool_use_id, content: r.text, is_error: r.isError })),
    ],
  }));
}

describe('fromApi', () => {
  test('an assistant message keeps all its text and every tool call, thinking left out', () => {
    const [m] = fromApi([
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'hmm', signature: 's' },
          { type: 'text', text: 'Reading both.' },
          { type: 'tool_use', id: 'toolu_a', name: 'Read', input: { file_path: '/a' } },
          { type: 'tool_use', id: 'toolu_b', name: 'Read', input: { file_path: '/b' } },
        ],
      },
    ]);
    expect(m).toEqual({
      role: 'assistant',
      text: 'Reading both.',
      toolUses: [
        { tool_use_id: 'toolu_a', tool: 'Read', input: { file_path: '/a' } },
        { tool_use_id: 'toolu_b', tool: 'Read', input: { file_path: '/b' } },
      ],
    });
  });

  test('a user message: its tool results together, each text block apart, so a prompt is never read as a notice', () => {
    const out = fromApi([
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_a', content: 'plain' },
          { type: 'tool_result', tool_use_id: 'toolu_b', content: [{ type: 'text', text: 'part' }, { type: 'image', source: {} }], is_error: true },
          { type: 'text', text: '<system-reminder>todo list</system-reminder>' },
          { type: 'text', text: 'Now fix it.' },
        ],
      },
    ]);
    expect(out).toEqual([
      {
        role: 'user',
        text: '',
        toolUses: [],
        toolResults: [
          { tool_use_id: 'toolu_a', text: 'plain', isError: false },
          { tool_use_id: 'toolu_b', text: 'part\n[image]', isError: true },
        ],
      },
      { role: 'user', text: '<system-reminder>todo list</system-reminder>', toolUses: [] },
      { role: 'user', text: 'Now fix it.', toolUses: [] },
    ]);
  });

  test('round trip: the estimate over the API form matches the hook shape', async () => {
    const messages = session(8, 12);
    expect(await estimate(fromApi(toApi(messages)), DEFAULT_OPTIONS)).toEqual(await estimate(messages, DEFAULT_OPTIONS));
  });

  test('after a compaction the API form holds only the summary and what followed it, so the estimate counts only that', async () => {
    const before = session(8, 12);
    const summary: Message = { role: 'user', text: 'This session is being continued from a previous conversation. Summary: …', toolUses: [] };
    const after = session(0, 12);
    const transcript = await estimate([...before, summary, ...after], DEFAULT_OPTIONS);
    const context = await estimate(fromApi(toApi([summary, ...after])), DEFAULT_OPTIONS);
    expect(transcript.tokens).toBeGreaterThan(2_000);
    expect(context.tokens).toBe(0);
  });

  test('what the engine attaches at request time is not counted: /fc never receives it', async () => {
    const attached = `<system-reminder>\nResult of calling the Read tool:\n${big('restored', 8_000)}\n</system-reminder>`;
    const api = toApi(session(0, 12));
    api.splice(1, 0, { role: 'user', content: [{ type: 'text', text: attached }, { type: 'text', text: 'Now fix it.' }] });
    const messages = fromApi(api);
    expect((await estimate(messages, DEFAULT_OPTIONS)).tokens).toBeGreaterThan(0);
    expect(withoutHostText(messages).some((m) => m.text === 'Now fix it.')).toBe(true);
    expect((await estimate(withoutHostText(messages), DEFAULT_OPTIONS)).tokens).toBe(0);
  });
});
