import { useCallback, useEffect, useRef, useState } from 'react';
import { accessStorageKey, getAccessGeneration } from '@/lib/library-access';
import { parseReaderLocator } from '@/lib/reader-locator';

export interface ReaderPosition {
  cfi: string;
  percentage: number;
  chapter: string;
}

export interface HistoryEntry extends ReaderPosition {
  time: number;
  jump: boolean;
}

const LIMIT = 50;

function readEntries(key: string): HistoryEntry[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    if (!Array.isArray(stored)) return [];
    return stored.filter(item => item && typeof item.cfi === 'string' &&
      parseReaderLocator(item.cfi) && typeof item.chapter === 'string' &&
      Number.isFinite(item.percentage) && Number.isFinite(item.time)).slice(0, LIMIT);
  } catch {
    return [];
  }
}

export function useReaderHistory(bookId: string, { cfi, percentage, chapter }: ReaderPosition) {
  const [generation] = useState(getAccessGeneration);
  const key = accessStorageKey(`z-reader-history:${bookId}`, generation);
  const [entries, setEntries] = useState(() => readEntries(key));
  const [stack, setStack] = useState<ReaderPosition[]>([]);
  const [temporary, setTemporary] = useState(false);
  const current = useRef(entries);
  const pending = useRef<ReaderPosition | null>(null);

  const store = useCallback((next: HistoryEntry[]) => {
    if (getAccessGeneration() !== generation) return;
    current.current = next;
    setEntries(next);
    try {
      if (next.length) localStorage.setItem(key, JSON.stringify(next));
      else localStorage.removeItem(key);
      setTemporary(false);
    } catch {
      setTemporary(true);
    }
  }, [generation, key]);

  const record = useCallback((position: ReaderPosition, jump: boolean) => {
    if (!position.cfi) return;
    const last = current.current[0];
    // Coalesce ordinary page turns within a chapter, but preserve explicit jump origins.
    const replace = last && !last.jump && last.chapter === position.chapter;
    const next = current.current.filter((entry, index) =>
      !(replace && index === 0) && entry.cfi !== position.cfi);
    next.unshift({ ...position, time: Date.now(), jump });
    if (next.length > LIMIT) next.length = LIMIT;
    store(next);
  }, [store]);

  const flush = useCallback(() => {
    if (!pending.current) return;
    record(pending.current, false);
    pending.current = null;
  }, [record]);

  useEffect(() => {
    if (!cfi) return;
    pending.current = { cfi, percentage, chapter };
    const timer = window.setTimeout(flush, 1500);
    return () => window.clearTimeout(timer);
  }, [cfi, chapter, flush, percentage]);

  useEffect(() => {
    window.addEventListener('pagehide', flush);
    return () => {
      window.removeEventListener('pagehide', flush);
      flush();
    };
  }, [flush]);

  const capture = useCallback((origin = { cfi, percentage, chapter }) => {
    if (!origin.cfi) return;
    record(origin, true);
    if (pending.current?.cfi === origin.cfi) pending.current = null;
    setStack(previous => previous.at(-1)?.cfi === origin.cfi ? previous :
      [...previous.slice(1 - LIMIT), origin]);
  }, [cfi, chapter, percentage, record]);

  const pop = useCallback((origin: ReaderPosition) => {
    setStack(previous => previous.at(-1) === origin ? previous.slice(0, -1) : previous);
  }, []);
  const dismiss = useCallback(() => setStack([]), []);
  const clear = useCallback(() => {
    pending.current = null;
    dismiss();
    store([]);
  }, [dismiss, store]);

  return { entries, temporary, capture, previous: stack.at(-1), pop, dismiss, clear };
}
