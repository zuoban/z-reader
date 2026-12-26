import {
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import { speechProviderName } from '@/lib/speech-privacy';
import { t } from '@/locales';
import type { SpeechProvider } from '@/lib/auth-api';
import { ReaderSheet } from '@/components/reader/ReaderSheet';
import { TTSPlaybackButtons, TTSRateButtons } from '@/components/tts/TTSPlaybackControls';
import {
  TTSHighlightModeGroup,
  TTSSection,
  TTSSleepTimerGroup,
} from '@/components/tts/TTSSettingsGroups';
import { TTSResumePrompt, TTSStatusBanner } from '@/components/tts/TTSStatusBanner';
import type { TTSSleepTimer, TTSStatusInfo } from '@/components/tts/types';
import { VoiceSelector } from '@/components/VoiceSelector';
import type { ThemeColors } from '@/hooks/useReaderTheme';
import type { TTSSettings, TTSState, Voice } from '@/lib/tts';

export interface TTSControlsProps {
  provider?: SpeechProvider;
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
  onUpdateSettings: (settings: Partial<TTSSettings>) => void;
  onPreviewStart?: () => void;
  uiScheme: ThemeColors;
  onExpandedChange?: (expanded: boolean) => void;
  resumePromptVisible?: boolean;
  resumePromptMessage?: string;
  onResume?: () => void | Promise<void>;
  overlayContainer?: HTMLElement | null;
  ttsStatus?: TTSStatusInfo;
  sleepTimer?: TTSSleepTimer;
  onSleepTimerMinutes?: (minutes: number) => void;
  onClearSleepTimer?: () => void;
  expanded?: boolean;
}

export function TTSControls({
  provider,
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
  onUpdateSettings,
  onPreviewStart,
  uiScheme,
  onExpandedChange,
  resumePromptVisible = false,
  resumePromptMessage = t('朗读被系统中断，轻触即可继续。'),
  onResume,
  overlayContainer,
  ttsStatus,
  sleepTimer,
  onSleepTimerMinutes,
  onClearSleepTimer,
  expanded = false,
}: TTSControlsProps) {
  const [voiceDropdownOpen, setVoiceDropdownOpen] = useState(false);
  const [isPending, setIsPending] = useState(false);
  const [isResuming, setIsResuming] = useState(false);

  const operationRef = useRef(0);
  const pendingRef = useRef(false);
  const resumingRef = useRef(false);
  const mountedRef = useRef(true);
  const onExpandedChangeRef = useRef(onExpandedChange);

  const isBusy = isPending || preparing;
  const isPlaying = state === 'playing';
  const isActive = state !== 'stopped';
  const isVoiceDropdownOpen = expanded && voiceDropdownOpen;
  const sleepTimerActive = Boolean(sleepTimer?.mode && sleepTimer.mode !== 'off');

  useEffect(() => {
    onExpandedChangeRef.current = onExpandedChange;
  }, [onExpandedChange]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      operationRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (!expanded) return;
    onExpandedChangeRef.current?.(true);
    return () => {
      onExpandedChangeRef.current?.(false);
    };
  }, [expanded]);

  const closePanel = useCallback(() => {
    if (expanded) {
      onExpandedChangeRef.current?.(false);
    }
  }, [expanded]);

  const handleStartClick = async () => {
    if (pendingRef.current || preparing) return;
    const operation = ++operationRef.current;
    pendingRef.current = true;
    setIsPending(true);
    try {
      const playing = await onStart();
      if (operation === operationRef.current && playing) {
        closePanel();
      }
    } finally {
      if (operation === operationRef.current) {
        pendingRef.current = false;
        setIsPending(false);
      }
    }
  };

  const handleStopClick = () => {
    operationRef.current += 1;
    pendingRef.current = false;
    setIsPending(false);
    onStop();
  };

  const handleResumeClick = async () => {
    if (resumingRef.current || !onResume) return;
    resumingRef.current = true;
    setIsResuming(true);
    try {
      await onResume();
    } finally {
      resumingRef.current = false;
      if (mountedRef.current) {
        setIsResuming(false);
      }
    }
  };

  const playbackStatus = isBusy && (!ttsStatus || ttsStatus.tone === 'idle')
    ? { headline: t('正在准备朗读'), tone: 'active' as const }
    : ttsStatus ?? {
        headline: isPlaying ? t('正在朗读') : state === 'paused' ? t('朗读已暂停') : t('准备朗读'),
      };
  const formattedRate = `${Number((1 + settings.rate / 100).toFixed(2))}×`;

  return (
    <ReaderSheet
      open={expanded}
      onClose={closePanel}
      closeOnEscape={!isVoiceDropdownOpen}
      title={t('朗读控制')}
      headerClassName="[@media(max-height:30rem)]:py-1"
      size="md"
      srDescription={t('播放、调整倍速与设置睡眠定时')}
      closeLabel={t('关闭朗读控制')}
      uiScheme={uiScheme}
      overlayContainer={overlayContainer}
      contentDataAttributes={{ 'data-reader-tts-popup': 'true' }}
    >
      <div className="reader-pad-x shrink-0 space-y-2 border-b border-[var(--reader-panel-rule)] pb-3">
        {!isActive && (
          <p className="text-xs leading-5">
            {t('开始朗读后，服务器会将所读正文和预读片段发送至{0}合成语音。', speechProviderName(provider))}
            {' '}{t('音频会缓存在服务器和此浏览器，可在书架的「备份与隐私」中清理。')}
          </p>
        )}
        <TTSPlaybackButtons
          isActive={isActive}
          isPlaying={isPlaying}
          isPaused={state === 'paused'}
          isBusy={isBusy}
          onPrev={onPrev}
          onStartClick={handleStartClick}
          onNext={onNext}
          onStopClick={handleStopClick}
        />
        {resumePromptVisible && (!isBusy || isResuming) ? (
          <TTSResumePrompt
            title={ttsStatus?.tone === 'warning' || ttsStatus?.tone === 'error'
              ? ttsStatus.headline
              : undefined}
            message={resumePromptMessage}
            isResuming={isResuming}
            onResume={handleResumeClick}
            uiScheme={uiScheme}
          />
        ) : (
          <TTSStatusBanner ttsStatus={playbackStatus} isActive={isActive} />
        )}
      </div>

      <div className="reader-panel-body reader-pad-x custom-scrollbar space-y-4 py-4">
        <TTSSection
          title={t('朗读倍速')}
          badge={
            settings.rate !== 0 ? (
              <button
                type="button"
                data-tts-rate-badge="true"
                onClick={() => onUpdateSettings({ rate: 0 })}
                title={t('点击恢复 1× 常速')}
                aria-label={t('当前语速 {0}，点击恢复 1×', formattedRate)}
                className="reader-panel-secondary min-h-11 px-3 text-xs tabular-nums lg:min-h-9"
              >
                {formattedRate}
              </button>
            ) : (
              <span
                data-tts-rate-badge="true"
                className="text-xs tabular-nums text-[var(--reader-panel-muted)]"
              >
                {formattedRate}
              </span>
            )
          }
        >
          <TTSRateButtons
            value={settings.rate}
            onChange={(rate) => onUpdateSettings({ rate })}
          />
        </TTSSection>

        <TTSSection title={t('高亮方式')} description={t('选择朗读时跟随词语或整句。')}>
          <TTSHighlightModeGroup
            value={settings.highlightMode}
            onChange={(highlightMode) => onUpdateSettings({ highlightMode })}
          />
        </TTSSection>

        <TTSSection
          title={t('睡眠定时')}
          description={sleepTimerActive ? sleepTimer?.label : t('到点自动停止，适合睡前阅读。')}
          badge={
            sleepTimerActive ? (
              <span
                data-tts-timer-badge="true"
                className="text-xs text-[var(--reader-panel-muted)]"
              >
                {t('已开启')}
              </span>
            ) : undefined
          }
        >
          <TTSSleepTimerGroup
            sleepTimer={sleepTimer}
            sleepTimerActive={sleepTimerActive}
            onSleepTimerMinutes={onSleepTimerMinutes}
            onClearSleepTimer={onClearSleepTimer}
          />
        </TTSSection>

        <TTSSection title={t('语音偏好')} description={t('选择发音人、情绪风格与输出声音。')}>
          <VoiceSelector
            settings={settings}
            voices={voices}
            voicesLoading={voicesLoading}
            voicesError={voicesError}
            onReloadVoices={onReloadVoices}
            onUpdateSettings={onUpdateSettings}
            onPreviewStart={onPreviewStart}
            onDropdownOpenChange={setVoiceDropdownOpen}
            uiScheme={uiScheme}
            overlayContainer={overlayContainer}
          />
        </TTSSection>
      </div>
    </ReaderSheet>
  );
}
