import type { AgentTool } from './types';

export type ReplyPart = { text: string } | { tools: AgentTool[] };

function utf8Width(cp: number) {
  if (cp < 128) return 1;
  if (cp < 2048) return 2;
  return cp <= 65535 ? 3 : 4;
}

/** Rust records UTF-8 byte offsets in the original reply, including a possible <think> prefix.
 * Walk code points once; a malformed offset never splits a surrogate pair. */
export function replyParts(raw: string, text: string, tools: AgentTool[]): ReplyPart[] {
  if (!tools.length) return text ? [{ text }] : [];
  if (!tools.some(t => t.text_offset)) return text ? [{ tools }, { text }] : [{ tools }];
  const parts: ReplyPart[] = [];
  const prefix = raw.length - text.length;
  const offset = (tool: AgentTool) => Number.isSafeInteger(tool.text_offset) ? Math.max(0, tool.text_offset!) : 0;
  let bytes = 0, index = 0, start = 0;
  for (const tool of [...tools].sort((a, b) => offset(a) - offset(b))) {
    const target = offset(tool);
    while (index < raw.length && bytes < target) {
      const cp = raw.codePointAt(index)!;
      const width = utf8Width(cp);
      if (bytes + width > target) break;
      bytes += width;
      index += cp <= 65535 ? 1 : 2;
    }
    const end = Math.max(0, index - prefix);
    if (end > start) parts.push({ text: text.slice(start, end) });
    const prev = parts.at(-1);
    if (prev && 'tools' in prev) prev.tools.push(tool);
    else parts.push({ tools: [tool] });
    start = end;
  }
  if (start < text.length) parts.push({ text: text.slice(start) });
  return parts;
}
