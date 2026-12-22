/** Splits what has arrived into complete `data:` messages and the remainder. */
export function readSseBuffer(buffer: string): { messages: unknown[]; rest: string } {
  const blocks = buffer.split('\n\n');
  const rest = blocks.pop() ?? '';
  const messages: unknown[] = [];
  for (const block of blocks) {
    const data = block
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .join('\n');
    if (!data) continue;
    try {
      messages.push(JSON.parse(data));
    } catch {
      // A damaged message is skipped; the next one replaces it.
    }
  }
  return { messages, rest };
}
