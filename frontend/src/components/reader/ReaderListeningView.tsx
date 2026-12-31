import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from 'react';
import {
  AlignLeft,
  AudioLines,
  Bookmark,
  BookOpen,
  ChevronDown,
  ChevronRight,
  Gauge,
  List,
  Loader2,
  Moon,
  Pause,
  Play,
  SkipBack,
  SkipForward,
  Square,
} from 'lucide-react';
import { BookCoverFace } from '@/components/BookCoverFace';
import {
  TTSQuickTray,
  TTSVoiceSettingsSheet,
  type ListeningTrayKind,
} from '@/components/tts/TTSListeningSubSheets';
import { TTSListeningTranscript } from '@/components/tts/TTSListeningTranscript';
import { TTSResumePrompt, TTSStatusBanner } from '@/components/tts/TTSStatusBanner';
import type { TTSSleepTimer, TTSStatusInfo } from '@/components/tts/types';
import {
  FONT_FAMILY_OPTIONS,
  type ReaderFontFamily,
  type ReaderThemePreset,
  type ThemeColors,
} from '@/hooks/useReaderThemeState';
import type {
  ActiveWordRange,
  TranscriptParagraph,
  TranscriptSentence,
} from '@/hooks/useTTSChapterTranscript';
import type { SpeechProvider } from '@/lib/auth-api';
import { getReaderChromeThemeVars, getReaderPanelThemeVars } from '@/lib/reader-ui';
import { speechProviderName } from '@/lib/speech-privacy';
import { formatChapterRemainingTime } from '@/lib/tts-helpers';
import type { TTSSettings, TTSState, Voice } from '@/lib/tts';
import { cn } from '@/lib/utils';
import { t } from '@/locales';
import '@/app/styles/reader-listening.css';

type MobileListeningTab = 'cover' | 'transcript';

export interface ReaderListeningViewProps {
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
  provider?: SpeechProvider;
  bookId: string;
  bookTitle: string;
  bookAuthor?: string;
  bookFormat?: string;
  chapterTitle?: string;
  percentage: number;
  sectionIndex: number | null;
  sectionCount: number;
  coverUrl: string | null;
  coverRef: React.RefObject<HTMLDivElement | null>;
  state: TTSState;
  preparing?: boolean;
  settings: TTSSettings;
  voices: Voice[];
  voicesLoading?: boolean;
  voicesError?: string | null;
  onReloadVoices?: () => void | Promise<void>;
  onStart: () => Promise<boolean>;
  onStop: () => void;
  onNext: () => void | Promise<void>;
  onPrev: () => void | Promise<void>;
  onJumpToCFI: (cfi: string, options?: { autoPlay?: boolean }) => Promise<boolean>;
  onUpdateSettings: (settings: Partial<TTSSettings>) => void;
  onPreviewStart?: () => void;
  onResume?: () => void | Promise<void>;
  resumePromptVisible?: boolean;
  resumePromptMessage?: string;
  ttsStatus?: TTSStatusInfo;
  sleepTimer?: TTSSleepTimer;
  onSleepTimerMinutes: (minutes: number) => void;
  onSleepTimerEndOfChapter: () => void;
  onClearSleepTimer: () => void;
  paragraphs: TranscriptParagraph[];
  sentences: TranscriptSentence[];
  transcriptLoading?: boolean;
  activeSentenceIndex: number;
  activeSentence?: TranscriptSentence;
  activeWordRange: ActiveWordRange | null;
  remainingSeconds: number;
  estimateRemainingFromIndex: (index: number) => number;
  preset: ReaderThemePreset;
  fontFamily: ReaderFontFamily;
  fontSize?: number;
  lineHeight?: number;
  uiScheme: ThemeColors;
  overlayContainer?: HTMLElement | null;
  hasParentSheetOpen?: boolean;
  isCurrentBookmarked?: boolean;
  canCreateBookmark?: boolean;
  isSavingBookmark?: boolean;
  onCreateBookmark?: () => void | Promise<unknown>;
  onOpenTOC?: () => void;
  onOpenThemeSettings?: () => void;
  onCyclePreset?: () => void;
  onToggleShortcuts?: () => void;
  onPrevChapter?: () => void | Promise<void>;
  onNextChapter?: () => void | Promise<void>;
}

function formatCountdownClock(endsAt: number, now: number): string {
  const remainingSec = Math.max(0, Math.ceil((endsAt - now) / 1000));
  const mins = Math.floor(remainingSec / 60);
  const secs = remainingSec % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

function renderPreviewContent(text: string, wordRange: ActiveWordRange | null) {
  if (
    !wordRange ||
    wordRange.start < 0 ||
    wordRange.end <= wordRange.start ||
    wordRange.end > text.length
  ) {
    return text;
  }
  return (
    <>
      {text.slice(0, wordRange.start)}
      <mark className="reader-listen-word">{text.slice(wordRange.start, wordRange.end)}</mark>
      {text.slice(wordRange.end)}
    </>
  );
}

export function ReaderListeningView({
  expanded,
  onExpandedChange,
  provider,
  bookId,
  bookTitle,
  bookAuthor,
  bookFormat,
  chapterTitle,
  percentage,
  sectionIndex,
  sectionCount,
  coverUrl,
  coverRef,
  state,
  preparing = false,
  settings,
  voices,
  voicesLoading = false,
  voicesError = null,
  onReloadVoices,
  onStart,
  onStop,
  onNext,
  onPrev,
  onJumpToCFI,
  onUpdateSettings,
  onPreviewStart,
  onResume,
  resumePromptVisible = false,
  resumePromptMessage = t('朗读被系统中断，轻触即可继续。'),
  ttsStatus,
  sleepTimer,
  onSleepTimerMinutes,
  onSleepTimerEndOfChapter,
  onClearSleepTimer,
  paragraphs,
  sentences,
  transcriptLoading = false,
  activeSentenceIndex,
  activeSentence,
  activeWordRange,
  remainingSeconds,
  estimateRemainingFromIndex,
  preset,
  fontFamily,
  fontSize = 17,
  lineHeight = 1.75,
  uiScheme,
  overlayContainer,
  hasParentSheetOpen = false,
  isCurrentBookmarked = false,
  canCreateBookmark = false,
  isSavingBookmark = false,
  onCreateBookmark,
  onOpenTOC,
  onOpenThemeSettings,
  onCyclePreset,
  onToggleShortcuts,
  onPrevChapter,
  onNextChapter,
}: ReaderListeningViewProps) {
  const [mobileTab, setMobileTab] = useState<MobileListeningTab>('cover');
  const [activeTray, setActiveTray] = useState<ListeningTrayKind>(null);
  const [voiceSheetOpen, setVoiceSheetOpen] = useState(false);
  const [voiceDropdownOpen, setVoiceDropdownOpen] = useState(false);
  const [isPending, setIsPending] = useState(false);
  const [isResuming, setIsResuming] = useState(false);
  const [scrubIndex, setScrubIndex] = useState<number | null>(null);
  const [clockNow, setClockNow] = useState(() => Date.now());

  const rootRef = useRef<HTMLDivElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const operationRef = useRef(0);
  const pendingRef = useRef(false);
  const resumingRef = useRef(false);
  const mountedRef = useRef(true);
  const scrubCommitRef = useRef<number | null>(null);

  const isBusy = isPending || preparing;
  const isPlaying = state === 'playing';
  const isPaused = state === 'paused';
  const isActive = state !== 'stopped';
  const isDark = preset === 'dark';
  const sleepTimerActive = Boolean(sleepTimer?.mode && sleepTimer.mode !== 'off');
  const visibleTray = expanded ? activeTray : null;
  const isVoiceSheetOpen = expanded && voiceSheetOpen;
  const isVoiceDropdownOpen = isVoiceSheetOpen && voiceDropdownOpen;
  const activeScrubIndex = expanded ? scrubIndex : null;

  const fontStack = FONT_FAMILY_OPTIONS[fontFamily]?.stack ?? FONT_FAMILY_OPTIONS.editorial.stack;
  const titleLabel = bookTitle.trim() || t('未命名书籍');
  const authorLabel = bookAuthor?.trim() || '';
  const formatLabel = bookFormat ? bookFormat.toUpperCase() : t('电子书');
  const formattedRate = `${Number((1 + settings.rate / 100).toFixed(2))}×`;
  const roundedPercentage = Math.round(Math.max(0, Math.min(100, percentage)));

  const totalSentences = sentences.length;
  const displayedIndex = activeScrubIndex !== null
    ? activeScrubIndex
    : activeSentenceIndex >= 0
      ? activeSentenceIndex
      : 0;
  const displayedRemaining = activeScrubIndex !== null
    ? estimateRemainingFromIndex(activeScrubIndex)
    : remainingSeconds;
  const chapterProgressPct = totalSentences > 1
    ? (displayedIndex / (totalSentences - 1)) * 100
    : totalSentences === 1
      ? 100
      : 0;

  const canPrevChapter = sectionIndex !== null && sectionIndex > 0;
  const canNextChapter = sectionIndex !== null && sectionCount > 0 && sectionIndex < sectionCount - 1;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      operationRef.current += 1;
    };
  }, []);

  // Reset mobile tab back to cover console if viewport widens into desktop split layout.
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mql = window.matchMedia('(min-width: 64rem)');
    const handleChange = (event: MediaQueryListEvent) => {
      if (event.matches) setMobileTab('cover');
    };
    mql.addEventListener('change', handleChange);
    return () => mql.removeEventListener('change', handleChange);
  }, []);

  // Focus management when opening and closing the listening view.
  useEffect(() => {
    if (!expanded) return;
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    rootRef.current?.focus({ preventScroll: true });
    return () => {
      const prevFocus = previousFocusRef.current;
      previousFocusRef.current = null;
      if (prevFocus && prevFocus.isConnected) {
        prevFocus.focus({ preventScroll: true });
      }
    };
  }, [expanded]);

  // Live countdown ticker while a minute-based sleep timer is active and the view is visible.
  useEffect(() => {
    if (!expanded || sleepTimer?.mode !== 'minutes' || !sleepTimer.endsAt) return;
    const id = window.setInterval(() => {
      setClockNow(Date.now());
    }, 1000);
    return () => window.clearInterval(id);
  }, [expanded, sleepTimer?.endsAt, sleepTimer?.mode]);

  const sleepTimerShortBadge = useMemo(() => {
    if (!sleepTimerActive || !sleepTimer) return null;
    if (sleepTimer.mode === 'chapter') return t('播完本章');
    if (sleepTimer.endsAt) {
      const maxRemainingMs = sleepTimer.minutes ? sleepTimer.minutes * 60_000 : Infinity;
      const effectiveNow = Math.max(clockNow, sleepTimer.endsAt - maxRemainingMs);
      return formatCountdownClock(sleepTimer.endsAt, effectiveNow);
    }
    return sleepTimer.minutes ? `${sleepTimer.minutes}${t('分')}` : t('已开启');
  }, [clockNow, sleepTimer, sleepTimerActive]);

  const closeView = useCallback(() => {
    setActiveTray(null);
    setVoiceSheetOpen(false);
    setVoiceDropdownOpen(false);
    setScrubIndex(null);
    onExpandedChange(false);
  }, [onExpandedChange]);

  const handleStartClick = useCallback(async () => {
    if (pendingRef.current || preparing) return;
    const operation = ++operationRef.current;
    pendingRef.current = true;
    setIsPending(true);
    try {
      await onStart();
    } finally {
      if (operation === operationRef.current) {
        pendingRef.current = false;
        if (mountedRef.current) setIsPending(false);
      }
    }
  }, [onStart, preparing]);

  const handleStopClick = useCallback(() => {
    operationRef.current += 1;
    pendingRef.current = false;
    setIsPending(false);
    setActiveTray(null);
    setVoiceSheetOpen(false);
    onStop();
    onExpandedChange(false);
  }, [onExpandedChange, onStop]);

  const handleResumeClick = useCallback(async () => {
    if (resumingRef.current || !onResume) return;
    resumingRef.current = true;
    setIsResuming(true);
    try {
      await onResume();
    } finally {
      resumingRef.current = false;
      if (mountedRef.current) setIsResuming(false);
    }
  }, [onResume]);

  const handleSelectSentence = useCallback((sentence: TranscriptSentence) => {
    setScrubIndex(null);
    void onJumpToCFI(sentence.cfi, { autoPlay: true });
  }, [onJumpToCFI]);

  const commitScrub = useCallback((index: number) => {
    setScrubIndex(null);
    scrubCommitRef.current = null;
    const target = sentences[index];
    if (!target) return;
    void onJumpToCFI(target.cfi, { autoPlay: true });
  }, [onJumpToCFI, sentences]);

  // Listening view keyboard shortcuts (only active when no parent sheet or voice sub-sheet is open).
  useEffect(() => {
    if (!expanded || hasParentSheetOpen || isVoiceSheetOpen) return;

    function handleKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;

      const target = event.target instanceof Element ? event.target : null;
      if (
        target?.matches('input:not([type="range"]), textarea, select') ||
        (target && 'isContentEditable' in target && (target as HTMLElement).isContentEditable)
      ) {
        return;
      }

      if (event.key === 'Escape') {
        event.preventDefault();
        if (visibleTray !== null) {
          setActiveTray(null);
        } else {
          closeView();
        }
        return;
      }

      if (event.key === '?' || (event.key === '/' && event.shiftKey)) {
        if (onToggleShortcuts) {
          event.preventDefault();
          onToggleShortcuts();
        }
        return;
      }

      const isRangeInput = target?.matches('input[type="range"]') ?? false;
      const isInteractiveButton = Boolean(
        target?.closest('button, a, [role="button"], [role="slider"]'),
      );

      switch (event.key) {
        case ' ':
          if (!isInteractiveButton && !isRangeInput) {
            event.preventDefault();
            void handleStartClick();
          }
          break;
        case 'ArrowLeft':
          if (isRangeInput) break;
          event.preventDefault();
          if (event.shiftKey) {
            if (canPrevChapter) void onPrevChapter?.();
          } else if (isActive && !isBusy) {
            void onPrev();
          }
          break;
        case 'ArrowRight':
          if (isRangeInput) break;
          event.preventDefault();
          if (event.shiftKey) {
            if (canNextChapter) void onNextChapter?.();
          } else if (isActive && !isBusy) {
            void onNext();
          }
          break;
        case 't':
        case 'T':
          if (!event.shiftKey && onOpenTOC) {
            event.preventDefault();
            setActiveTray(null);
            onOpenTOC();
          }
          break;
        case 'm':
        case 'M':
          if (!event.shiftKey && canCreateBookmark && !isSavingBookmark && onCreateBookmark) {
            event.preventDefault();
            void onCreateBookmark();
          }
          break;
        case 's':
        case 'S':
          if (!event.shiftKey && onOpenThemeSettings) {
            event.preventDefault();
            setActiveTray(null);
            onOpenThemeSettings();
          }
          break;
        case 'p':
        case 'P':
          if (!event.shiftKey && onCyclePreset) {
            event.preventDefault();
            onCyclePreset();
          }
          break;
      }
    }

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    canCreateBookmark,
    canNextChapter,
    canPrevChapter,
    closeView,
    expanded,
    handleStartClick,
    hasParentSheetOpen,
    isActive,
    isBusy,
    isSavingBookmark,
    isVoiceSheetOpen,
    onCreateBookmark,
    onCyclePreset,
    onNext,
    onNextChapter,
    onOpenThemeSettings,
    onOpenTOC,
    onPrev,
    onPrevChapter,
    onToggleShortcuts,
    visibleTray,
  ]);

  if (!expanded) return null;

  const primaryTitle = isPlaying ? t('暂停') : isPaused ? t('继续') : t('开始');
  const primaryAriaLabel = t('{0}朗读', primaryTitle);

  const playbackStatus = isBusy && (!ttsStatus || ttsStatus.tone === 'idle')
    ? { headline: t('正在准备朗读'), tone: 'active' as const }
    : ttsStatus ?? {
        headline: isPlaying ? t('正在朗读') : isPaused ? t('朗读已暂停') : t('准备朗读'),
      };

  const themeVars: CSSProperties = {
    ...getReaderPanelThemeVars(uiScheme),
    ...getReaderChromeThemeVars(uiScheme),
    '--reader-listen-bg': uiScheme.bg,
    '--reader-listen-surface': uiScheme.cardBg,
    '--reader-listen-border': uiScheme.cardBorder,
    '--reader-listen-hover': uiScheme.buttonBg,
    '--reader-listen-fg': uiScheme.fg,
    '--reader-listen-muted': uiScheme.mutedText,
    '--reader-listen-accent': uiScheme.link,
  } as CSSProperties;

  const previewSentence =
    (activeScrubIndex !== null ? sentences[activeScrubIndex] : activeSentence) ?? sentences[0];

  const chapterMetaSummary =
    sectionIndex !== null && sectionCount > 0
      ? `${t('第 {0} / {1} 章', sectionIndex + 1, sectionCount)} · ${t('全书 {0}%', roundedPercentage)}`
      : t('全书 {0}%', roundedPercentage);

  const isActionableStatus = Boolean(
    isBusy ||
    ttsStatus?.tone === 'warning' ||
    ttsStatus?.tone === 'error' ||
    (!isActive && ttsStatus?.headline === t('睡眠定时已结束')),
  );

  const toggleTray = (kind: Exclude<ListeningTrayKind, null>) => {
    setActiveTray((current) => (current === kind ? null : kind));
  };

  return (
    <>
      <div
        ref={rootRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={t('朗读视图')}
        data-reader-listening-view="true"
        data-reader-interactive="true"
        data-reader-dark={isDark ? 'true' : undefined}
        className="reader-listen-root fixed inset-0 z-[70] flex flex-col overflow-hidden outline-none"
        style={themeVars}
      >
        {/* Top bar */}
        <header className="reader-listen-topbar shrink-0">
          <div className="flex min-w-0 items-center justify-start">
            <button
              type="button"
              onClick={closeView}
              aria-label={t('收起朗读视图')}
              title={t('收起回原文 (Esc)')}
              className="reader-listen-icon-btn"
            >
              <ChevronDown className="size-5" strokeWidth={1.75} aria-hidden="true" />
              <span className="hidden text-xs font-medium sm:inline">{t('收起回原文')}</span>
            </button>
          </div>

          <button
            type="button"
            onClick={() => {
              setActiveTray(null);
              onOpenTOC?.();
            }}
            disabled={!onOpenTOC}
            title={chapterTitle || titleLabel}
            className="reader-listen-chapter-trigger min-w-0"
          >
            <span className="block truncate text-sm font-medium leading-tight">
              {chapterTitle || titleLabel}
            </span>
            <span
              className="mt-0.5 block truncate text-[11px] tabular-nums leading-tight"
              style={{ color: 'var(--reader-listen-muted)' }}
            >
              {chapterMetaSummary}
            </span>
          </button>

          <div className="flex shrink-0 items-center justify-end gap-1">
            <button
              type="button"
              onClick={() => {
                setActiveTray(null);
                setMobileTab((prev) => (prev === 'cover' ? 'transcript' : 'cover'));
              }}
              aria-pressed={mobileTab === 'transcript'}
              aria-label={mobileTab === 'cover' ? t('切换到字幕视图') : t('切换到封面视图')}
              title={mobileTab === 'cover' ? t('字幕视图') : t('封面视图')}
              className="reader-listen-tab-toggle lg:hidden"
            >
              {mobileTab === 'cover' ? (
                <>
                  <AlignLeft className="size-4" strokeWidth={1.75} aria-hidden="true" />
                  <span>{t('字幕')}</span>
                </>
              ) : (
                <>
                  <BookOpen className="size-4" strokeWidth={1.75} aria-hidden="true" />
                  <span>{t('封面')}</span>
                </>
              )}
            </button>

            {onOpenThemeSettings && (
              <button
                type="button"
                onClick={() => {
                  setActiveTray(null);
                  onOpenThemeSettings();
                }}
                aria-label={t('阅读外观')}
                title={t('阅读外观')}
                className="reader-listen-icon-btn w-11 justify-center px-0 lg:w-9"
              >
                <span className="font-serif text-sm font-semibold tracking-tight">Aa</span>
              </button>
            )}
          </div>
        </header>

        {/* Main dual-view stage */}
        <div className="reader-listen-body mx-auto flex min-h-0 w-full max-w-[72rem] flex-1 flex-col lg:grid lg:grid-cols-[minmax(20rem,24rem)_minmax(0,1fr)] lg:px-8">
          {/* Left / Mobile Cover Console */}
          <section
            aria-label={t('朗读控制')}
            className={cn(
              'reader-listen-console relative min-h-0 flex-1 flex-col px-5 sm:px-8 lg:flex lg:pl-0 lg:pr-8',
              mobileTab === 'transcript' ? 'hidden lg:flex' : 'flex',
            )}
          >
            <div className="reader-listen-console-inner mx-auto min-h-0 w-full flex-1 justify-center">
              {/* Book identity + mobile live sentence preview */}
              <div className="reader-listen-identity flex min-h-0 flex-col items-center">
                <div
                  ref={coverRef}
                  className="reader-listen-cover relative aspect-[2/3] shrink-0 overflow-hidden"
                >
                  <BookCoverFace
                    coverUrl={coverUrl}
                    titleLabel={titleLabel}
                    author={authorLabel || undefined}
                    bookId={bookId}
                    formatLabel={formatLabel}
                    priority
                  />
                  <span aria-hidden="true" className="reader-listen-cover-spine" />
                </div>

                <div className="w-full max-w-sm space-y-1 text-center">
                  <h1
                    className="line-clamp-2 text-lg font-semibold leading-snug tracking-[-0.015em] sm:text-xl"
                    style={{ fontFamily: fontStack, color: 'var(--reader-listen-fg)' }}
                  >
                    {titleLabel}
                  </h1>
                  {authorLabel && (
                    <p
                      className="truncate text-xs sm:text-sm"
                      style={{ color: 'var(--reader-listen-muted)' }}
                    >
                      {authorLabel}
                    </p>
                  )}
                </div>

                {/* Mobile-only interactive live sentence preview card */}
                <button
                  type="button"
                  onClick={() => {
                    setActiveTray(null);
                    setMobileTab('transcript');
                  }}
                  aria-label={t('切换到字幕视图')}
                  className="reader-listen-preview-card w-full text-left lg:hidden"
                >
                  <p
                    className="line-clamp-2 text-[15px] leading-relaxed"
                    style={{ fontFamily: fontStack, color: 'var(--reader-listen-fg)' }}
                  >
                    {previewSentence
                      ? renderPreviewContent(
                          previewSentence.text,
                          activeScrubIndex === null && isActive ? activeWordRange : null,
                        )
                      : transcriptLoading
                        ? t('加载中…')
                        : t('点击开始从当前位置朗读')}
                  </p>
                  <span
                    className="mt-1.5 inline-flex items-center gap-0.5 text-[11px] font-medium"
                    style={{ color: 'var(--reader-listen-accent)' }}
                  >
                    <span>{t('点击查看全文字幕')}</span>
                    <ChevronRight className="size-3.5" aria-hidden="true" />
                  </span>
                </button>
              </div>

              {/* Scrubber, calm status/privacy, transport buttons, floating tray, utility bar */}
              <div className="reader-listen-controls relative flex w-full shrink-0 flex-col">
                {/* Chapter sentence scrubber */}
                <div className="space-y-1">
                  <input
                    type="range"
                    min={0}
                    max={Math.max(0, totalSentences - 1)}
                    step={1}
                    value={Math.min(displayedIndex, Math.max(0, totalSentences - 1))}
                    disabled={totalSentences <= 1}
                    aria-label={t('本章朗读进度')}
                    aria-valuetext={
                      totalSentences > 0
                        ? t('本章第 {0} / {1} 句', displayedIndex + 1, totalSentences)
                        : undefined
                    }
                    onChange={(event) => {
                      const nextIndex = Number(event.target.value);
                      scrubCommitRef.current = nextIndex;
                      setScrubIndex(nextIndex);
                    }}
                    onPointerUp={() => {
                      if (scrubCommitRef.current !== null) {
                        commitScrub(scrubCommitRef.current);
                      }
                    }}
                    onKeyUp={(event) => {
                      if (
                        (event.key === 'ArrowLeft' ||
                          event.key === 'ArrowRight' ||
                          event.key === 'Home' ||
                          event.key === 'End') &&
                        scrubCommitRef.current !== null
                      ) {
                        commitScrub(scrubCommitRef.current);
                      }
                    }}
                    onBlur={() => {
                      if (scrubCommitRef.current !== null) {
                        commitScrub(scrubCommitRef.current);
                      }
                    }}
                    className="reader-listen-scrubber w-full"
                    style={
                      {
                        '--listen-scrub-progress': `${chapterProgressPct}%`,
                      } as CSSProperties
                    }
                  />
                  <div
                    className="flex items-center justify-between gap-2 text-xs tabular-nums"
                    style={{ color: 'var(--reader-listen-muted)' }}
                  >
                    <span>
                      {totalSentences > 0
                        ? t('第 {0} / {1} 句', displayedIndex + 1, totalSentences)
                        : '—'}
                    </span>
                    <span>
                      {totalSentences > 0
                        ? formatChapterRemainingTime(displayedRemaining)
                        : ''}
                    </span>
                  </div>
                </div>

                {/* Actionable status / Resume prompt / Calm privacy note / Quiet live state */}
                <div className="reader-listen-status-slot min-h-0">
                  {resumePromptVisible && (!isBusy || isResuming) ? (
                    <TTSResumePrompt
                      title={
                        ttsStatus?.tone === 'warning' || ttsStatus?.tone === 'error'
                          ? ttsStatus.headline
                          : undefined
                      }
                      message={resumePromptMessage}
                      isResuming={isResuming}
                      onResume={handleResumeClick}
                      uiScheme={uiScheme}
                    />
                  ) : isActionableStatus ? (
                    <TTSStatusBanner ttsStatus={playbackStatus} isActive={isActive} />
                  ) : !isActive ? (
                    <p
                      className="reader-listen-privacy px-1 text-center text-xs leading-5"
                      style={{ color: 'var(--reader-listen-muted)' }}
                    >
                      {t(
                        '开始朗读后，服务器会将所读正文和预读片段发送至{0}合成语音。',
                        speechProviderName(provider),
                      )}{' '}
                      {t('音频会缓存在服务器和此浏览器，可在书架的「备份与隐私」中清理。')}
                    </p>
                  ) : (
                    <div
                      role="status"
                      aria-live="polite"
                      className="flex items-center justify-center gap-2 py-0.5 text-xs"
                      style={{ color: 'var(--reader-listen-muted)' }}
                    >
                      <span
                        aria-hidden="true"
                        className="reader-listen-live-dot"
                        data-playing={isPlaying ? 'true' : undefined}
                      />
                      <span>{isPlaying ? t('正在朗读') : t('朗读已暂停')}</span>
                      {sleepTimerShortBadge && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="tabular-nums">{sleepTimerShortBadge}</span>
                        </>
                      )}
                    </div>
                  )}
                </div>

                {/* Primary playback transport controls — Play/Pause optically dead-center */}
                <div
                  role="group"
                  aria-label={t('播放控制')}
                  className="grid grid-cols-[1fr_auto_1fr] items-center py-0.5"
                >
                  <div aria-hidden="true" />

                  <div className="flex items-center justify-center gap-4">
                    <button
                      type="button"
                      onClick={() => void onPrev()}
                      disabled={!isActive || isBusy}
                      title={t('上一句')}
                      aria-label={t('上一句')}
                      className="reader-listen-transport-btn"
                    >
                      <SkipBack className="size-5" strokeWidth={1.75} aria-hidden="true" />
                    </button>

                    <button
                      type="button"
                      onClick={() => void handleStartClick()}
                      disabled={isBusy}
                      aria-busy={isBusy || undefined}
                      data-playing={isPlaying ? 'true' : undefined}
                      title={primaryTitle}
                      aria-label={primaryAriaLabel}
                      className="reader-listen-play-btn"
                    >
                      {isBusy ? (
                        <Loader2
                          aria-hidden="true"
                          className="size-6 animate-spin motion-reduce:animate-none"
                        />
                      ) : isPlaying ? (
                        <Pause aria-hidden="true" className="size-6 fill-current" />
                      ) : (
                        <Play aria-hidden="true" className="ml-0.5 size-6 fill-current" />
                      )}
                    </button>

                    <button
                      type="button"
                      onClick={() => void onNext()}
                      disabled={!isActive || isBusy}
                      title={t('下一句')}
                      aria-label={t('下一句')}
                      className="reader-listen-transport-btn"
                    >
                      <SkipForward className="size-5" strokeWidth={1.75} aria-hidden="true" />
                    </button>
                  </div>

                  <div className="flex items-center justify-end">
                    <button
                      type="button"
                      onClick={handleStopClick}
                      disabled={!isActive && !isBusy}
                      title={t('停止')}
                      aria-label={t('停止朗读')}
                      className="reader-listen-stop-btn"
                    >
                      <Square className="size-4" strokeWidth={1.85} aria-hidden="true" />
                    </button>
                  </div>
                </div>

                {/* Bottom 5-item utility bar + floating anchored tray (zero layout shift) */}
                <div className="relative">
                  {visibleTray && mobileTab === 'cover' && (
                    <TTSQuickTray
                      kind={visibleTray}
                      rate={settings.rate}
                      formattedRate={formattedRate}
                      sleepTimer={sleepTimer}
                      sleepTimerActive={sleepTimerActive}
                      sleepTimerCountdown={sleepTimerShortBadge}
                      onRateChange={(rate) => onUpdateSettings({ rate })}
                      onSleepTimerMinutes={onSleepTimerMinutes}
                      onSleepTimerEndOfChapter={onSleepTimerEndOfChapter}
                      onClearSleepTimer={onClearSleepTimer}
                      onClose={() => setActiveTray(null)}
                    />
                  )}

                  <div
                    role="toolbar"
                    aria-label={t('朗读控制')}
                    className="reader-listen-utility-bar grid grid-cols-5 gap-1 pt-1.5"
                  >
                    <button
                      type="button"
                      aria-expanded={visibleTray === 'speed'}
                      data-active={visibleTray === 'speed' || settings.rate !== 0 ? 'true' : undefined}
                      onClick={() => toggleTray('speed')}
                      className="reader-listen-utility-btn"
                    >
                      {settings.rate !== 0 ? (
                        <span className="font-mono text-xs font-semibold tabular-nums leading-4">
                          {formattedRate}
                        </span>
                      ) : (
                        <Gauge className="size-4" strokeWidth={1.75} aria-hidden="true" />
                      )}
                      <span>{t('倍速')}</span>
                    </button>

                    <button
                      type="button"
                      aria-expanded={visibleTray === 'timer'}
                      data-active={visibleTray === 'timer' || sleepTimerActive ? 'true' : undefined}
                      onClick={() => toggleTray('timer')}
                      className="reader-listen-utility-btn"
                    >
                      <Moon className="size-4" strokeWidth={1.75} aria-hidden="true" />
                      <span className="max-w-full truncate tabular-nums">
                        {sleepTimerShortBadge ?? t('定时')}
                      </span>
                    </button>

                    <button
                      type="button"
                      aria-haspopup="dialog"
                      aria-expanded={isVoiceSheetOpen}
                      data-active={isVoiceSheetOpen ? 'true' : undefined}
                      onClick={() => {
                        setActiveTray(null);
                        setVoiceSheetOpen(true);
                      }}
                      className="reader-listen-utility-btn"
                    >
                      <AudioLines className="size-4" strokeWidth={1.75} aria-hidden="true" />
                      <span>{t('语音')}</span>
                    </button>

                    <button
                      type="button"
                      aria-haspopup="dialog"
                      disabled={!onOpenTOC}
                      onClick={() => {
                        setActiveTray(null);
                        onOpenTOC?.();
                      }}
                      className="reader-listen-utility-btn"
                    >
                      <List className="size-4" strokeWidth={1.75} aria-hidden="true" />
                      <span>{t('目录')}</span>
                    </button>

                    <button
                      type="button"
                      disabled={!canCreateBookmark || isSavingBookmark || !onCreateBookmark}
                      data-active={isCurrentBookmarked ? 'true' : undefined}
                      aria-label={isCurrentBookmarked ? t('已添加当前书签') : t('添加书签')}
                      onClick={() => void onCreateBookmark?.()}
                      className="reader-listen-utility-btn"
                    >
                      <Bookmark
                        className={cn('size-4', isCurrentBookmarked && 'fill-current')}
                        strokeWidth={1.75}
                        aria-hidden="true"
                      />
                      <span>{t('书签')}</span>
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </section>

          {/* Right Column (desktop) / Full-Screen Transcript Tab (mobile) */}
          <section
            aria-label={t('字幕视图')}
            className={cn(
              'reader-listen-transcript-pane flex min-h-0 flex-1 flex-col lg:flex',
              mobileTab === 'cover' && 'hidden lg:flex',
            )}
          >
            <TTSListeningTranscript
              paragraphs={paragraphs}
              activeIndex={activeSentenceIndex}
              activeWordRange={activeWordRange}
              isPlaying={isPlaying}
              isActive={isActive}
              loading={transcriptLoading}
              fontStack={fontStack}
              fontSize={fontSize}
              lineHeight={lineHeight}
              canPrevChapter={canPrevChapter}
              canNextChapter={canNextChapter}
              onSelectSentence={handleSelectSentence}
              onPrevChapter={onPrevChapter ? () => void onPrevChapter() : undefined}
              onNextChapter={onNextChapter ? () => void onNextChapter() : undefined}
            />

            {/* Compact docked bottom transport bar on mobile transcript tab */}
            {mobileTab === 'transcript' && (
              <div className="reader-listen-mobile-dock relative shrink-0 lg:hidden">
                <div
                  aria-hidden="true"
                  className="reader-listen-dock-progress"
                  style={{ '--listen-scrub-progress': `${chapterProgressPct}%` } as CSSProperties}
                />

                {visibleTray && (
                  <TTSQuickTray
                    kind={visibleTray}
                    rate={settings.rate}
                    formattedRate={formattedRate}
                    sleepTimer={sleepTimer}
                    sleepTimerActive={sleepTimerActive}
                    sleepTimerCountdown={sleepTimerShortBadge}
                    onRateChange={(rate) => onUpdateSettings({ rate })}
                    onSleepTimerMinutes={onSleepTimerMinutes}
                    onSleepTimerEndOfChapter={onSleepTimerEndOfChapter}
                    onClearSleepTimer={onClearSleepTimer}
                    onClose={() => setActiveTray(null)}
                  />
                )}

                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => toggleTray('speed')}
                      aria-label={t('调整朗读倍速')}
                      data-active={visibleTray === 'speed' || settings.rate !== 0 ? 'true' : undefined}
                      className="reader-listen-dock-chip tabular-nums"
                    >
                      {formattedRate}
                    </button>
                    <button
                      type="button"
                      onClick={() => toggleTray('timer')}
                      aria-label={t('设置睡眠定时')}
                      data-active={visibleTray === 'timer' || sleepTimerActive ? 'true' : undefined}
                      className="reader-listen-dock-chip"
                    >
                      <Moon className="size-3.5" aria-hidden="true" />
                      {sleepTimerShortBadge && (
                        <span className="tabular-nums">{sleepTimerShortBadge}</span>
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setActiveTray(null);
                        setVoiceSheetOpen(true);
                      }}
                      aria-label={t('语音设置')}
                      className="reader-listen-dock-chip"
                    >
                      <AudioLines className="size-3.5" aria-hidden="true" />
                    </button>
                  </div>

                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => void onPrev()}
                      disabled={!isActive || isBusy}
                      aria-label={t('上一句')}
                      className="reader-listen-dock-btn"
                    >
                      <SkipBack className="size-4" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleStartClick()}
                      disabled={isBusy}
                      aria-busy={isBusy || undefined}
                      data-playing={isPlaying ? 'true' : undefined}
                      aria-label={primaryAriaLabel}
                      className="reader-listen-dock-play"
                    >
                      {isBusy ? (
                        <Loader2
                          aria-hidden="true"
                          className="size-4 animate-spin motion-reduce:animate-none"
                        />
                      ) : isPlaying ? (
                        <Pause aria-hidden="true" className="size-4 fill-current" />
                      ) : (
                        <Play aria-hidden="true" className="ml-0.5 size-4 fill-current" />
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() => void onNext()}
                      disabled={!isActive || isBusy}
                      aria-label={t('下一句')}
                      className="reader-listen-dock-btn"
                    >
                      <SkipForward className="size-4" aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      onClick={handleStopClick}
                      disabled={!isActive && !isBusy}
                      aria-label={t('停止朗读')}
                      className="reader-listen-dock-btn"
                    >
                      <Square className="size-3.5" aria-hidden="true" />
                    </button>
                  </div>
                </div>
              </div>
            )}
          </section>
        </div>
      </div>

      <TTSVoiceSettingsSheet
        open={isVoiceSheetOpen}
        onClose={() => setVoiceSheetOpen(false)}
        voiceDropdownOpen={isVoiceDropdownOpen}
        onVoiceDropdownOpenChange={setVoiceDropdownOpen}
        settings={settings}
        voices={voices}
        voicesLoading={voicesLoading}
        voicesError={voicesError}
        onReloadVoices={onReloadVoices}
        onUpdateSettings={onUpdateSettings}
        onPreviewStart={onPreviewStart}
        uiScheme={uiScheme}
        overlayContainer={overlayContainer}
      />
    </>
  );
}
