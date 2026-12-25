import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react';
import { getAccessGeneration } from '@/lib/library-access';
import { localReadingDay, queueReadingTime, syncReadingStats } from '@/lib/reading-stats';

const idleMs = 120_000;
const checkpointMs = 15_000;
const syncMs = 60_000;
const activityEvents = ['keydown', 'pointerdown', 'touchstart', 'touchmove', 'wheel'];

export function useReadingStatsSync(authenticated: boolean) {
  const [generation] = useState(getAccessGeneration);
  const retry = useRef(false);
  const flush = useCallback(async () => {
    if (authenticated) retry.current = !(await syncReadingStats(generation));
  }, [authenticated, generation]);

  useEffect(() => {
    if (!authenticated) return;
    const foreground = () => {
      if (document.visibilityState === 'visible') void flush();
    };
    void flush();
    const timer = window.setInterval(() => {
      if (retry.current) foreground();
    }, syncMs);
    window.addEventListener('online', flush);
    document.addEventListener('visibilitychange', foreground);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('online', flush);
      document.removeEventListener('visibilitychange', foreground);
    };
  }, [authenticated, flush]);
  return flush;
}

export function useReadingStats(bookId: string, active: boolean, authenticated: boolean) {
  const [generation] = useState(getAccessGeneration);
  const flush = useReadingStatsSync(authenticated);
  const upload = useEffectEvent(flush);

  useEffect(() => {
    if (!active || !bookId) return;
    const session = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;
    let nextSync = Date.now() + syncMs;
    let last = 0;
    let deadline = 0;
    let timer: number | undefined;
    let day = '';
    let duration = 0;
    let previous: string | undefined;

    function checkpoint(now: number) {
      const end = Math.min(now, deadline);
      while (last < end) {
        const date = new Date(last);
        const localDay = localReadingDay(date);
        if (localDay !== day) {
          day = localDay;
          duration = 0;
          previous = undefined;
        }
        // Calendar arithmetic respects daylight-saving changes on the reading device.
        const until = Math.min(end, date.setHours(24, 0, 0, 0));
        duration += until - last;
        last = until;
        if (duration >= 1000 && generation === getAccessGeneration()) {
          previous = queueReadingTime(generation, {
            session_id: session, book_id: bookId, day, duration_ms: duration,
          }, previous);
        }
      }
      last = now;
    }

    function pause() {
      if (timer === undefined) return;
      window.clearInterval(timer);
      timer = undefined;
      checkpoint(Date.now());
      if (previous) void upload();
    }

    function isForeground() {
      return document.visibilityState === 'visible' && document.hasFocus();
    }

    function tick() {
      const now = Date.now();
      if (!isForeground() || now >= deadline || now < last) {
        pause();
        return;
      }
      checkpoint(now);
      if (now >= nextSync) {
        nextSync = now + syncMs;
        void upload();
      }
    }

    function activity() {
      if (!isForeground()) return;
      const now = Date.now();
      if (timer === undefined) {
        last = now;
        timer = window.setInterval(tick, checkpointMs);
      } else if (now >= deadline) {
        // A throttled interval may not have fired before the first new gesture.
        checkpoint(now);
      }
      deadline = now + idleMs;
    }

    function visibility() {
      if (isForeground()) activity();
      else pause();
    }

    visibility();
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('blur', pause);
    window.addEventListener('focus', activity);
    window.addEventListener('pagehide', pause);
    window.addEventListener('pageshow', visibility);
    for (const event of activityEvents) {
      window.addEventListener(event, activity, { capture: true, passive: true });
    }
    return () => {
      pause();
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('blur', pause);
      window.removeEventListener('focus', activity);
      window.removeEventListener('pagehide', pause);
      window.removeEventListener('pageshow', visibility);
      for (const event of activityEvents) window.removeEventListener(event, activity, true);
    };
  }, [active, bookId, generation]);
}
