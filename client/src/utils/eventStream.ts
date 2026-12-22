// Server-sent events over fetch, because EventSource cannot send the login
// token. Reconnects by itself; close() ends it for good.
import { authFetch } from './authFetch';
import { readSseBuffer } from './sseBuffer';

export type StreamState = 'connecting' | 'open' | 'retrying';

const MAX_RETRY_MS = 30_000;
// The server writes at least a ping every 20 s; longer silence is a dead connection.
const SILENCE_MS = 60_000;

export function openEventStream(
  url: string,
  onMessage: (message: any) => void,
  onState: (state: StreamState, error?: string) => void = () => undefined,
): () => void {
  let closed = false;
  let controller: AbortController | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let delay = 1000;

  const connect = async () => {
    if (closed) return;
    controller = new AbortController();
    onState('connecting');
    let failure: string | undefined;
    let quiet: ReturnType<typeof setTimeout> | null = null;
    const heard = () => {
      if (quiet) clearTimeout(quiet);
      const current = controller;
      quiet = setTimeout(() => current?.abort(), SILENCE_MS);
    };
    try {
      heard();
      const response = await authFetch(url, { signal: controller.signal, cache: 'no-store' });
      if (!response.ok || !response.body) {
        const body = await response.json().catch(() => null);
        failure = body?.error || `The server answered HTTP ${response.status}`;
      } else {
        onState('open');
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done || closed) break;
          heard();
          const parsed = readSseBuffer(buffer + decoder.decode(value, { stream: true }));
          buffer = parsed.rest;
          for (const message of parsed.messages) {
            onMessage(message);
            const kind = (message as { type?: string } | null)?.type;
            // 'ended' is deliberate: the reader is asked before it goes on. A
            // refusal ('error') is retried, ever more slowly.
            if (kind === 'ended') closed = true;
            else if (kind !== 'error') delay = 1000;
          }
        }
      }
    } catch (err) {
      failure = err instanceof Error ? err.message : 'Connection lost';
    }
    if (quiet) clearTimeout(quiet);
    if (closed) {
      controller?.abort();
      return;
    }
    onState('retrying', failure);
    timer = setTimeout(connect, delay);
    delay = Math.min(MAX_RETRY_MS, delay * 2);
  };

  void connect();
  return () => {
    closed = true;
    if (timer) clearTimeout(timer);
    controller?.abort();
  };
}
