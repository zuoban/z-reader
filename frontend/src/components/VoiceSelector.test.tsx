import { act, fireEvent, render, screen } from '@/test/render';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { VoiceSelector } from '@/components/VoiceSelector';
import { PRESET_STYLES } from '@/hooks/useReaderTheme';
import { ACCESS_GENERATION_KEY } from '@/lib/library-access';
import { FALLBACK_ZH_VOICES } from '@/lib/tts';
import { claimTTSAudioFocus } from '@/lib/tts-audio-focus';
import { deferred } from '@/test/deferred';
import { audioResponse, installTestAudio, TestAudio } from '@/test/tts-audio';
import type { TTSSettings } from '@/lib/tts';

async function flush() {
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
}

function renderSelector(settings: Partial<TTSSettings> = {}) {
  const props = {
    settings: {
      voiceName: FALLBACK_ZH_VOICES[0].ShortName, rate: 0, highlightMode: 'word' as const,
      ...settings,
    },
    voices: FALLBACK_ZH_VOICES,
    onUpdateSettings: vi.fn(),
    onPreviewStart: vi.fn(),
    uiScheme: PRESET_STYLES.light,
  };
  return { ...render(<VoiceSelector {...props} />), props };
}

describe('VoiceSelector preview lifecycle', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    TestAudio.instances = [];
    installTestAudio();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(audioResponse()));
    Element.prototype.scrollIntoView = vi.fn();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    localStorage.removeItem(ACCESS_GENERATION_KEY);
  });

  it('releases preview resources immediately if access changes while loading', async () => {
    const pending = deferred<Response>();
    vi.mocked(fetch).mockReturnValueOnce(pending.promise);
    renderSelector();
    fireEvent.click(screen.getByRole('button', { name: '试听当前语音' }));
    localStorage.setItem(ACCESS_GENERATION_KEY, 'other');
    pending.resolve(audioResponse());
    await flush();
    expect(screen.getByRole('button', { name: '试听当前语音' })).toBeEnabled();
    expect(vi.getTimerCount()).toBe(0);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it('releases the active object URL when manually stopped', async () => {
    const { props } = renderSelector();
    fireEvent.click(screen.getByRole('button', { name: '试听当前语音' }));
    expect(props.onPreviewStart).toHaveBeenCalledOnce();
    await flush();
    const audio = TestAudio.instances[0];
    expect(audio.paused).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: '停止语音试听' }));
    expect(audio.paused).toBe(true);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:tts-test-1');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('plays a preview that finishes synthesis after thirty seconds', async () => {
    const request = deferred<Response>();
    vi.mocked(fetch).mockReturnValueOnce(request.promise);
    renderSelector();
    fireEvent.click(screen.getByRole('button', { name: '试听当前语音' }));
    const signal = vi.mocked(fetch).mock.calls[0][1]?.signal;

    await act(() => vi.advanceTimersByTimeAsync(40_000));
    expect(signal?.aborted).toBe(false);
    expect(screen.getByRole('button', { name: '停止语音试听' })).toHaveAttribute('aria-busy', 'true');

    request.resolve(audioResponse());
    await flush();
    expect(TestAudio.instances[0].paused).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ignores a request that resolves after stop and a replacement preview', async () => {
    const oldRequest = deferred<Response>();
    vi.mocked(fetch).mockReturnValueOnce(oldRequest.promise);
    const { props } = renderSelector();
    fireEvent.click(screen.getByRole('button', { name: '试听当前语音' }));
    const signal = vi.mocked(fetch).mock.calls[0][1]?.signal;
    fireEvent.click(screen.getByRole('button', { name: '停止语音试听' }));
    expect(signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    fireEvent.click(screen.getByRole('button', { name: '试听当前语音' }));
    await flush();
    oldRequest.resolve(audioResponse());
    await flush();
    expect(TestAudio.instances).toHaveLength(1);
    expect(TestAudio.instances[0].paused).toBe(false);
    expect(props.onPreviewStart).toHaveBeenCalledTimes(2);
  });

  it('ignores a blob completing after unmount and clears the request timeout', async () => {
    const blob = deferred<Blob>();
    vi.mocked(fetch).mockResolvedValue({ ...audioResponse(), blob: () => blob.promise });
    const { unmount } = renderSelector();
    fireEvent.click(screen.getByRole('button', { name: '试听当前语音' }));
    await flush();
    unmount();
    blob.resolve(new Blob(['audio']));
    await flush();
    expect(TestAudio.instances).toHaveLength(0);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('releases resources when playback rejects and exposes a useful error', async () => {
    vi.spyOn(TestAudio.prototype, 'play').mockRejectedValueOnce(new Error('Blocked'));
    renderSelector();
    fireEvent.click(screen.getByRole('button', { name: '试听当前语音' }));
    await flush();
    expect(URL.revokeObjectURL).toHaveBeenCalledOnce();
    expect(screen.getByRole('alert')).toHaveTextContent('试听');
    expect(screen.getByRole('button', { name: '试听当前语音' })).toBeVisible();
  });

  it('pauses a late play resolution without disrupting a newer preview', async () => {
    const play = deferred<void>();
    vi.spyOn(TestAudio.prototype, 'play').mockImplementationOnce(async function (this: TestAudio) {
      this.playCalls += 1;
      await play.promise;
      this.paused = false;
    });
    renderSelector();
    fireEvent.click(screen.getByRole('button', { name: '试听当前语音' }));
    await flush();
    const oldAudio = TestAudio.instances[0];
    fireEvent.click(screen.getByRole('button', { name: '停止语音试听' }));
    fireEvent.click(screen.getByRole('button', { name: '试听当前语音' }));
    await flush();
    play.resolve();
    await flush();
    expect(oldAudio.paused).toBe(true);
    expect(TestAudio.instances[1].paused).toBe(false);
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
  });

  it('stops the current preview when the selected voice changes externally', async () => {
    const { props, rerender } = renderSelector();
    fireEvent.click(screen.getByRole('button', { name: '试听当前语音' }));
    await flush();
    rerender(<VoiceSelector {...props} settings={{
      ...props.settings, voiceName: FALLBACK_ZH_VOICES[1].ShortName,
    }} />);
    expect(TestAudio.instances[0].paused).toBe(true);
    expect(URL.revokeObjectURL).toHaveBeenCalledOnce();
  });

  it('clears a style unsupported by a newly selected voice', async () => {
    const { props } = renderSelector({ style: 'newscast' });
    fireEvent.keyDown(screen.getByRole('combobox', { name: '语音' }), {
      key: 'ArrowDown',
      code: 'ArrowDown',
    });
    await flush();
    fireEvent.click(screen.getByRole('option', { name: '晓伊 (女)' }));
    expect(props.onUpdateSettings).toHaveBeenCalledWith({
      voiceName: FALLBACK_ZH_VOICES[1].ShortName, style: undefined,
    });
    expect(props.onUpdateSettings.mock.calls[0][0]).toHaveProperty('style', undefined);
  });

  it('uses the provider ShortName for selection and preserves a supported style', async () => {
    const { props, rerender } = renderSelector({ style: 'chat' });
    const voices = FALLBACK_ZH_VOICES.map(voice => ({
      ...voice, Name: `Microsoft Server Speech Text to Speech Voice (${voice.ShortName})`,
    }));
    rerender(<VoiceSelector {...props} voices={voices} />);
    expect(screen.getByRole('combobox', { name: '风格' })).toBeVisible();
    fireEvent.keyDown(screen.getByRole('combobox', { name: '语音' }), {
      key: 'ArrowDown',
      code: 'ArrowDown',
    });
    await flush();
    fireEvent.click(screen.getByRole('option', { name: '晓伊 (女)' }));
    expect(props.onUpdateSettings).toHaveBeenCalledWith({
      voiceName: FALLBACK_ZH_VOICES[1].ShortName,
    });
  });

  it('supports native keyboard navigation and prevents Escape from bubbling to window', async () => {
    const { props } = renderSelector();
    const trigger = screen.getByRole('combobox', { name: '语音' });

    fireEvent.keyDown(trigger, { key: 'ArrowDown', code: 'ArrowDown' });
    await flush();
    expect(screen.getByRole('listbox')).toBeVisible();

    const onWindowKeyDown = vi.fn();
    window.addEventListener('keydown', onWindowKeyDown);
    try {
      const escapeEvent = new KeyboardEvent('keydown', {
        key: 'Escape',
        code: 'Escape',
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        trigger.dispatchEvent(escapeEvent);
      });
      await flush();

      expect(escapeEvent.defaultPrevented).toBe(true);
      expect(onWindowKeyDown).not.toHaveBeenCalled();
      expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    } finally {
      window.removeEventListener('keydown', onWindowKeyDown);
    }

    fireEvent.keyDown(trigger, { key: 'ArrowDown', code: 'ArrowDown' });
    await flush();
    fireEvent.keyDown(trigger, { key: 'ArrowDown', code: 'ArrowDown' });
    fireEvent.keyDown(trigger, { key: 'Enter', code: 'Enter' });
    await flush();
    expect(props.onUpdateSettings).toHaveBeenCalled();
  });

  it('stops an active preview when narration claims focus without preview callbacks', async () => {
    const { props, rerender } = renderSelector();
    rerender(<VoiceSelector {...props} onPreviewStart={undefined} />);
    fireEvent.click(screen.getByRole('button', { name: '试听当前语音' }));
    await flush();
    const audio = TestAudio.instances[0];
    expect(audio.paused).toBe(false);
    const narrationLostFocus = vi.fn();
    let release!: () => void;
    act(() => { release = claimTTSAudioFocus({}, narrationLostFocus); });
    try {
      expect(audio.paused).toBe(true);
      expect(URL.revokeObjectURL).toHaveBeenCalledOnce();
      expect(screen.getByRole('button', { name: '试听当前语音' })).toBeEnabled();
      const releaseOther = claimTTSAudioFocus({}, vi.fn());
      expect(narrationLostFocus).toHaveBeenCalledOnce();
      releaseOther();
    } finally {
      release();
    }
  });

  it('cannot play a late response after focus has transferred to narration', async () => {
    const request = deferred<Response>();
    vi.mocked(fetch).mockReturnValueOnce(request.promise);
    renderSelector();
    fireEvent.click(screen.getByRole('button', { name: '试听当前语音' }));
    const signal = vi.mocked(fetch).mock.calls[0][1]?.signal;
    let release!: () => void;
    act(() => { release = claimTTSAudioFocus({}, vi.fn()); });
    try {
      expect(signal?.aborted).toBe(true);
      request.resolve(audioResponse());
      await flush();
      expect(TestAudio.instances).toHaveLength(0);
      expect(URL.createObjectURL).not.toHaveBeenCalled();
    } finally {
      release();
    }
  });

  it('surfaces loading, error, empty states, and selected option semantics', async () => {
    const onReloadVoices = vi.fn();
    const { props, rerender } = renderSelector();

    const trigger = screen.getByRole('combobox', { name: '语音' });
    fireEvent.click(trigger);
    await flush();
    expect(trigger).toHaveAttribute('data-expanded', 'true');
    expect(screen.getByRole('option', { name: '晓晓 多语种 (女)' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('option', { name: '晓伊 (女)' })).toHaveAttribute('aria-selected', 'false');

    rerender(
      <VoiceSelector
        {...props}
        voices={[]}
        voicesLoading
        onReloadVoices={onReloadVoices}
      />
    );
    const reloadButton = screen.getByRole('button', { name: '重新加载语音' });
    expect(reloadButton).toBeDisabled();
    expect(reloadButton).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByRole('status')).toHaveTextContent('正在加载声音列表');

    rerender(
      <VoiceSelector
        {...props}
        voices={[]}
        voicesLoading={false}
        voicesError="声音列表拉取失败"
        onReloadVoices={onReloadVoices}
      />
    );
    expect(screen.getByRole('alert')).toHaveTextContent('声音列表拉取失败');
    fireEvent.click(screen.getByRole('button', { name: '重新加载语音' }));
    expect(onReloadVoices).toHaveBeenCalledOnce();

    rerender(
      <VoiceSelector
        {...props}
        voices={[]}
        voicesLoading={false}
        voicesError={null}
        onReloadVoices={onReloadVoices}
      />
    );
    expect(screen.getByText(/暂无可用语音/)).toBeVisible();
  });

  it('distinguishes preview loading from playing and omits empty gender parentheses', async () => {
    const request = deferred<Response>();
    vi.mocked(fetch).mockReturnValueOnce(request.promise);
    renderSelector();

    const previewButton = screen.getByRole('button', { name: '试听当前语音' });
    expect(previewButton).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(previewButton);
    const loadingButton = screen.getByRole('button', { name: '停止语音试听' });
    expect(loadingButton).toHaveAttribute('aria-busy', 'true');
    expect(loadingButton).toHaveAttribute('aria-pressed', 'true');
    expect(loadingButton).toHaveAttribute('title', '取消语音试听');

    request.resolve(audioResponse());
    await flush();
    expect(loadingButton).not.toHaveAttribute('aria-busy');
    expect(loadingButton).toHaveAttribute('title', '停止语音试听');

    render(
      <VoiceSelector
        settings={{ voiceName: 'zh-CN-CustomNeural', rate: 0, highlightMode: 'word' }}
        voices={[
          {
            Name: 'zh-CN-CustomNeural',
            DisplayName: 'Custom',
            ShortName: 'zh-CN-CustomNeural',
            LocalName: '自定义音色',
            Locale: 'zh-CN',
            Gender: '',
          },
        ]}
        onUpdateSettings={vi.fn()}
        uiScheme={PRESET_STYLES.light}
      />
    );
    const customCombos = screen.getAllByRole('combobox', { name: '语音' });
    expect(customCombos[customCombos.length - 1]).toHaveTextContent('自定义音色');
    expect(customCombos[customCombos.length - 1]).not.toHaveTextContent('()');
  });

  it('shows available Chinese voice count badge only after loading finishes', () => {
    const { container, rerender } = render(
      <VoiceSelector
        settings={{ voiceName: FALLBACK_ZH_VOICES[0].ShortName, rate: 0, highlightMode: 'word' }}
        voices={FALLBACK_ZH_VOICES}
        voicesLoading={false}
        onUpdateSettings={vi.fn()}
        uiScheme={PRESET_STYLES.light}
      />,
    );

    const badge = container.querySelector(`[data-voice-count="${FALLBACK_ZH_VOICES.length}"]`);
    expect(badge).toHaveTextContent(`${FALLBACK_ZH_VOICES.length} 个可用`);

    rerender(
      <VoiceSelector
        settings={{ voiceName: FALLBACK_ZH_VOICES[0].ShortName, rate: 0, highlightMode: 'word' }}
        voices={FALLBACK_ZH_VOICES}
        voicesLoading
        onUpdateSettings={vi.fn()}
        uiScheme={PRESET_STYLES.light}
      />,
    );

    expect(container.querySelector('[data-voice-count]')).not.toBeInTheDocument();
  });

  it('groups multi-language voices with language filters and sends localized preview text', async () => {
    const onUpdateSettings = vi.fn();
    const enVoice = {
      Name: 'Microsoft Server Speech Text to Speech Voice (en-US, JennyNeural)',
      DisplayName: 'Jenny',
      ShortName: 'en-US-JennyNeural',
      LocalName: 'Jenny',
      Locale: 'en-US',
      Gender: 'Female',
    };
    const jaVoice = {
      Name: 'ja-JP-NanamiNeural',
      DisplayName: 'Nanami',
      ShortName: 'ja-JP-NanamiNeural',
      LocalName: 'Nanami',
      Locale: 'ja-JP',
      Gender: 'Female',
    };
    const voices = [FALLBACK_ZH_VOICES[0], enVoice, jaVoice];
    const { rerender } = render(
      <VoiceSelector
        settings={{ voiceName: FALLBACK_ZH_VOICES[0].ShortName, rate: 0, highlightMode: 'word' }}
        voices={voices}
        onUpdateSettings={onUpdateSettings}
        uiScheme={PRESET_STYLES.light}
      />,
    );

    expect(screen.getByRole('group', { name: '语音语言筛选' })).toBeVisible();
    const enButton = screen.getByRole('button', { name: '英语' });
    fireEvent.click(enButton);
    expect(enButton).toHaveAttribute('aria-pressed', 'true');

    fireEvent.keyDown(screen.getByRole('combobox', { name: '语音' }), {
      key: 'ArrowDown',
      code: 'ArrowDown',
    });
    await flush();
    fireEvent.click(screen.getByRole('option', { name: 'Jenny (女 · en-US)' }));
    expect(onUpdateSettings).toHaveBeenCalledWith({ voiceName: 'en-US-JennyNeural' });

    rerender(
      <VoiceSelector
        settings={{ voiceName: 'en-US-JennyNeural', rate: 0, highlightMode: 'word' }}
        voices={voices}
        onUpdateSettings={onUpdateSettings}
        uiScheme={PRESET_STYLES.light}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '试听当前语音' }));
    await flush();

    const [, init] = vi.mocked(fetch).mock.calls[0];
    const parsedBody = JSON.parse(String(init?.body)) as { ssml: string };
    expect(parsedBody.ssml).toContain('xml:lang="en-US"');
    const parsedDoc = new DOMParser().parseFromString(parsedBody.ssml, 'application/xml');
    const spokenText = (parsedDoc.documentElement.textContent ?? '').replace(/\s+/g, ' ').trim();
    expect(spokenText).toContain('Hello,');
    expect(spokenText).toContain('this is a voice preview sample.');
  });
});
