// An MCP tool result as Pi tool output: text and images, with large results cut down and a note
// saying what was left out, so one query can't flood the context.

import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

export const MAX_ROWS = 100;
export const MAX_CHARS = 30_000;

export type PiContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
export type PiReply = { content: PiContent[]; isError: boolean };

export function toPiReply(result: CallToolResult): PiReply {
  const content = result.content.map((block): PiContent => {
    if (block.type === "text") return { type: "text", text: shapeText(block.text) };
    if (block.type === "image") return { type: "image", data: block.data, mimeType: block.mimeType };
    return { type: "text", text: shapeText(JSON.stringify(block)) };
  });
  if (content.length === 0 && result.structuredContent) content.push({ type: "text", text: shapeText(JSON.stringify(result.structuredContent)) });
  return { content, isError: result.isError === true };
}

export function errorReply(message: string): PiReply {
  return { content: [{ type: "text", text: message }], isError: true };
}

/** Keep the first `MAX_ROWS` of the longest row list in JSON, then at most `MAX_CHARS` characters. */
export function shapeText(text: string): string {
  const notes: string[] = [];
  let json: unknown;
  try { json = JSON.parse(text); } catch { json = undefined; }
  const total = json === undefined ? undefined : capLongestArray(json);
  if (total !== undefined) {
    text = JSON.stringify(json);
    notes.push(`Showing ${MAX_ROWS} of ${total} rows.`);
  }
  if (text.length > MAX_CHARS) {
    notes.push(`Showing the first ${MAX_CHARS.toLocaleString("en-US")} of ${text.length.toLocaleString("en-US")} characters.`);
    text = text.slice(0, MAX_CHARS);
  }
  if (notes.length === 0) return text;
  return `${text}\n\n[Result truncated by Daisy Bloom. ${notes.join(" ")} Add LIMIT, select fewer columns or aggregate to see the rest.]`;
}

// The longest array over MAX_ROWS within four levels, cut in place; returns its original length.
function capLongestArray(root: unknown): number | undefined {
  let longest: unknown[] | undefined;
  let level: unknown[] = [root];
  for (let depth = 0; depth < 4 && level.length > 0; depth++) {
    const next: unknown[] = [];
    for (const value of level) {
      if (Array.isArray(value)) {
        if (value.length > MAX_ROWS && value.length > (longest?.length ?? 0)) longest = value;
        next.push(...value.slice(0, MAX_ROWS));
      } else if (value && typeof value === "object") {
        next.push(...Object.values(value));
      }
    }
    level = next;
  }
  if (!longest) return;
  const total = longest.length;
  longest.length = MAX_ROWS;
  return total;
}
