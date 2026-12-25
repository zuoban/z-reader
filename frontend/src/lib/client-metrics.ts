let enabled = false;
let inReader = false;
let openedAt: number | undefined;
let observer: PerformanceObserver | undefined;
let nextEvent = 0;
let nextTask = 0;

type ClientMetric = { reader_open: boolean } | { tts_first_audio_ms: number }
  | { reader_ready_ms: number } | { reader_interaction_ms: number } | { reader_long_task_ms: number };

function observeReader() {
  observer?.disconnect();
  observer = undefined;
  if (!enabled || !inReader || typeof PerformanceObserver === 'undefined') return;
  const types = PerformanceObserver.supportedEntryTypes;
  const current = new PerformanceObserver((list) => {
    if (observer !== current || !navigator.onLine || document.hidden) return;
    const now = performance.now();
    for (const entry of list.getEntries()) {
      const ms = Math.round(entry.duration);
      if (ms > 180_000) continue;
      if (entry.entryType === 'event' && now >= nextEvent &&
          'interactionId' in entry && Number(entry.interactionId) > 0) {
        nextEvent = now + 30_000;
        void reportClientMetric({ reader_interaction_ms: ms });
      } else if (entry.entryType === 'longtask' && now >= nextTask) {
        nextTask = now + 30_000;
        void reportClientMetric({ reader_long_task_ms: ms });
      }
    }
  });
  observer = current;
  if (types?.includes('event')) {
    const options = { type: 'event', durationThreshold: 16 };
    current.observe(options);
  }
  if (types?.includes('longtask')) current.observe({ type: 'longtask' });
}

export function trackReaderRoute(active: boolean) {
  inReader = active;
  openedAt = active && navigator.onLine && !document.hidden ? performance.now() : undefined;
  observeReader();
}

export function setClientMetricsEnabled(value: boolean) {
  if (!value) openedAt = undefined;
  if (enabled === value) return;
  enabled = value;
  observeReader();
}

// Reporting must never block playback, redirect on auth expiry, or queue offline data.
export async function reportClientMetric(metric: ClientMetric) {
  if ('reader_open' in metric && openedAt !== undefined) {
    const ms = Math.round(performance.now() - openedAt);
    openedAt = undefined;
    if (metric.reader_open && !document.hidden && ms <= 180_000) {
      void reportClientMetric({ reader_ready_ms: ms });
    }
  }
  if (!enabled || !navigator.onLine) return;
  try {
    await fetch('/api/client-metrics', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(metric),
      credentials: 'same-origin',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      keepalive: true,
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    // Best effort, without retries or recursive error reports.
  }
}
