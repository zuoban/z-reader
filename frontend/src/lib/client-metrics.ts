let enabled = false;

export function setClientMetricsEnabled(value: boolean) {
  enabled = value;
}

type ClientMetric = { reader_open: boolean } | { tts_first_audio_ms: number };

// Reporting must never block playback, redirect on auth expiry, or queue offline data.
export async function reportClientMetric(metric: ClientMetric) {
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
