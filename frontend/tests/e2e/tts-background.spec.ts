import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { gotoStable, installBrowserStubs, mockReaderHappyPath } from './helpers/fixtures';

// A deterministic PCM tone exercises the browser's real media decoder. It does
// not depend on speech credentials or ship any book-derived audio in the repo.
function testWave(seconds = 2) {
  const samples = 24000 * seconds;
  const data = Buffer.alloc(44 + samples * 2);
  data.write('RIFF');
  data.writeUInt32LE(data.length - 8, 4);
  data.write('WAVEfmt ', 8);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(1, 22);
  data.writeUInt32LE(24000, 24);
  data.writeUInt32LE(48000, 28);
  data.writeUInt16LE(2, 32);
  data.writeUInt16LE(16, 34);
  data.write('data', 36);
  data.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) {
    data.writeInt16LE(Math.round(Math.sin(i * 2 * Math.PI * 440 / 24000) * 100), 44 + i * 2);
  }
  return data;
}

async function observeSpeech(page: Page) {
  await page.addInitScript(() => {
    const state = window as typeof window & { ttsAudios: HTMLAudioElement[] };
    state.ttsAudios = [];
    const NativeAudio = window.Audio;
    window.Audio = function (src?: string) {
      const audio = new NativeAudio(src);
      state.ttsAudios.push(audio);
      return audio;
    } as unknown as typeof Audio;
  });
}

async function openSpeech(page: Page) {
  await gotoStable(page, '/read/book-1');
  await expect(page.getByRole('heading', { name: 'E2E Sample Book' })).toBeVisible();
  const expand = page.getByRole('button', { name: '展开操作栏' });
  if (await expand.isVisible()) await expand.click();
  await page.getByRole('button', { name: '朗读控制', exact: true }).first().click();
}

test.describe('background TTS', () => {
  test.setTimeout(90_000);

  test('explains the configured speech provider in English before playback', async ({ page }) => {
    await installBrowserStubs(page, { authenticated: true, readerChrome: 'visible' });
    await mockReaderHappyPath(page);
    await page.route('**/api/auth/verify**', route => route.fulfill({
      json: { valid: true, password_required: true, tts_provider: 'microsoft' },
    }));
    await gotoStable(page, '/read/book-1?lang=en');
    await page.getByRole('button', { name: 'Playback controls', exact: true }).first().click();
    const dialog = page.getByRole('dialog', { name: 'Playback controls' });
    await expect(dialog).toContainText('sends current and upcoming passages to Microsoft online speech');
    await expect(dialog).toContainText('Clear both caches under Backup and privacy');
    await dialog.getByRole('button', { name: 'Close playback controls' }).click();
    await expect(dialog).toBeHidden();
  });

  test('reads detached chapters without navigating the renderer', async ({ page }) => {
    await installBrowserStubs(page, { authenticated: true });
    await mockReaderHappyPath(page);
    await gotoStable(page, '/read/book-1');
    await expect(page.getByRole('heading', { name: 'E2E Sample Book' })).toBeVisible();
    await expect(page.locator('[data-zr-reader="reflow"] .zr-chapter-body').first()).toBeVisible();
    await page.waitForFunction(() => Boolean(
      (document.querySelector('[data-zr-reader="reflow"]') as
        | (HTMLElement & { __zrHandle?: unknown })
        | null)?.__zrHandle
    ));
    const result = await page.evaluate(async () => {
      const host = document.querySelector('[data-zr-reader="reflow"]') as HTMLElement & {
        __zrHandle: {
          getTTSSentences: () => AsyncIterable<{ text: string; cfi: string; sectionIndex: number }>;
          getTTSPreviousCFI: (cfi: string) => Promise<string | null>;
          renderer: { getContents: () => Array<{ index: number }> };
        };
      };
      const view = host.__zrHandle;
      const before = view.renderer.getContents()[0].index;
      const sentences: Array<{ text: string; cfi: string; sectionIndex: number }> = [];
      for await (const sentence of view.getTTSSentences()) sentences.push(sentence);
      const secondChapter = sentences.findIndex(item => item.sectionIndex !== sentences[0].sectionIndex);
      const previous = await view.getTTSPreviousCFI(sentences[secondChapter].cfi);
      return { before, after: view.renderer.getContents()[0].index, sentences,
        previous, expectedPrevious: sentences[secondChapter - 1].cfi };
    });
    expect(new Set(result.sentences.map(sentence => sentence.sectionIndex)).size).toBe(2);
    expect(result.sentences.some(sentence => sentence.text.includes('样例书第二章'))).toBe(true);
    expect(result.sentences.every(sentence => sentence.cfi.startsWith('zr:v1:'))).toBe(true);
    expect(result.after).toBe(result.before);
    expect(result.previous).toBe(result.expectedPrevious);
  });

  test('decodes and continues a second chunk while hidden using the same audio element', async ({ page }) => {
    await installBrowserStubs(page, { authenticated: true });
    await mockReaderHappyPath(page);
    await page.route('**/api/ssml', async route => {
      await route.fulfill({ status: 200, contentType: 'audio/wav', body: testWave() });
    });
    await page.addInitScript(() => {
      const state = window as typeof window & {
        ttsAudios: HTMLAudioElement[]; ttsPlays: number; readerSectionBeforeHidden: number;
      };
      state.ttsAudios = [];
      state.ttsPlays = 0;
      const NativeAudio = window.Audio;
      window.Audio = function () {
        const audio = new NativeAudio();
        state.ttsAudios.push(audio);
        audio.addEventListener('playing', () => { state.ttsPlays += 1; });
        return audio;
      } as unknown as typeof Audio;
    });
    await gotoStable(page, '/read/book-1');
    await expect(page.getByRole('heading', { name: 'E2E Sample Book' })).toBeVisible();
    const expand = page.getByRole('button', { name: '展开操作栏' });
    if (await expand.isVisible()) await expand.click();
    await page.getByRole('button', { name: '朗读控制', exact: true }).first().click();
    await page.getByTitle('开始', { exact: true }).click();
    await page.waitForFunction(() =>
      (window as typeof window & { ttsPlays: number }).ttsPlays >= 1);
    await page.evaluate(() => {
      const host = document.querySelector('[data-zr-reader="reflow"]') as HTMLElement & {
        __zrHandle: { renderer: { getContents: () => Array<{ index: number }> } };
      };
      (window as typeof window & { readerSectionBeforeHidden: number })
        .readerSectionBeforeHidden = host.__zrHandle.renderer.getContents()[0].index;
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      Object.defineProperty(document, 'hidden', { configurable: true, value: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await page.waitForFunction(() =>
      (window as typeof window & { ttsPlays: number }).ttsPlays >= 2);
    const result = await page.evaluate(() => {
      const state = window as typeof window & {
        ttsAudios: HTMLAudioElement[]; readerSectionBeforeHidden: number;
      };
      const host = document.querySelector('[data-zr-reader="reflow"]') as HTMLElement & {
        __zrHandle: { renderer: { getContents: () => Array<{ index: number }> } };
      };
      return { audioCount: state.ttsAudios.length, playing: !state.ttsAudios[0].paused,
        unchangedSection: host.__zrHandle.renderer.getContents()[0].index === state.readerSectionBeforeHidden };
    });
    expect(result).toEqual({ audioCount: 1, playing: true, unchangedSection: true });
  });

  test('resumes at the unavailable chapter after it can be loaded again', async ({ page }) => {
    await installBrowserStubs(page, { authenticated: true });
    await mockReaderHappyPath(page);
    await observeSpeech(page);
    const chapterTexts = ['本章到这里结束。', '下一章从远处的钟声开始。'];
    let nextChapterAvailable = false;
    let failures = 0;
    let releaseNextChapterResponse!: () => void;
    const nextChapterResponse = new Promise<void>(resolve => { releaseNextChapterResponse = resolve; });
    await page.route(/\/api\/books\/book-1\/sections\/[01]$/, async route => {
      const index = Number(new URL(route.request().url()).pathname.at(-1));
      if (index === 1 && !nextChapterAvailable) {
        failures += 1;
        if (failures === 1) await nextChapterResponse;
        return route.fulfill({ status: 503, body: 'Chapter temporarily unavailable' });
      }
      const text = chapterTexts[index];
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({
        index, html: `<p data-zr-block="0">${text}</p>`, css: '',
        block_count: 1, char_count: text.length,
      }) });
    });
    const spoken: string[] = [];
    const firstWave = testWave();
    const resumedWave = testWave(12);
    await page.route('**/api/ssml', route => {
      const { ssml } = route.request().postDataJSON() as { ssml: string };
      spoken.push(ssml);
      const body = ssml.includes(chapterTexts[1]) ? resumedWave : firstWave;
      return route.fulfill({ contentType: 'audio/wav', body });
    });
    const savedLocation = () => page.evaluate(() => {
      const saved = localStorage.getItem('z-reader-tts-session:book-1');
      return saved ? JSON.parse(saved).cfi as string : null;
    });

    try {
      await openSpeech(page);
      await expect.poll(() => failures).toBe(1);
      await page.getByTitle('开始', { exact: true }).click();
      await page.waitForFunction(() => {
        const audio = (window as typeof window & { ttsAudios: HTMLAudioElement[] }).ttsAudios[0];
        return audio && !audio.paused && audio.currentTime > 0;
      }, undefined, { timeout: 5000 });
    } finally {
      releaseNextChapterResponse();
    }
    await expect(page.getByText('暂时无法读取后续正文，点击继续可重新加载。').first()).toBeVisible();
    expect(spoken).toHaveLength(1);
    expect(spoken[0]).toContain(chapterTexts[0]);
    expect(failures).toBeGreaterThan(0);
    expect(await savedLocation()).toMatch(/^zr:v1:sec=0&/);

    nextChapterAvailable = true;
    await page.getByRole('button', { name: '展开操作栏' }).click();
    await page.getByRole('button', { name: '朗读控制（已暂停）', exact: true }).click();
    const controls = page.getByRole('dialog', { name: '朗读控制' });
    const retry = controls.getByRole('button', { name: '继续', exact: true });
    await expect(retry).toBeVisible();
    await retry.click();
    await expect.poll(savedLocation).toMatch(/^zr:v1:sec=1&/);
    await expect(page.locator('[data-zr-reader="reflow"]').getByText(chapterTexts[1])).toBeVisible();
    expect(spoken).toHaveLength(2);
    expect(spoken[1]).toContain(chapterTexts[1]);
    expect(await page.evaluate(() => {
      const audios = (window as typeof window & { ttsAudios: HTMLAudioElement[] }).ttsAudios;
      return { count: audios.length, playing: !audios[0].paused };
    })).toEqual({ count: 1, playing: true });
  });

  test('retries the same passage after a browser audio decode failure', async ({ page }) => {
    await installBrowserStubs(page, { authenticated: true });
    await mockReaderHappyPath(page);
    await observeSpeech(page);
    const requests: Array<{ ssml: string; refresh_audio?: boolean }> = [];
    await page.route('**/api/ssml', route => {
      const request = route.request().postDataJSON() as (typeof requests)[number];
      requests.push(request);
      return route.fulfill({
        contentType: 'audio/wav',
        body: requests.length <= 2 ? Buffer.from('invalid WAV') : testWave(12),
      });
    });

    await openSpeech(page);
    await page.getByTitle('开始', { exact: true }).click();
    await page.waitForFunction(() => {
      const audio = (window as typeof window & { ttsAudios: HTMLAudioElement[] }).ttsAudios[0];
      return Boolean(audio?.error);
    });
    const controls = page.getByRole('dialog', { name: '朗读控制' });
    await expect(controls).toBeVisible();
    const retry = controls.getByRole('button', { name: '继续', exact: true });
    await expect(retry).toBeVisible();
    expect(requests).toHaveLength(1);
    expect(requests[0].refresh_audio).toBeUndefined();
    const failedPassage = requests[0].ssml;
    await expect(page.getByText(/点击继续可重新获取当前片段/).first()).toBeVisible();
    await retry.click();

    await expect(page.getByText(/重新获取的音频仍无法播放/).first()).toBeVisible();
    expect(requests).toHaveLength(2);
    expect(requests[1]).toMatchObject({ ssml: failedPassage, refresh_audio: true });
    await page.evaluate(() => {
      window.dispatchEvent(new Event('focus'));
      window.dispatchEvent(new Event('pageshow'));
      document.dispatchEvent(new Event('visibilitychange'));
      document.dispatchEvent(new Event('pointerup'));
    });
    expect(requests).toHaveLength(2);
    await retry.click();

    await page.waitForFunction(() => {
      const audio = (window as typeof window & { ttsAudios: HTMLAudioElement[] }).ttsAudios[0];
      return audio && !audio.paused && audio.currentTime > 0;
    });
    expect(requests[2]).toMatchObject({ ssml: failedPassage, refresh_audio: true });
    expect(requests.filter(request => request.ssml === failedPassage)).toHaveLength(3);
  });

  test('switches highlight mode without replacing audio or restarting its position', async ({ page }) => {
    await installBrowserStubs(page, { authenticated: true });
    await mockReaderHappyPath(page);
    await observeSpeech(page);
    await page.route('**/api/ssml', route => route.fulfill({
      status: 200, contentType: 'audio/wav', body: testWave(12),
    }));
    await openSpeech(page);
    await page.getByTitle('开始', { exact: true }).click();
    await page.waitForFunction(() => {
      const audio = (window as typeof window & { ttsAudios: HTMLAudioElement[] }).ttsAudios[0];
      return audio && !audio.paused && audio.currentTime > 0;
    });
    await page.locator('button[data-reader-tts-trigger="true"][aria-label="暂停朗读"]').click();
    await expect.poll(() => page.evaluate(() => {
      return (window as typeof window & { ttsAudios: HTMLAudioElement[] }).ttsAudios[0].paused;
    })).toBe(true);
    await page.locator('button[data-reader-tts-trigger="true"][aria-label="继续朗读"]').click();
    await expect.poll(() => page.evaluate(() => {
      return (window as typeof window & { ttsAudios: HTMLAudioElement[] }).ttsAudios[0].paused;
    })).toBe(false);
    const before = await page.evaluate(() => {
      const audio = (window as typeof window & { ttsAudios: HTMLAudioElement[] }).ttsAudios[0];
      return { src: audio.src, time: audio.currentTime };
    });
    await page.getByRole('button', { name: '展开操作栏' }).click();
    await page.getByRole('button', { name: '朗读控制（正在播放）', exact: true }).first().click();
    await page.getByRole('button', { name: '句子', exact: true }).click();
    const after = await page.evaluate(() => {
      const audios = (window as typeof window & { ttsAudios: HTMLAudioElement[] }).ttsAudios;
      return { src: audios[0].src, time: audios[0].currentTime,
        paused: audios[0].paused, count: audios.length };
    });
    expect(after.src).toBe(before.src);
    expect(after.time).toBeGreaterThanOrEqual(before.time);
    expect(after.paused).toBe(false);
    expect(after.count).toBe(1);
  });

  test('cancels initial synthesis and ignores its late audio response', async ({ page }) => {
    await installBrowserStubs(page, { authenticated: true });
    await mockReaderHappyPath(page);
    await observeSpeech(page);
    let release!: () => void;
    const responseReady = new Promise<void>(resolve => { release = resolve; });
    await page.route('**/api/ssml', async route => {
      await responseReady;
      await route.fulfill({ status: 200, contentType: 'audio/wav', body: testWave() })
        .catch(() => {});
    });
    try {
      await openSpeech(page);
      const requested = page.waitForRequest('**/api/ssml');
      await page.getByTitle('开始', { exact: true }).click();
      await requested;
      await expect(page.getByRole('dialog', { name: '朗读控制' }).getByRole('status')
        .filter({ hasText: '正在准备朗读' })).toBeVisible();
      await expect(page.getByTitle('停止', { exact: true })).toBeEnabled();
      await page.getByTitle('停止', { exact: true }).click();
      release();
      await expect(page.getByTitle('开始', { exact: true })).toBeEnabled();
      expect(await page.evaluate(() => {
        const audios = (window as typeof window & { ttsAudios: HTMLAudioElement[] }).ttsAudios;
        return audios.every(audio => audio.paused);
      })).toBe(true);
      expect(await page.evaluate(() => localStorage.getItem('z-reader-tts-session:book-1')))
        .toBeNull();
    } finally { release(); }
  });

  test('next sentence plays before obsolete slow prefetch responses finish', async ({ page }) => {
    await installBrowserStubs(page, { authenticated: true });
    await mockReaderHappyPath(page);
    await observeSpeech(page);
    let requests = 0;
    let navigating = false;
    let release!: () => void;
    const responseReady = new Promise<void>(resolve => { release = resolve; });
    await page.route('**/api/ssml', async route => {
      requests++;
      if (requests > 1 && !navigating) await responseReady;
      await route.fulfill({ status: 200, contentType: 'audio/wav', body: testWave(12) })
        .catch(() => {});
    });
    try {
      await openSpeech(page);
      await page.getByTitle('开始', { exact: true }).click();
      await expect.poll(() => requests).toBeGreaterThanOrEqual(2);
      const before = await page.evaluate(() =>
        (window as typeof window & { ttsAudios: HTMLAudioElement[] }).ttsAudios[0].src);
      await page.getByRole('button', { name: '展开操作栏' }).click();
      await page.getByRole('button', { name: '朗读控制（正在播放）', exact: true }).first().click();
      navigating = true;
      await page.getByTitle('下一句', { exact: true }).click();
      await page.waitForFunction(previous => {
        const audio = (window as typeof window & { ttsAudios: HTMLAudioElement[] }).ttsAudios[0];
        return audio.src !== previous && !audio.paused;
      }, before, { timeout: 2000 });
    } finally { release(); }
  });

  test('warms controls on panel open without sending text or auto-playing until explicit start', async ({
    page,
  }) => {
    await installBrowserStubs(page, { authenticated: true, readerChrome: 'visible' });
    await mockReaderHappyPath(page);
    await observeSpeech(page);
    await page.addInitScript(() => {
      const state = window as typeof window & { ttsPlayCalls: number };
      state.ttsPlayCalls = 0;
      const originalPlay = HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play = function (...args) {
        state.ttsPlayCalls += 1;
        return originalPlay.apply(this, args);
      };
    });

    let voiceRequests = 0;
    let warmupRequests = 0;
    let ssmlRequests = 0;
    let ttsStreamRequests = 0;
    const ssmlPayloads: string[] = [];
    await page.route('**/api/voices', route => {
      voiceRequests += 1;
      return route.fulfill({ json: [] });
    });
    await page.route('**/api/tts/warmup', route => {
      warmupRequests += 1;
      return route.fulfill({ status: 204, body: '' });
    });
    await page.route('**/api/ssml', route => {
      ssmlRequests += 1;
      const body = route.request().postDataJSON() as { ssml?: string } | null;
      ssmlPayloads.push(body?.ssml ?? '');
      return route.fulfill({ status: 200, contentType: 'audio/wav', body: testWave(2) });
    });
    await page.route(/\/api\/tts(?:\?|$)/, route => {
      ttsStreamRequests += 1;
      return route.fulfill({ status: 500, body: 'unexpected /api/tts request' });
    });

    await gotoStable(page, '/read/book-1');
    await expect(page.getByRole('heading', { name: 'E2E Sample Book' })).toBeVisible();
    await expect(page.locator('[data-zr-reader="reflow"] .zr-chapter-body').first()).toBeVisible();

    const trigger = page.getByRole('button', { name: '朗读控制', exact: true }).first();
    await trigger.hover();
    await trigger.focus();
    await trigger.click();

    const panel = page.getByRole('dialog', { name: '朗读控制' });
    const startBtn = panel.getByTitle('开始', { exact: true });
    await expect(panel).toBeVisible();
    await expect(startBtn).toBeEnabled();
    // Wait until the deferred /api/voices fetch settles so any unintended eager synthesis would appear.
    await expect.poll(() => voiceRequests).toBeGreaterThanOrEqual(1);

    expect(warmupRequests).toBeGreaterThanOrEqual(1);
    expect(ssmlRequests).toBe(0);
    expect(ttsStreamRequests).toBe(0);
    expect(await page.evaluate(() => {
      const state = window as typeof window & {
        ttsPlayCalls: number;
        ttsAudios: HTMLAudioElement[];
      };
      return {
        playCalls: state.ttsPlayCalls,
        allIdle: state.ttsAudios.every(audio => audio.paused && !audio.currentSrc && !audio.src),
      };
    })).toEqual({ playCalls: 0, allIdle: true });

    await startBtn.click();
    await expect.poll(() => ssmlRequests).toBeGreaterThanOrEqual(1);
    expect(ssmlPayloads[0]).toContain('Hello Z Reader');
    await page.waitForFunction(() => {
      const state = window as typeof window & {
        ttsPlayCalls: number;
        ttsAudios: HTMLAudioElement[];
      };
      const audio = state.ttsAudios[0];
      return state.ttsPlayCalls >= 1 && Boolean(audio && !audio.paused && audio.currentTime > 0);
    }, undefined, { timeout: 5000 });
  });
});
