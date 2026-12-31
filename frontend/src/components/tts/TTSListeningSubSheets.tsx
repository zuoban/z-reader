import { X } from 'lucide-react';
import { ReaderSheet } from '@/components/reader/ReaderSheet';
import { TTSRateButtons } from '@/components/tts/TTSPlaybackControls';
import {
  TTSHighlightModeGroup,
  TTSSection,
  TTSSleepTimerGroup,
} from '@/components/tts/TTSSettingsGroups';
import type { TTSSleepTimer } from '@/components/tts/types';
import { VoiceSelector } from '@/components/VoiceSelector';
import type { ThemeColors } from '@/hooks/useReaderTheme';
import type { TTSSettings, Voice } from '@/lib/tts';
import { t } from '@/locales';

export type ListeningTrayKind = 'speed' | 'timer' | null;

export interface TTSQuickTrayProps {
  kind: ListeningTrayKind;
  rate: number;
  formattedRate: string;
  sleepTimer?: TTSSleepTimer;
  sleepTimerActive: boolean;
  sleepTimerCountdown?: string | null;
  onRateChange: (rate: number) => void;
  onSleepTimerMinutes: (minutes: number) => void;
  onSleepTimerEndOfChapter: () => void;
  onClearSleepTimer: () => void;
  onClose: () => void;
}

export function TTSQuickTray({
  kind,
  rate,
  formattedRate,
  sleepTimer,
  sleepTimerActive,
  sleepTimerCountdown,
  onRateChange,
  onSleepTimerMinutes,
  onSleepTimerEndOfChapter,
  onClearSleepTimer,
  onClose,
}: TTSQuickTrayProps) {
  if (!kind) return null;

  return (
    <>
      <div
        aria-hidden="true"
        onClick={onClose}
        className="fixed inset-0 z-10"
      />
      <div
        role="region"
        aria-label={kind === 'speed' ? t('调整朗读倍速') : t('设置睡眠定时')}
        data-reader-listen-tray={kind}
        className="reader-listen-tray reader-listen-tray-floating paper-reveal-soft"
      >
      <div className="mb-3 flex items-center justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-sm font-medium" style={{ color: 'var(--reader-panel-fg)' }}>
            {kind === 'speed' ? t('朗读倍速') : t('睡眠定时')}
          </h3>
          {kind === 'timer' && (
            <p className="mt-0.5 text-xs" style={{ color: 'var(--reader-panel-muted)' }}>
              {sleepTimerActive
                ? sleepTimerCountdown || sleepTimer?.label
                : t('到点自动停止，适合睡前阅读。')}
            </p>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          {kind === 'speed' && rate !== 0 ? (
            <button
              type="button"
              data-tts-rate-badge="true"
              onClick={() => onRateChange(0)}
              title={t('点击恢复 1× 常速')}
              aria-label={t('当前语速 {0}，点击恢复 1×', formattedRate)}
              className="reader-panel-secondary h-8 px-2.5 text-xs tabular-nums"
            >
              {formattedRate}
            </button>
          ) : kind === 'speed' ? (
            <span
              data-tts-rate-badge="true"
              className="px-1.5 text-xs tabular-nums"
              style={{ color: 'var(--reader-panel-muted)' }}
            >
              {formattedRate}
            </span>
          ) : sleepTimerActive ? (
            <span
              data-tts-timer-badge="true"
              className="px-1.5 text-xs"
              style={{ color: 'var(--reader-panel-accent)' }}
            >
              {t('已开启')}
            </span>
          ) : null}
          <button
            type="button"
            onClick={onClose}
            aria-label={t('关闭')}
            className="reader-panel-icon h-8 w-8"
          >
            <X className="size-4" aria-hidden="true" />
          </button>
        </div>
      </div>

      {kind === 'speed' ? (
        <TTSRateButtons value={rate} onChange={onRateChange} />
      ) : (
        <TTSSleepTimerGroup
          sleepTimer={sleepTimer}
          sleepTimerActive={sleepTimerActive}
          onSleepTimerMinutes={onSleepTimerMinutes}
          onSleepTimerEndOfChapter={onSleepTimerEndOfChapter}
          onClearSleepTimer={onClearSleepTimer}
        />
      )}
      </div>
    </>
  );
}

export interface TTSVoiceSettingsSheetProps {
  open: boolean;
  onClose: () => void;
  voiceDropdownOpen: boolean;
  onVoiceDropdownOpenChange: (open: boolean) => void;
  settings: TTSSettings;
  voices: Voice[];
  voicesLoading?: boolean;
  voicesError?: string | null;
  onReloadVoices?: () => void | Promise<void>;
  onUpdateSettings: (settings: Partial<TTSSettings>) => void;
  onPreviewStart?: () => void;
  uiScheme: ThemeColors;
  overlayContainer?: HTMLElement | null;
}

export function TTSVoiceSettingsSheet({
  open,
  onClose,
  voiceDropdownOpen,
  onVoiceDropdownOpenChange,
  settings,
  voices,
  voicesLoading = false,
  voicesError = null,
  onReloadVoices,
  onUpdateSettings,
  onPreviewStart,
  uiScheme,
  overlayContainer,
}: TTSVoiceSettingsSheetProps) {
  return (
    <ReaderSheet
      open={open}
      onClose={onClose}
      closeOnEscape={!voiceDropdownOpen}
      title={t('语音设置')}
      size="md"
      srDescription={t('调整发音人、风格与高亮方式')}
      closeLabel={t('关闭语音设置')}
      uiScheme={uiScheme}
      overlayContainer={overlayContainer}
      contentDataAttributes={{ 'data-reader-tts-popup': 'true' }}
    >
      <div className="reader-panel-body reader-pad-x custom-scrollbar space-y-5 py-4">
        <TTSSection title={t('语音偏好')} description={t('选择发音人、情绪风格与输出声音。')}>
          <VoiceSelector
            settings={settings}
            voices={voices}
            voicesLoading={voicesLoading}
            voicesError={voicesError}
            onReloadVoices={onReloadVoices}
            onUpdateSettings={onUpdateSettings}
            onPreviewStart={onPreviewStart}
            onDropdownOpenChange={onVoiceDropdownOpenChange}
            uiScheme={uiScheme}
            overlayContainer={overlayContainer}
          />
        </TTSSection>

        <TTSSection title={t('高亮方式')} description={t('选择朗读时跟随词语或整句。')}>
          <TTSHighlightModeGroup
            value={settings.highlightMode}
            onChange={(highlightMode) => onUpdateSettings({ highlightMode })}
          />
        </TTSSection>
      </div>
    </ReaderSheet>
  );
}
