import { t } from '@/locales';
import type { ReactNode } from 'react';
import { Loader2, Pause, Play, SkipBack, SkipForward, Square } from 'lucide-react';
import { cn } from '@/lib/utils';
import { RATE_OPTIONS } from './types';

interface TTSControlButtonProps {
  onClick: () => void;
  disabled?: boolean;
  title: string;
  children: ReactNode;
}

function TTSControlButton({
  onClick,
  disabled,
  title,
  children,
}: TTSControlButtonProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      className="reader-panel-icon reader-tts-step"
    >
      {children}
      <span>{title}</span>
    </button>
  );
}

export interface TTSPlaybackButtonsProps {
  isActive: boolean;
  isPlaying: boolean;
  isPaused: boolean;
  isBusy: boolean;
  onPrev: () => void | Promise<void>;
  onStartClick: () => void | Promise<void>;
  onNext: () => void | Promise<void>;
  onStopClick: () => void;
}

export function TTSPlaybackButtons({
  isActive,
  isPlaying,
  isPaused,
  isBusy,
  onPrev,
  onStartClick,
  onNext,
  onStopClick,
}: TTSPlaybackButtonsProps) {
  const primaryLabel = isPlaying ? t('暂停') : isPaused ? t('继续') : t('开始');
  const primaryText = t('{0}朗读', primaryLabel);
  const iconSizeClass = 'h-4 w-4';

  return (
    <div
      role="group"
      aria-label={t('播放控制')}
      className="grid grid-cols-[3rem_minmax(0,1fr)_3rem_3rem] items-center gap-1.5"
    >
      <TTSControlButton
        onClick={() => void onPrev()}
        disabled={!isActive || isBusy}
        title={t('上一句')}
      >
        <SkipBack className="size-4" strokeWidth={1.6} aria-hidden="true" />
      </TTSControlButton>

      <button
        type="button"
        onClick={() => void onStartClick()}
        disabled={isBusy}
        aria-busy={isBusy || undefined}
        data-playing={isPlaying ? 'true' : undefined}
        title={primaryLabel}
        className="reader-tts-primary"
      >
        {isBusy ? (
          <Loader2
            aria-hidden="true"
            className={cn(iconSizeClass, 'animate-spin motion-reduce:animate-none')}
          />
        ) : isPlaying ? (
          <Pause aria-hidden="true" className={cn('fill-current', iconSizeClass)} />
        ) : (
          <Play aria-hidden="true" className={cn('fill-current', iconSizeClass)} />
        )}
        <span>{primaryText}</span>
      </button>

      <TTSControlButton
        onClick={() => void onNext()}
        disabled={!isActive || isBusy}
        title={t('下一句')}
      >
        <SkipForward className="size-4" strokeWidth={1.6} aria-hidden="true" />
      </TTSControlButton>

      <TTSControlButton
        onClick={onStopClick}
        disabled={!isActive && !isBusy}
        title={t('停止')}
      >
        <Square className="size-4" strokeWidth={1.6} aria-hidden="true" />
      </TTSControlButton>
    </div>
  );
}

export interface TTSRateButtonsProps {
  value: number;
  onChange: (value: number) => void;
}

export function TTSRateButtons({ value, onChange }: TTSRateButtonsProps) {
  return (
    <div role="group" aria-label={t('朗读倍速')} className="grid grid-cols-5 gap-1.5">
      {RATE_OPTIONS.map((option) => {
        const active = value === option.value;

        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(option.value)}
            className={cn(
              'reader-settings-option min-h-11 border px-0.5 text-xs tabular-nums lg:min-h-9',
              active && 'font-medium'
            )}
            style={active ? undefined : { borderColor: 'var(--reader-panel-rule)' }}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}
