// Explicit opt-in only. Generic samples contain no book or account content.
// TTS_BENCH_TOKEN is the complete Authorization header value, passed unchanged.
// Supply "Bearer <token>" for bearer authentication, or a raw session token if required.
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

const shortPassages = [
  '春天的清晨，阳光照亮远处的山坡。微风吹过树梢，河水缓缓流向大海。',
  '午后的天空清澈明亮。小鸟停在枝头，花园里传来轻轻的脚步声。',
];
const passages = scenario === 'short' ? shortPassages : [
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
function summarize(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return { p50: sorted[Math.ceil(sorted.length * 0.50) - 1],
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1] };
}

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
  const measurement = await page.evaluate(async ({ endpoint, authorization, passages, rounds, bypassCache }) => {
    const audio = new Audio();
    const urls = [];
    const observations = [];
    let stage = 'synthesis';
    const round = value => Math.round(value * 10) / 10;
    const mediaEvent = name => new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        audio.removeEventListener(name, ready);
        audio.removeEventListener('error', failed);
      };
      const ready = () => { cleanup(); resolve(performance.now()); };
      const failed = () => { cleanup(); reject(new Error('media-failed')); };
      const timer = setTimeout(failed, 120_000);
      audio.addEventListener(name, ready, { once: true });
      audio.addEventListener('error', failed, { once: true });
    });
    const synthesize = async text => {
      const started = performance.now();
      const ssml = '<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" ' +
        'xml:lang="zh-CN"><voice name="zh-CN-XiaoyiNeural">' + text + '</voice></speak>';
      const response = await fetch(endpoint, {
        method: 'POST', redirect: 'error', cache: 'no-store',
        signal: AbortSignal.timeout(65_000),
        headers: { 'Content-Type': 'application/json', Authorization: authorization },
        body: JSON.stringify({ ssml, output_format: 'audio-24khz-48kbitrate-mono-mp3',
          refresh_audio: bypassCache || undefined }),
      });
      if (!response.ok) throw new Error('synthesis-failed');
      const blob = await response.blob();
      if (!blob.size) throw new Error('empty-audio');
      const readyAt = performance.now();
      const url = URL.createObjectURL(blob);
      urls.push(url);
      return { url, bytes: blob.size, latencyMs: round(readyAt - started), readyAt };
    };
    for (let index = 0; index < rounds; index += 1) {
      try {
        stage = 'synthesis';
        const started = performance.now();
        const first = await synthesize(passages[0]);
        stage = 'first-playback';
        audio.src = first.url;
        const firstPlaying = mediaEvent('playing');
        const [, firstPlayingAt] = await Promise.all([audio.play(), firstPlaying]);
        const firstAudioPlayingMs = round(firstPlayingAt - started);
        stage = 'prefetch';
        // Synthesize the next passage while the same audio element plays the first.
        const [endedAt, second] = await Promise.all([mediaEvent('ended'), synthesize(passages[1])]);
        stage = 'second-playback';
        audio.src = second.url;
        const secondPlaying = mediaEvent('playing');
        const [, secondPlayingAt] = await Promise.all([audio.play(), secondPlaying]);
        observations.push({
          firstAudioPlayingMs, interChunkGapMs: round(secondPlayingAt - endedAt),
          synthesisRequestMs: [first.latencyMs, second.latencyMs],
          audioBytes: [first.bytes, second.bytes],
          secondReadyBeforeFirstEnded: second.readyAt <= endedAt,
        });
      } catch {
        return { ok: false, error: 'measurement-failed', stage, completedRounds: index };
      } finally {
        audio.pause();
        audio.removeAttribute('src');
        audio.load();
        for (const url of urls.splice(0)) URL.revokeObjectURL(url);
      }
    }
    return { ok: true, observations };
  }, { endpoint: new URL('/api/ssml', destination).href, authorization: token,
    passages, rounds, bypassCache: cache === 'bypass' });
  if (!measurement.ok) {
    output(measurement);
    process.exitCode = 1;
  } else {
    const { observations } = measurement;
    output({
      ok: true, scenario, cache, rounds, samples: rounds * passages.length,
      ...(rounds === 1 ? observations[0] : {}),
      firstAudioPlayingMsPercentiles: summarize(observations.map(item => item.firstAudioPlayingMs)),
      interChunkGapMsPercentiles: summarize(observations.map(item => item.interChunkGapMs)),
      firstSynthesisMsPercentiles: summarize(observations.map(item => item.synthesisRequestMs[0])),
      nextSynthesisMsPercentiles: summarize(observations.map(item => item.synthesisRequestMs[1])),
      prefetchReadyRounds: observations.filter(item => item.secondReadyBeforeFirstEnded).length,
    });
  }
} catch {
  // Browser and fetch errors can contain URLs or headers; never print raw errors.
  output({ ok: false, error: 'browser-measurement-failed' });
  process.exitCode = 1;
} finally {
  await browser?.close();
}
