/**
 * The conversation in Messages API form (`$.session.messages({ as: "api" })`:
 * what the next request is built from, the last compaction's summary in place
 * of what it replaced) read into the shape the rest of `src/` works on.
 *
 * The rows form (`$.session.messages()`) is the transcript so far, history an
 * earlier compaction removed included, so a meter reading it counts outputs
 * that are no longer in the context.
 */
import { isHostText } from './text.js';
import type { Message, ToolResult, ToolUse } from './types.js';

/** One content block as the API holds it: `type` names its kind, the rest are that kind's fields. */
export interface ApiBlock {
  type: string;
  [field: string]: unknown;
}

export interface ApiMessage {
  role: 'user' | 'assistant';
  content: readonly ApiBlock[];
}

function stringOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** A tool_result's content as the model reads it: its text parts, other parts by kind. */
function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part: ApiBlock) => (part?.type === 'text' ? stringOf(part.text) : `[${String(part?.type)}]`))
    .join('\n');
}

/**
 * One assistant message keeps all its text and every tool call (thinking left
 * out). A user message becomes one message for its tool results and one per
 * text block, as the hook's shape has it: the engine joins a reminder and a
 * prompt into one API message, and read as one text a prompt would pass for
 * a host notice.
 */
export function fromApi(messages: readonly ApiMessage[]): Message[] {
  const out: Message[] = [];
  for (const message of messages) {
    const blocks = Array.isArray(message.content) ? message.content : [];
    if (message.role === 'assistant') {
      const text = blocks.filter((b) => b.type === 'text').map((b) => stringOf(b.text)).join('\n');
      const toolUses: ToolUse[] = blocks
        .filter((b) => b.type === 'tool_use' && typeof b.id === 'string')
        .map((b) => ({
          tool_use_id: b.id as string,
          tool: stringOf(b.name),
          input: b.input && typeof b.input === 'object' ? (b.input as Record<string, unknown>) : {},
        }));
      if (text || toolUses.length > 0) out.push({ role: 'assistant', text, toolUses });
      continue;
    }
    const toolResults: ToolResult[] = blocks
      .filter((b) => b.type === 'tool_result' && typeof b.tool_use_id === 'string')
      .map((b) => ({ tool_use_id: b.tool_use_id as string, text: resultText(b.content), isError: b.is_error === true }));
    if (toolResults.length > 0) out.push({ role: 'user', text: '', toolUses: [], toolResults });
    for (const block of blocks) {
      if (block.type === 'text' && stringOf(block.text)) out.push({ role: 'user', text: stringOf(block.text), toolUses: [] });
      else if (block.type === 'image' || block.type === 'document') out.push({ role: 'user', text: `[${block.type}]`, toolUses: [] });
    }
  }
  return out;
}

/**
 * The messages less the host's text, for the meter. The API form carries what
 * the engine attaches at request time (files it re-read after a compaction,
 * tool and skill listings) as reminder text a compaction hook never receives,
 * so /fc cannot cut it; counted as notices, it made the meter promise several
 * times what /fc freed. Host notices the transcript does hold go uncounted
 * too: the meter stays at or under what /fc frees.
 */
export function withoutHostText(messages: readonly Message[]): Message[] {
  return messages.filter((m) => m.role !== 'user' || (m.toolResults?.length ?? 0) > 0 || !isHostText(m.text));
}
