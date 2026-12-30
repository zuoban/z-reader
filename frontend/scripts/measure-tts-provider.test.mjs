import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  aggregateObservations,
  runMeasurementInPage,
  summarize,
} from './measure-tts-provider.mjs';

const script = fileURLToPath(new URL('./measure-tts-provider.mjs', import.meta.url));

for (const missing of ['TTS_BENCH_BASE_URL', 'TTS_BENCH_TOKEN']) {
  test(`requires explicit ${missing} before starting Chromium or making requests`, () => {
    const env = { ...process.env,
      TTS_BENCH_BASE_URL: 'https://benchmark.invalid', TTS_BENCH_TOKEN: 'private-secret',
    };
    delete env[missing];
    const result = spawnSync(process.execPath, [script], { env, encoding: 'utf8' });
    assert.equal(result.status, 2);
    assert.equal(result.stderr, '');
    assert.deepEqual(JSON.parse(result.stdout), { ok: false, error: 'configuration-required' });
    assert.ok(!result.stdout.includes('private-secret'));
    assert.ok(!result.stdout.includes('benchmark.invalid'));
  });
}

test('rejects a malformed destination without printing credentials or the supplied URL', () => {
  const result = spawnSync(process.execPath, [script], {
    env: { ...process.env, TTS_BENCH_BASE_URL: 'file:///private/path',
      TTS_BENCH_TOKEN: 'private-secret' }, encoding: 'utf8',
  });
  assert.equal(result.status, 2);
  assert.deepEqual(JSON.parse(result.stdout), { ok: false, error: 'invalid-base-url' });
  assert.equal(result.stderr, '');
});

for (const [name, value] of [
  ['TTS_BENCH_SCENARIO', 'unknown'], ['TTS_BENCH_CACHE', 'unknown'],
  ['TTS_BENCH_ROUNDS', '0'], ['TTS_BENCH_ROUNDS', '1.5'], ['TTS_BENCH_ROUNDS', '31'],
]) {
  test(`rejects invalid ${name}=${value} before starting Chromium`, () => {
    const result = spawnSync(process.execPath, [script], {
      env: { ...process.env, TTS_BENCH_BASE_URL: 'https://benchmark.invalid',
        TTS_BENCH_TOKEN: name, TTS_BENCH_SCENARIO: 'short',
        TTS_BENCH_CACHE: 'normal', TTS_BENCH_ROUNDS: '1', [name]: value },
      encoding: 'utf8',
    });
    assert.equal(result.status, 2);
    assert.deepEqual(JSON.parse(result.stdout), { ok: false, error: 'invalid-benchmark-options' });
    assert.equal(result.stderr, '');
  });
}

function createMockBrowserEnv({ responses, supportMediaSource = true }) {
  let clockMs = 0;
  const delay = ms => new Promise(resolve => {
    setTimeout(() => {
      clockMs += ms;
      resolve();
    }, ms);
  });

  const mediaSources = new Map();
  const revokedUrls = [];
  let urlSeq = 0;

  class MockSourceBuffer extends EventTarget {
    constructor(ms) {
      super();
      this.ms = ms;
      this.updating = false;
      this.appendedChunks = [];
    }

    appendBuffer(chunk) {
      this.updating = true;
      this.appendedChunks.push(chunk);
      queueMicrotask(() => {
        this.updating = false;
        this.dispatchEvent(new Event('updateend'));
        this.ms.onChunkAppended(this.appendedChunks.length);
      });
    }
  }

  class MockMediaSource extends EventTarget {
    static isTypeSupported(mime) {
      return supportMediaSource && mime === 'audio/mpeg';
    }

    constructor() {
      super();
      this.readyState = 'closed';
      this.sourceBuffers = [];
      this.audio = null;
    }

    attachAudio(audio) {
      this.audio = audio;
      queueMicrotask(() => {
        this.readyState = 'open';
        this.dispatchEvent(new Event('sourceopen'));
      });
    }

    addSourceBuffer() {
      const sb = new MockSourceBuffer(this);
      this.sourceBuffers.push(sb);
      return sb;
    }

    onChunkAppended(count) {
      if (count === 1 && this.audio && !this.audio.playingEmitted) {
        this.audio.playingEmitted = true;
        clockMs += 5;
        this.audio.dispatchEvent(new Event('playing'));
      }
    }

    endOfStream(reason) {
      this.readyState = 'ended';
      if (!reason && this.audio) {
        setTimeout(() => {
          clockMs += 15;
          this.audio.dispatchEvent(new Event('ended'));
        }, 15);
      }
    }
  }

  class MockAudio extends EventTarget {
    constructor() {
      super();
      this._src = '';
      this.playingEmitted = false;
    }

    set src(value) {
      this._src = value;
      this.playingEmitted = false;
      const ms = mediaSources.get(value);
      if (ms) ms.attachAudio(this);
    }

    get src() {
      return this._src;
    }

    removeAttribute(name) {
      if (name === 'src') this._src = '';
    }

    pause() {}
    load() {}

    async play() {
      if (mediaSources.has(this._src)) return;
      await delay(5);
      this.playingEmitted = true;
      this.dispatchEvent(new Event('playing'));
      setTimeout(() => {
        clockMs += 15;
        this.dispatchEvent(new Event('ended'));
      }, 15);
    }
  }

  let fetchIndex = 0;
  const fetchImpl = async () => {
    const spec = responses[fetchIndex++];
    if (!spec) throw new Error('unexpected-fetch');
    const stream = new ReadableStream({
      async start(controller) {
        for (const step of spec.chunks ?? []) {
          if (step.delayMs) await delay(step.delayMs);
          controller.enqueue(step.bytes);
        }
        controller.close();
      },
    });
    return {
      ok: spec.ok ?? true,
      status: spec.status ?? 200,
      headers: new Headers(spec.headers ?? { 'Content-Type': 'audio/mpeg' }),
      body: stream,
      blob() {
        throw new Error('must not buffer response via response.blob()');
      },
    };
  };

  return {
    revokedUrls,
    env: {
      fetch: fetchImpl,
      Audio: MockAudio,
      MediaSource: MockMediaSource,
      Blob,
      URL: {
        createObjectURL(target) {
          const url = `blob:mock-${++urlSeq}`;
          if (target instanceof MockMediaSource) mediaSources.set(url, target);
          return url;
        },
        revokeObjectURL(url) {
          revokedUrls.push(url);
          mediaSources.delete(url);
        },
      },
      performance: { now: () => clockMs },
      AbortSignal,
    },
  };
}

test('streams uncached MP3 audio via MediaSource without calling response.blob()', async () => {
  const { env, revokedUrls } = createMockBrowserEnv({
    responses: [
      {
        headers: { 'Content-Type': 'audio/mpeg', 'X-TTS-Cache': 'miss' },
        chunks: [
          { delayMs: 20, bytes: new Uint8Array([1, 2, 3, 4]) },
          { delayMs: 80, bytes: new Uint8Array([5, 6, 7, 8, 9, 10]) },
        ],
      },
      {
        headers: { 'Content-Type': 'audio/mpeg', 'X-TTS-Cache': 'miss' },
        chunks: [
          { delayMs: 10, bytes: new Uint8Array([11, 12, 13]) },
          { delayMs: 10, bytes: new Uint8Array([14, 15]) },
        ],
      },
    ],
  });

  const result = await runMeasurementInPage({
    endpoint: 'http://127.0.0.1:8080/api/ssml',
    authorization: 'Bearer token',
    passages: ['first passage', 'second passage'],
    rounds: 1,
    bypassCache: true,
    env,
  });

  assert.equal(result.ok, true);
  assert.equal(result.observations.length, 1);
  const obs = result.observations[0];
  assert.equal(obs.playbackMode, 'media-source');
  assert.deepEqual(obs.audioBytes, [10, 5]);
  assert.ok(obs.firstByteMs[0] < obs.synthesisRequestMs[0],
    `expected firstByteMs (${obs.firstByteMs[0]}) < full stream (${obs.synthesisRequestMs[0]})`);
  assert.ok(obs.firstAudioPlayingMs < obs.synthesisRequestMs[0],
    `expected streaming playing (${obs.firstAudioPlayingMs}) before stream EOF (${obs.synthesisRequestMs[0]})`);
  assert.equal(revokedUrls.length, 2);

  const summary = aggregateObservations({
    scenario: 'long',
    cache: 'bypass',
    rounds: 1,
    passageCount: 2,
    observations: result.observations,
  });
  assert.equal(summary.ok, true);
  assert.equal(summary.playbackMode, 'media-source');
  assert.deepEqual(summary.firstByteMsPercentiles, summarize([obs.firstByteMs[0]]));
});

test('uses streamed reader into blob playback when X-TTS-Cache is hit', async () => {
  const { env, revokedUrls } = createMockBrowserEnv({
    responses: [
      {
        headers: { 'Content-Type': 'audio/mpeg', 'X-TTS-Cache': 'hit' },
        chunks: [{ delayMs: 5, bytes: new Uint8Array([1, 2, 3, 4]) }],
      },
      {
        headers: { 'Content-Type': 'audio/mpeg', 'X-TTS-Cache': 'hit' },
        chunks: [{ delayMs: 5, bytes: new Uint8Array([5, 6, 7]) }],
      },
    ],
  });

  const result = await runMeasurementInPage({
    endpoint: 'http://127.0.0.1:8080/api/ssml',
    authorization: 'Bearer token',
    passages: ['first cached', 'second cached'],
    rounds: 1,
    bypassCache: false,
    env,
  });

  assert.equal(result.ok, true);
  assert.equal(result.observations[0].playbackMode, 'blob');
  assert.deepEqual(result.observations[0].audioBytes, [4, 3]);
  assert.equal(revokedUrls.length, 2);
});

test('fails cleanly and revokes object URLs when a streamed response is empty', async () => {
  const { env, revokedUrls } = createMockBrowserEnv({
    responses: [
      {
        headers: { 'Content-Type': 'audio/mpeg', 'X-TTS-Cache': 'miss' },
        chunks: [],
      },
    ],
  });

  const result = await runMeasurementInPage({
    endpoint: 'http://127.0.0.1:8080/api/ssml',
    authorization: 'Bearer token',
    passages: ['empty', 'unused'],
    rounds: 1,
    bypassCache: true,
    env,
  });

  assert.deepEqual(result, {
    ok: false,
    error: 'measurement-failed',
    stage: 'first-playback',
    completedRounds: 0,
  });
  assert.equal(revokedUrls.length, 1);
});
