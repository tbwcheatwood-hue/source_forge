/** Rough, provider-independent token estimation used for context budgeting and UI display. */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  // ~4 characters per token is a safe average for code and plain text.
  return Math.ceil(text.length / 4);
}

export function estimateContentTokens(content: unknown): number {
  if (typeof content === 'string') return estimateTokens(content);
  if (Array.isArray(content)) {
    let sum = 0;
    for (const part of content) {
      if (part && typeof part === 'object') {
        const p = part as { type?: string; text?: string; image_url?: { url?: string } };
        if (typeof p.text === 'string') sum += estimateTokens(p.text);
        else if (p.type === 'image_url') sum += 256;
      }
    }
    return sum;
  }
  return 0;
}

export function estimateMessageTokens(messages: { content?: unknown; tool_calls?: unknown }[]): number {
  let total = 0;
  for (const m of messages) {
    total += 4 + estimateContentTokens(m.content);
    if (m.tool_calls) total += estimateTokens(JSON.stringify(m.tool_calls));
  }
  return total;
}

/** Token estimate for outgoing tool definitions (schemas are sent on every request). */
export function estimateToolTokens(tools: unknown[]): number {
  if (!tools.length) return 0;
  return Math.ceil(JSON.stringify(tools).length / 4) + tools.length * 8;
}
