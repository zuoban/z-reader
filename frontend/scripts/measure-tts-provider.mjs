// Explicit opt-in only. Generic samples contain no book or account content.
// TTS_BENCH_TOKEN is the complete Authorization header value, passed unchanged.
// Supply "Bearer <token>" for bearer authentication, or a raw session token if required.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const shortPassages = [
  '春天的清晨，阳光照亮远处的山坡。微风吹过树梢，河水缓缓流向大海。',
  '午后的天空清澈明亮。小鸟停在枝头，花园里传来轻轻的脚步声。',
];

const longPassages = [
  `${shortPassages[0]}小路尽头，村庄渐渐醒来。`,
  [
    '雨停以后，村口的石桥泛着湿润的光。有人沿河往山上走，听见林间传出清亮的鸟鸣。',
    '走进树林，石板路忽然变窄，两旁的树影落在脚边。远处有人牵着一条小狗，慢慢越过木桥。',
    '再往前是一片开阔的草地。青草闻起来像刚切开的苹果，花瓣上的水珠在晨光中逐渐蒸发。',
    '山脚下的木屋开了一扇窗。窗台上摆着一把蓝色的茶壶，炉上的水已经沸腾，白雾飘进院子。',
    '屋主人端着热水走出门，坐在台阶上读一封朋友寄来的信。信上说，海边的天色终于放晴。',
    '到了中午，路上的积水一点点干透。邮车沿着山道经过，几户人家打开院门，等候当天的报纸。',
    '孩子们从学校回来，摘下书包就跑向草地。大人把晾好的衣服叠齐，准备一起吃刚做好的午饭。',
    '山谷渐渐安静下来。河水带着几片落叶流过石桥，绕过村外的田野，消失在远处的弯道。',
  ].join(''),
];

// Nearest-rank percentiles. With a single round both resolve to that observation.
export function summarize(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    p50: sorted[Math.ceil(sorted.length * 0.50) - 1],
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
  };
}

export function aggregateObservations({ scenario, cache, rounds, passageCount, observations }) {
  return {
    ok: true,
    scenario,
    cache,
    rounds,
    samples: rounds * passageCount,
    ...(rounds === 1 ? observations[0] : {}),
    firstAudioPlayingMsPercentiles: summarize(observations.map(item => item.firstAudioPlayingMs)),
    firstByteMsPercentiles: summarize(observations.map(item => item.firstByteMs[0])),
    interChunkGapMsPercentiles: summarize(observations.map(item => item.interChunkGapMs)),
    firstSynthesisMsPercentiles: summarize(observations.map(item => item.synthesisRequestMs[0])),
    nextSynthesisMsPercentiles: summarize(observations.map(item => item.synthesisRequestMs[1])),
    prefetchReadyRounds: observations.filter(item => item.secondReadyBeforeFirstEnded).length,
  };
}

// Self-contained browser evaluation entry point. Accepts an optional `env` override
// for deterministic unit tests without launching Chromium.
export async function runMeasurementInPage({
  endpoint,
  authorization,
  passages,
  rounds,
  bypassCache,
  env,
}) {
  const runtime = env ?? globalThis;
  const {
    fetch: fetchImpl,
    Audio: AudioCtor,
    MediaSource: MediaSourceCtor,
    ManagedMediaSource: ManagedMediaSourceCtor,
    Blob: BlobCtor,
    URL: URLImpl,
    performance: perf,
    AbortSignal: AbortSignalImpl,
  } = runtime;

  const audio = new AudioCtor();
  const urls = [];
  const observations = [];
  let stage = 'synthesis';
  const round = value => Math.round(value * 10) / 10;

  const getMediaSourceCtor = () => {
    if (
      typeof MediaSourceCtor !== 'undefined' &&
      typeof MediaSourceCtor.isTypeSupported === 'function' &&
      MediaSourceCtor.isTypeSupported('audio/mpeg')
    ) {
      return MediaSourceCtor;
    }
    if (
      typeof ManagedMediaSourceCtor !== 'undefined' &&
      typeof ManagedMediaSourceCtor.isTypeSupported === 'function' &&
      ManagedMediaSourceCtor.isTypeSupported('audio/mpeg')
    ) {
      return ManagedMediaSourceCtor;
    }
    return null;
  };

  const canStreamMediaSource = response => {
    if (!response.body || typeof response.body.getReader !== 'function') return false;
    if (response.headers?.get('X-TTS-Cache') === 'hit') return false;
    const contentType = response.headers?.get('Content-Type')?.split(';', 1)[0]?.trim()?.toLowerCase() ?? '';
    const isMP3 = !contentType || contentType === 'audio/mpeg' || contentType === 'application/octet-stream';
    return isMP3 && getMediaSourceCtor() !== null;
  };

  const fetchAudio = async text => {
    const started = perf.now();
    const ssml = '<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" ' +
      'xml:lang="zh-CN"><voice name="zh-CN-XiaoyiNeural">' + text + '</voice></speak>';
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignalImpl.timeout(65_000),
      headers: { 'Content-Type': 'application/json', Authorization: authorization },
      body: JSON.stringify({
        ssml,
        output_format: 'audio-16khz-32kbitrate-mono-mp3',
        refresh_audio: bypassCache || undefined,
      }),
    });
    if (!response.ok) throw new Error('synthesis-failed');
    return { response, started };
  };

  const consumeToBlob = async (response, started, roundCleanups) => {
    const chunks = [];
    let bytes = 0;
    let firstChunkAt = null;
    if (response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader();
      let doneReading = false;
      roundCleanups.push(() => {
        if (!doneReading) void reader.cancel().catch(() => {});
      });
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          doneReading = true;
          break;
        }
        if (!value || !value.byteLength) continue;
        if (firstChunkAt === null) firstChunkAt = perf.now();
        chunks.push(value);
        bytes += value.byteLength;
      }
    } else {
      const buffer = await response.arrayBuffer();
      if (buffer.byteLength) {
        firstChunkAt = perf.now();
        chunks.push(new Uint8Array(buffer));
        bytes = buffer.byteLength;
      }
    }
    if (!bytes) throw new Error('empty-audio');
    const readyAt = perf.now();
    const contentType = response.headers?.get('Content-Type')?.split(';', 1)[0]?.trim() || 'audio/mpeg';
    const blob = new BlobCtor(chunks, { type: contentType });
    const url = URLImpl.createObjectURL(blob);
    urls.push(url);
    return {
      url,
      bytes,
      firstByteMs: round((firstChunkAt ?? readyAt) - started),
      latencyMs: round(readyAt - started),
      readyAt,
      playbackMode: 'blob',
    };
  };

  const startMediaSourceStream = (response, started, roundCleanups) => {
    const Ctor = getMediaSourceCtor();
    const mediaSource = new Ctor();
    const reader = response.body.getReader();
    const url = URLImpl.createObjectURL(mediaSource);
    urls.push(url);
    let aborted = false;
    let doneReading = false;

    const cancelReader = () => {
      if (aborted) return;
      aborted = true;
      if (!doneReading) void reader.cancel().catch(() => {});
    };
    roundCleanups.push(cancelReader);

    const waitSourceOpen = () => new Promise((resolve, reject) => {
      if (mediaSource.readyState === 'open') {
        resolve();
        return;
      }
      const onOpen = () => {
        cleanup();
        resolve();
      };
      const cleanup = () => {
        clearTimeout(timer);
        mediaSource.removeEventListener('sourceopen', onOpen);
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error('media-source-open-timeout'));
      }, 65_000);
      roundCleanups.push(cleanup);
      mediaSource.addEventListener('sourceopen', onOpen, { once: true });
    });

    const completed = (async () => {
      try {
        await waitSourceOpen();
        if (aborted) throw new Error('stream-aborted');
        const sourceBuffer = mediaSource.addSourceBuffer('audio/mpeg');
        const waitUpdateEnd = () => new Promise((resolve, reject) => {
          if (aborted || !sourceBuffer.updating) {
            resolve();
            return;
          }
          const cleanup = () => {
            sourceBuffer.removeEventListener('updateend', onDone);
            sourceBuffer.removeEventListener('error', onErr);
          };
          const onDone = () => { cleanup(); resolve(); };
          const onErr = () => { cleanup(); reject(new Error('source-buffer-error')); };
          roundCleanups.push(cleanup);
          sourceBuffer.addEventListener('updateend', onDone, { once: true });
          sourceBuffer.addEventListener('error', onErr, { once: true });
        });

        let bytes = 0;
        let firstChunkAt = null;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) {
            doneReading = true;
            break;
          }
          if (!value || !value.byteLength) continue;
          if (aborted || mediaSource.readyState !== 'open') throw new Error('stream-aborted');
          if (firstChunkAt === null) firstChunkAt = perf.now();
          bytes += value.byteLength;
          await waitUpdateEnd();
          if (aborted || mediaSource.readyState !== 'open') throw new Error('stream-aborted');
          sourceBuffer.appendBuffer(value);
          await waitUpdateEnd();
        }
        if (!bytes) throw new Error('empty-audio');
        if (mediaSource.readyState === 'open') {
          try {
            mediaSource.endOfStream();
          } catch {
            // Ignore stream close errors after playback teardown.
          }
        }
        const readyAt = perf.now();
        return {
          bytes,
          firstByteMs: round((firstChunkAt ?? readyAt) - started),
          latencyMs: round(readyAt - started),
          readyAt,
          playbackMode: 'media-source',
        };
      } catch (error) {
        cancelReader();
        if (mediaSource.readyState === 'open') {
          try {
            mediaSource.endOfStream('network');
          } catch {
            // Ignore close errors.
          }
        }
        throw error;
      }
    })();

    return { url, completed };
  };

  for (let index = 0; index < rounds; index += 1) {
    const roundCleanups = [];
    const mediaEvent = name => new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        audio.removeEventListener(name, ready);
        audio.removeEventListener('error', failed);
      };
      const ready = () => { cleanup(); resolve(perf.now()); };
      const failed = () => { cleanup(); reject(new Error('media-failed')); };
      const timer = setTimeout(failed, 120_000);
      roundCleanups.push(cleanup);
      audio.addEventListener(name, ready, { once: true });
      audio.addEventListener('error', failed, { once: true });
    });

    try {
      stage = 'synthesis';
      const firstRequest = await fetchAudio(passages[0]);
      const started = firstRequest.started;
      let firstCompleted;
      let firstUrl;

      if (canStreamMediaSource(firstRequest.response)) {
        const stream = startMediaSourceStream(firstRequest.response, started, roundCleanups);
        firstUrl = stream.url;
        firstCompleted = stream.completed;
      } else {
        const buffered = await consumeToBlob(firstRequest.response, started, roundCleanups);
        firstUrl = buffered.url;
        firstCompleted = Promise.resolve(buffered);
      }

      stage = 'first-playback';
      const firstPlaying = mediaEvent('playing');
      const firstEnded = mediaEvent('ended');
      audio.src = firstUrl;
      const playPromise = Promise.resolve(audio.play());
      playPromise.catch(() => {});
      const firstPlayingAt = await Promise.race([
        Promise.all([playPromise, firstPlaying]).then(([, at]) => at),
        firstCompleted.then(
          () => new Promise(() => {}),
          err => { throw err; },
        ),
      ]);
      const firstAudioPlayingMs = round(firstPlayingAt - started);

      stage = 'prefetch';
      // Synthesize the next passage while the same audio element plays the first.
      const synthesizeSecond = async () => {
        const secondRequest = await fetchAudio(passages[1]);
        return consumeToBlob(secondRequest.response, secondRequest.started, roundCleanups);
      };
      const [endedAt, firstStats, second] = await Promise.all([
        firstEnded,
        firstCompleted,
        synthesizeSecond(),
      ]);

      stage = 'second-playback';
      const secondPlaying = mediaEvent('playing');
      audio.src = second.url;
      const [, secondPlayingAt] = await Promise.all([audio.play(), secondPlaying]);
      observations.push({
        firstAudioPlayingMs,
        interChunkGapMs: round(secondPlayingAt - endedAt),
        firstByteMs: [firstStats.firstByteMs, second.firstByteMs],
        synthesisRequestMs: [firstStats.latencyMs, second.latencyMs],
        audioBytes: [firstStats.bytes, second.bytes],
        playbackMode: firstStats.playbackMode,
        secondReadyBeforeFirstEnded: second.readyAt <= endedAt,
      });
    } catch {
      return { ok: false, error: 'measurement-failed', stage, completedRounds: index };
    } finally {
      for (const cleanup of roundCleanups.splice(0)) cleanup();
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
      for (const url of urls.splice(0)) URLImpl.revokeObjectURL(url);
    }
  }
  return { ok: true, observations };
}

async function main() {
  const baseURL = process.env.TTS_BENCH_BASE_URL?.trim();
  const token = process.env.TTS_BENCH_TOKEN?.trim();
  const output = value => process.stdout.write(`${JSON.stringify(value)}\n`);

  if (!baseURL || !token) {
    output({ ok: false, error: 'configuration-required' });
    process.exit(2);
  }

  let destination;
  try {
    destination = new URL(baseURL);
    if (!['http:', 'https:'].includes(destination.protocol) ||
        destination.username || destination.password) throw new Error();
  } catch {
    output({ ok: false, error: 'invalid-base-url' });
    process.exit(2);
  }

  const scenario = process.env.TTS_BENCH_SCENARIO || 'short';
  const cache = process.env.TTS_BENCH_CACHE || 'normal';
  const rounds = Number(process.env.TTS_BENCH_ROUNDS ?? '1');
  if (!['short', 'long'].includes(scenario) || !['normal', 'bypass'].includes(cache) ||
      !Number.isInteger(rounds) || rounds < 1 || rounds > 30) {
    output({ ok: false, error: 'invalid-benchmark-options' });
    process.exit(2);
  }

  const passages = scenario === 'short' ? shortPassages : longPassages;

  let browser;
  try {
    const { chromium } = await import('@playwright/test');
    browser = await chromium.launch({
      headless: true,
      args: ['--autoplay-policy=no-user-gesture-required'],
      ignoreDefaultArgs: ['--mute-audio'],
    });
    const page = await browser.newPage();
    const benchmarkURL = new URL('/__tts_benchmark__', destination).href;
    // A same-origin blank page avoids running the application's unrelated scripts.
    await page.route(benchmarkURL, route => route.fulfill({
      status: 200, contentType: 'text/html', body: '<!doctype html><title>TTS measurement</title>',
    }));
    await page.goto(benchmarkURL);
    const measurement = await page.evaluate(runMeasurementInPage, {
      endpoint: new URL('/api/ssml', destination).href,
      authorization: token,
      passages,
      rounds,
      bypassCache: cache === 'bypass',
    });
    if (!measurement.ok) {
      output(measurement);
      process.exitCode = 1;
    } else {
      output(aggregateObservations({
        scenario,
        cache,
        rounds,
        passageCount: passages.length,
        observations: measurement.observations,
      }));
    }
  } catch {
    // Browser and fetch errors can contain URLs or headers; never print raw errors.
    output({ ok: false, error: 'browser-measurement-failed' });
    process.exitCode = 1;
  } finally {
    await browser?.close();
  }
}

const isDirectExecution = process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  await main();
}
