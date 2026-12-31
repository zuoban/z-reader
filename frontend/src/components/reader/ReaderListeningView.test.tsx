import { createRef } from 'react';
import { act, fireEvent, render, screen } from '@/test/render';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
  ReaderListeningView,
  type ReaderListeningViewProps,
} from '@/components/reader/ReaderListeningView';
import { PRESET_STYLES } from '@/hooks/useReaderTheme';
import type { TranscriptParagraph, TranscriptSentence } from '@/hooks/useTTSChapterTranscript';
import { FALLBACK_ZH_VOICES, type TTSSettings } from '@/lib/tts';
import { deferred } from '@/test/deferred';

const uiScheme = PRESET_STYLES.light;

const defaultSettings: TTSSettings = {
  voiceName: '',
  rate: 0,
  highlightMode: 'word',
};

const sampleSentences: TranscriptSentence[] = [
  {
    index: 0,
    sectionIndex: 1,
    blockIndex: 0,
    cfi: 'zr:v1:sec=1&blk=0&off=0&src=1&eblk=0&eoff=12',
    text: '第一句测试朗读正文内容。',
    words: [
      {
        text: '第一句',
        cfi: 'zr:v1:sec=1&blk=0&off=0&src=1&eblk=0&eoff=3',
        start: 0,
        end: 3,
      },
    ],
    estimatedSecondsAt1x: 4,
    cumulativeSecondsAt1x: 0,
  },
  {
    index: 1,
    sectionIndex: 1,
    blockIndex: 0,
    cfi: 'zr:v1:sec=1&blk=0&off=12&src=1&eblk=0&eoff=24',
    text: '第二句接着讲述故事发展。',
    words: [],
    estimatedSecondsAt1x: 4,
    cumulativeSecondsAt1x: 4,
  },
  {
    index: 2,
    sectionIndex: 1,
    blockIndex: 1,
    cfi: 'zr:v1:sec=1&blk=1&off=0&src=1&eblk=1&eoff=12',
    text: '下一段的第三句内容在这里。',
    words: [],
    estimatedSecondsAt1x: 5,
    cumulativeSecondsAt1x: 8,
  },
];

const sampleParagraphs: TranscriptParagraph[] = [
  { blockIndex: 0, sentences: [sampleSentences[0], sampleSentences[1]] },
  { blockIndex: 1, sentences: [sampleSentences[2]] },
];

describe('ReaderListeningView', () => {
  beforeAll(() => {
    Object.defineProperty(window, 'matchMedia', {
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
      writable: true,
    });
  });

  function renderView(overrides: Partial<ReaderListeningViewProps> = {}) {
    const props: ReaderListeningViewProps = {
      expanded: true,
      onExpandedChange: vi.fn(),
      provider: 'microsoft',
      bookId: 'book-1',
      bookTitle: '测试书名',
      bookAuthor: '测试作者',
      bookFormat: 'epub',
      chapterTitle: '第二章 初遇',
      percentage: 42.3,
      sectionIndex: 1,
      sectionCount: 5,
      coverUrl: null,
      coverRef: createRef<HTMLDivElement>(),
      state: 'stopped',
      preparing: false,
      settings: defaultSettings,
      voices: [],
      onStart: vi.fn(async () => true),
      onStop: vi.fn(),
      onNext: vi.fn(),
      onPrev: vi.fn(),
      onJumpToCFI: vi.fn(async () => true),
      onUpdateSettings: vi.fn(),
      onSleepTimerMinutes: vi.fn(),
      onSleepTimerEndOfChapter: vi.fn(),
      onClearSleepTimer: vi.fn(),
      paragraphs: sampleParagraphs,
      sentences: sampleSentences,
      activeSentenceIndex: 0,
      activeSentence: sampleSentences[0],
      activeWordRange: null,
      remainingSeconds: 130,
      estimateRemainingFromIndex: (idx) => Math.max(0, (3 - idx) * 45),
      preset: 'light',
      fontFamily: 'editorial',
      uiScheme,
      ...overrides,
    };
    return { ...render(<ReaderListeningView {...props} />), props };
  }

  it('renders nothing when closed and shows book info, privacy notice, and chapter metadata when open', () => {
    const { rerender, props } = renderView({ expanded: false });
    expect(screen.queryByRole('dialog', { name: '朗读视图' })).not.toBeInTheDocument();

    rerender(<ReaderListeningView {...props} expanded />);
    expect(screen.getByRole('dialog', { name: '朗读视图' })).toBeVisible();
    expect(screen.getByRole('heading', { name: '测试书名' })).toBeVisible();
    expect(screen.getByText('第二章 初遇')).toBeVisible();
    expect(screen.getByText(/第 2 \/ 5 章 · 全书 42%/)).toBeVisible();
    expect(screen.getByText(/开始朗读后，服务器会将所读正文和预读片段发送至微软在线语音服务合成语音/)).toBeVisible();
    expect(screen.getByText('第 1 / 3 句')).toBeVisible();
    expect(screen.getByText('本章约剩 2 分钟')).toBeVisible();
  });

  it('stays open after starting playback, minimizes on collapse/Escape without stopping, and exits on Stop', async () => {
    const { props } = renderView({ state: 'playing' });

    fireEvent.click(screen.getByRole('button', { name: '收起朗读视图' }));
    expect(props.onExpandedChange).toHaveBeenCalledWith(false);
    expect(props.onStop).not.toHaveBeenCalled();

    (props.onExpandedChange as ReturnType<typeof vi.fn>).mockClear();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(props.onExpandedChange).toHaveBeenCalledWith(false);
    expect(props.onStop).not.toHaveBeenCalled();

    (props.onExpandedChange as ReturnType<typeof vi.fn>).mockClear();
    fireEvent.click(screen.getByTitle('停止'));
    expect(props.onStop).toHaveBeenCalledOnce();
    expect(props.onExpandedChange).toHaveBeenCalledWith(false);
  });

  it('stays in the listening view when Start succeeds and allows Stop to cancel a pending start', async () => {
    const { promise: start, resolve: finishStart } = deferred<boolean>();
    const onStart = vi.fn(() => start);
    const { props } = renderView({ onStart });

    fireEvent.click(screen.getByTitle('开始'));
    expect(screen.getByTitle('开始')).toHaveAttribute('aria-busy', 'true');
    expect(screen.getByTitle('停止')).toBeEnabled();

    fireEvent.click(screen.getByTitle('停止'));
    expect(props.onStop).toHaveBeenCalledOnce();
    expect(props.onExpandedChange).toHaveBeenCalledWith(false);

    await act(async () => {
      finishStart(true);
      await start;
    });
  });

  it('does not auto-close when Start resolves to playing', async () => {
    const onStart = vi.fn(async () => true);
    const { props } = renderView({ onStart });

    await act(async () => {
      fireEvent.click(screen.getByTitle('开始'));
    });

    expect(onStart).toHaveBeenCalledOnce();
    expect(props.onExpandedChange).not.toHaveBeenCalledWith(false);
    expect(screen.getByRole('dialog', { name: '朗读视图' })).toBeVisible();
  });

  it('manages speed and sleep timer quick trays including end-of-chapter mode and Escape dismissal', () => {
    const { props } = renderView({
      settings: { ...defaultSettings, rate: 50 },
      sleepTimer: { mode: 'chapter', label: '播完本章后停止' },
    });

    fireEvent.click(screen.getByRole('button', { name: /倍速/ }));
    expect(screen.getByRole('region', { name: '调整朗读倍速' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '1.25倍' }));
    expect(props.onUpdateSettings).toHaveBeenCalledWith({ rate: 25 });

    // Clicking rate reset badge restores 1x
    fireEvent.click(screen.getByRole('button', { name: '当前语速 1.5×，点击恢复 1×' }));
    expect(props.onUpdateSettings).toHaveBeenCalledWith({ rate: 0 });

    // Escape closes tray first without collapsing the view
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('region', { name: '调整朗读倍速' })).not.toBeInTheDocument();
    expect(props.onExpandedChange).not.toHaveBeenCalled();

    // Open sleep timer tray
    fireEvent.click(screen.getByRole('button', { name: '播完本章' }));
    expect(screen.getByRole('region', { name: '设置睡眠定时' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '15分' }));
    expect(props.onSleepTimerMinutes).toHaveBeenCalledWith(15);
    fireEvent.click(screen.getByRole('button', { name: '播完本章', pressed: true }));
    expect(props.onSleepTimerEndOfChapter).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(props.onClearSleepTimer).toHaveBeenCalledOnce();
  });

  it('opens voice settings sub-sheet, forwards preview start, and closes combobox dropdown on Escape first', async () => {
    const onPreviewStart = vi.fn();
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => {})));
    try {
      const { props } = renderView({
        voices: FALLBACK_ZH_VOICES,
        settings: { ...defaultSettings, voiceName: FALLBACK_ZH_VOICES[0].ShortName },
        onPreviewStart,
      });

      fireEvent.click(screen.getByRole('button', { name: '语音' }));
      expect(screen.getByRole('dialog', { name: '语音设置' })).toBeVisible();

      fireEvent.click(screen.getByRole('button', { name: '试听当前语音' }));
      expect(onPreviewStart).toHaveBeenCalledOnce();

      fireEvent.click(screen.getByRole('button', { name: '句子' }));
      expect(props.onUpdateSettings).toHaveBeenCalledWith({ highlightMode: 'sentence' });

      const voiceCombobox = screen.getByRole('combobox', { name: '语音' });
      fireEvent.click(voiceCombobox);
      await act(async () => {
        await Promise.resolve();
      });
      expect(screen.getByRole('listbox')).toBeVisible();

      const escapeEvent = new KeyboardEvent('keydown', {
        key: 'Escape',
        code: 'Escape',
        bubbles: true,
        cancelable: true,
      });
      await act(async () => {
        voiceCombobox.dispatchEvent(escapeEvent);
        await Promise.resolve();
      });

      expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
      expect(screen.getByRole('dialog', { name: '语音设置' })).toBeVisible();
      expect(props.onExpandedChange).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('highlights active sentence/word, jumps when tapping any transcript sentence, and supports back-to-current pill', () => {
    const { container, props } = renderView({
      state: 'playing',
      activeSentenceIndex: 0,
      activeWordRange: { start: 0, end: 3 },
    });

    const activeMarks = container.querySelectorAll('mark.reader-listen-word');
    expect(activeMarks.length).toBeGreaterThanOrEqual(1);
    expect(activeMarks[0]).toHaveTextContent('第一句');

    fireEvent.click(screen.getByRole('button', { name: '下一段的第三句内容在这里。' }));
    expect(props.onJumpToCFI).toHaveBeenCalledWith(sampleSentences[2].cfi, { autoPlay: true });

    // Simulate manual wheel scroll to reveal "回到当前句" pill
    const transcriptScroller = container.querySelector('.reader-listen-transcript') as HTMLElement;
    fireEvent.wheel(transcriptScroller, { deltaY: 120 });
    const locateButton = screen.getByRole('button', { name: '回到当前句' });
    expect(locateButton).toBeVisible();
    fireEvent.click(locateButton);
    expect(screen.queryByRole('button', { name: '回到当前句' })).not.toBeInTheDocument();
  });

  it('toggles mobile cover and transcript tabs and scrubs chapter progress', () => {
    const { props } = renderView({ state: 'playing' });

    const tabToggle = screen.getByRole('button', { name: '切换到字幕视图', pressed: false });
    fireEvent.click(tabToggle);
    expect(screen.getByRole('button', { name: '切换到封面视图', pressed: true })).toBeVisible();

    const scrubber = screen.getByRole('slider', { name: '本章朗读进度' });
    fireEvent.change(scrubber, { target: { value: '2' } });
    expect(screen.getByText('第 3 / 3 句')).toBeVisible();
    fireEvent.pointerUp(scrubber);
    expect(props.onJumpToCFI).toHaveBeenCalledWith(sampleSentences[2].cfi, { autoPlay: true });
  });

  it('handles listening keyboard shortcuts and yields when a parent sheet is open', async () => {
    const onOpenTOC = vi.fn();
    const onCreateBookmark = vi.fn();
    const onOpenThemeSettings = vi.fn();
    const onCyclePreset = vi.fn();
    const onToggleShortcuts = vi.fn();
    const onPrevChapter = vi.fn();
    const onNextChapter = vi.fn();

    const { rerender, props } = renderView({
      state: 'playing',
      canCreateBookmark: true,
      onOpenTOC,
      onCreateBookmark,
      onOpenThemeSettings,
      onCyclePreset,
      onToggleShortcuts,
      onPrevChapter,
      onNextChapter,
    });

    await act(async () => {
      fireEvent.keyDown(window, { key: ' ' });
    });
    expect(props.onStart).toHaveBeenCalledOnce();

    fireEvent.keyDown(window, { key: 'ArrowLeft' });
    expect(props.onPrev).toHaveBeenCalledOnce();

    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(props.onNext).toHaveBeenCalledOnce();

    fireEvent.keyDown(window, { key: 'ArrowLeft', shiftKey: true });
    expect(onPrevChapter).toHaveBeenCalledOnce();

    fireEvent.keyDown(window, { key: 'ArrowRight', shiftKey: true });
    expect(onNextChapter).toHaveBeenCalledOnce();

    fireEvent.keyDown(window, { key: 't' });
    expect(onOpenTOC).toHaveBeenCalledOnce();

    fireEvent.keyDown(window, { key: 'm' });
    expect(onCreateBookmark).toHaveBeenCalledOnce();

    fireEvent.keyDown(window, { key: 's' });
    expect(onOpenThemeSettings).toHaveBeenCalledOnce();

    fireEvent.keyDown(window, { key: 'p' });
    expect(onCyclePreset).toHaveBeenCalledOnce();

    fireEvent.keyDown(window, { key: '?' });
    expect(onToggleShortcuts).toHaveBeenCalledOnce();

    // When a parent sheet (e.g. TOC) is stacked above, listening shortcuts are suppressed.
    rerender(<ReaderListeningView {...props} hasParentSheetOpen />);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(props.onExpandedChange).not.toHaveBeenCalled();
  });

  it('prevents duplicate resume calls and announces errors as assertive alerts', async () => {
    let finishResume!: () => void;
    const resumePromise = new Promise<void>((resolve) => {
      finishResume = resolve;
    });
    const onResume = vi.fn(() => resumePromise);

    const { rerender, props } = renderView({
      state: 'paused',
      resumePromptVisible: true,
      resumePromptMessage: '切回应用后点击继续朗读。',
      onResume,
    });

    const resumeButton = screen.getByRole('button', { name: '继续' });
    fireEvent.click(resumeButton);
    fireEvent.click(resumeButton);
    expect(onResume).toHaveBeenCalledOnce();
    expect(resumeButton).toBeDisabled();

    await act(async () => {
      finishResume();
      await resumePromise;
    });

    rerender(
      <ReaderListeningView
        {...props}
        resumePromptVisible={false}
        ttsStatus={{ headline: '朗读连接异常', detail: '正在重试', tone: 'error' }}
      />,
    );

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('朗读连接异常');
    expect(alert).toHaveAttribute('aria-live', 'assertive');
  });
});
