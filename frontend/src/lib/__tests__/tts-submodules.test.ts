import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BackendTTS } from '@/lib/tts';
import {
  computeMarkBoundaries,
  findMarkIndexAtProgress,
  LRUCache,
} from '@/lib/tts/audio-cache';
import { TTSAudioFetcher } from '@/lib/tts/fetcher';
import { TTSPreloadManager } from '@/lib/tts/preloader';
import {
  loadTTSSettings,
  mergeVoicesWithFallback,
  saveTTSSettings,
} from '@/lib/tts/settings';
import {
  buildAzureSSML,
  getTextFromSSML,
  isSkippableTTSText,
  isSSMLTooLarge,
} from '@/lib/tts/ssml';
import { DEFAULT_SETTINGS, TTS_SETTINGS_KEY } from '@/lib/tts/types';

vi.mock('@/lib/api', () => ({ handleAuthResponse: () => {} }));

describe('TTS extracted submodules', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('LRUCache and mark boundary helpers', () => {
    it('evicts least-recently-used entries', () => {
      const cache = new LRUCache<string>(2);
      cache.set('a', 'A');
      cache.set('b', 'B');
      expect(cache.get('a')).toBe('A'); // promotes 'a', making 'b' LRU
      cache.set('c', 'C');

      expect(cache.has('a')).toBe(true);
      expect(cache.has('b')).toBe(false);

      // delete only removes if value matches expected
      cache.delete('a', 'WRONG');
      expect(cache.has('a')).toBe(true);
      cache.delete('a', 'A');
      expect(cache.has('a')).toBe(false);

      cache.clear();
      expect(cache.has('c')).toBe(false);
    });

    it('computes weighted mark boundaries and locates mark index via binary search', () => {
      const boundaries = computeMarkBoundaries([
        { name: '0', text: 'ab', weight: 1 },
        { name: '1', text: 'cdef', weight: 3 },
      ]);
      expect(boundaries).toEqual([0.25, 1]);
      expect(findMarkIndexAtProgress(boundaries, 2, 0)).toBe(0);
      expect(findMarkIndexAtProgress(boundaries, 2, 0.24)).toBe(0);
      expect(findMarkIndexAtProgress(boundaries, 2, 0.25)).toBe(1);
      expect(findMarkIndexAtProgress(boundaries, 2, 1)).toBe(1);
    });
  });

  describe('settings and voice merging', () => {
    it('does not carry corrupt preferences or extra fields into playback', () => {
      localStorage.setItem(TTS_SETTINGS_KEY, JSON.stringify({
        voiceName: {}, rate: '25', style: [], highlightMode: 'paragraph', extra: 'unexpected',
      }));
      expect(loadTTSSettings()).toEqual(DEFAULT_SETTINGS);
      localStorage.setItem(TTS_SETTINGS_KEY, '{"rate":1e999,"voiceName":"  "}');
      expect(loadTTSSettings()).toEqual(DEFAULT_SETTINGS);
      localStorage.setItem(TTS_SETTINGS_KEY, '[]');
      expect(loadTTSSettings()).not.toBe(DEFAULT_SETTINGS);
      localStorage.removeItem(TTS_SETTINGS_KEY);
      expect(loadTTSSettings()).not.toBe(DEFAULT_SETTINGS);
    });

    it('round-trips an explicitly cleared style while retaining legacy defaults', () => {
      localStorage.setItem(TTS_SETTINGS_KEY, '{"rate":25}');
      expect(loadTTSSettings().style).toBe(DEFAULT_SETTINGS.style);
      const settings = { ...DEFAULT_SETTINGS, style: undefined, highlightMode: 'sentence' as const };
      saveTTSSettings(settings);
      expect(loadTTSSettings()).toStrictEqual(settings);
    });

    it('keeps usable partial voices and normalizes provider style options', () => {
      const voices = mergeVoicesWithFallback([
        null, { Name: ' ' }, { ShortName: DEFAULT_SETTINGS.voiceName, Locale: null },
        { ShortName: ' zh-TW-Voice ', StyleList: ['chat', ' chat ', null, ''] },
      ] as unknown as Parameters<typeof mergeVoicesWithFallback>[0], 'zh-HK-Test');
      expect(voices).toHaveLength(5);
      expect(voices[0]).toMatchObject({ Locale: 'zh-CN', LocalName: '晓晓 多语种' });
      expect(voices[3]).toMatchObject({
        Name: 'zh-TW-Voice', Locale: 'zh-TW', LocalName: 'zh-TW-Voice', StyleList: ['chat'],
      });
      expect(voices[4].Locale).toBe('zh-HK');
    });

    it('saves, loads, and recovers from corrupted localStorage settings', () => {
      expect(loadTTSSettings()).toEqual(DEFAULT_SETTINGS);
      saveTTSSettings({ ...DEFAULT_SETTINGS, rate: 15 });
      expect(loadTTSSettings().rate).toBe(15);

      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      localStorage.setItem(TTS_SETTINGS_KEY, '{invalid-json');
      expect(loadTTSSettings()).toEqual(DEFAULT_SETTINGS);
      errorSpy.mockRestore();
    });

    it('adds an unknown preferred voice when absent from fallback and provider lists', () => {
      const voices = mergeVoicesWithFallback([], 'zh-CN-CustomVoiceNeural');
      const custom = voices.find((v) => v.ShortName === 'zh-CN-CustomVoiceNeural');
      expect(custom).toBeDefined();
      expect(custom?.Locale).toBe('zh-CN');
    });
  });

  describe('SSML and text utilities', () => {
    it('decodes entities once and rejects malformed speech markup without joining tag fragments', () => {
      expect(getTextFromSSML('<speak>A &amp; B &lt; C<break/>D</speak>')).toBe('A & B < C D');
      expect(getTextFromSSML('<speak><scr<break/>ipt>unclosed</speak>')).toBe('');
      expect(getTextFromSSML('<!DOCTYPE speak [<!ENTITY x "word">]><speak>&x;</speak>')).toBe('');
    });

    it('uses the same script and region in voice metadata and speech', () => {
      const voiceName = 'zh-Hant-TW-Test';
      const voice = mergeVoicesWithFallback([], voiceName).find(item => item.Name === voiceName);
      expect(voice?.Locale).toBe('zh-Hant-TW');
      expect(buildAzureSSML('測試', { ...DEFAULT_SETTINGS, voiceName }))
        .toContain('xml:lang="zh-Hant-TW"');
    });

    it('strips SSML tags, checks byte limits, and detects skippable text', () => {
      expect(getTextFromSSML('<speak><mark name="0"/>你好<break time="200ms"/>世界</speak>'))
        .toBe('你好 世界');
      expect(getTextFromSSML('<speak>你好世界</speak>')).toBe('你好世界');
      expect(isSSMLTooLarge('<speak>short</speak>')).toBe(false);
      expect(isSSMLTooLarge('中'.repeat(12000))).toBe(true);

      expect(isSkippableTTSText('   ')).toBe(true);
      expect(isSkippableTTSText('...')).toBe(true);
      expect(isSkippableTTSText('a | b | c\n1 | 2 | 3')).toBe(true);
      expect(isSkippableTTSText('const x = 1;\nreturn x;')).toBe(true);
      expect(isSkippableTTSText('这是一句正常的中文小说正文内容。')).toBe(false);
    });
  });

  describe('TTSPreloadManager adaptive preload thresholds', () => {
    it('adapts preload thresholds based on synthesis latency, misses, and short audio', () => {
      const manager = new TTSPreloadManager(new TTSAudioFetcher(), vi.fn());
      expect(manager.getAdaptivePreloadConfig(60).reason).toBe('default');

      manager.recordSynthesisLatency(500);
      expect(manager.getAdaptivePreloadConfig(60).reason).toBe('fast-synthesis');

      manager.recordSynthesisLatency(8000);
      manager.recordSynthesisLatency(8000);
      expect(manager.getAdaptivePreloadConfig(60).reason).toBe('slow-synthesis');

      manager.recordPreloadMiss(true);
      manager.recordPreloadMiss(true);
      expect(manager.getAdaptivePreloadConfig(60).reason).toBe('preload-misses');
      expect(manager.getAdaptivePreloadConfig(12).reason).toBe('short-audio');
    });
  });

  describe('BackendTTS facade preload and state helpers', () => {
    it('delegates preload queue controls and reports paused state accurately', async () => {
      const tts = new BackendTTS();
      expect(tts.getPreloadQueueLength()).toBe(0);
      expect(tts.getState()).toBe('stopped');
      await expect(tts.speak(`<speak>${'a'.repeat(40_000)}</speak>`)).rejects.toThrow('当前段落过长');

      tts.clearPreloadQueueOnly();
      tts.clearPreload();

      tts.pause();
      expect(tts.getState()).toBe('paused');
      tts.stop();
      expect(tts.getState()).toBe('stopped');
    });
  });
});
