import { assertCurrentAccess } from '@/lib/auth-api';
import { t } from '@/locales';
import type { ContentSearchStreamEvent } from '@/lib/api';

const MAX_SEARCH_EVENT_CHARS = 4 * 1024 * 1024;

export async function consumeContentSearchStream(
  res: Response,
  generation: string | null,
  callbacks: { onEvent: (event: ContentSearchStreamEvent) => void },
  signal?: AbortSignal,
): Promise<void> {
  const emitLine = (line: string) => {
    if (line.length > MAX_SEARCH_EVENT_CHARS) throw new Error(t('书内搜索响应过大'));
    const trimmed = line.trim();
    if (!trimmed) return false;
    let event: ContentSearchStreamEvent;
    try {
      event = JSON.parse(trimmed);
    } catch {
      return false;
    }
    if (!event || !['progress', 'results', 'done'].includes(event.type)) return false;
    assertCurrentAccess(generation);
    callbacks.onEvent(event);
    return event.type === 'done' || signal?.aborted;
  };

  let buffer = '';
  const consume = (chunk: string, final = false) => {
    if (signal?.aborted) return true;
    assertCurrentAccess(generation);
    let start = 0;
    let newline = chunk.indexOf('\n');
    while (newline >= 0) {
      if (emitLine(buffer + chunk.slice(start, newline))) return true;
      buffer = '';
      start = newline + 1;
      newline = chunk.indexOf('\n', start);
    }
    buffer += chunk.slice(start);
    if (buffer.length > MAX_SEARCH_EVENT_CHARS) throw new Error(t('书内搜索响应过大'));
    if (final) emitLine(buffer);
    return final;
  };

  if (!res.body) {
    consume(await res.text(), true);
    return;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let ended = false;
  const cancel = () => {
    if (ended) return;
    ended = true;
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    while (!signal?.aborted) {
      const { done, value } = await reader.read();
      if (done) ended = true;
      if (consume(decoder.decode(value, { stream: !done }), done)) return;
    }
  } finally {
    signal?.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}
