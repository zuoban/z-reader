import { useCallback, useEffect, useRef, useState } from 'react';
import {
  type TTSSleepTimer,
  type TTSVisibleStatus,
} from '@/lib/tts-helpers';
import { t } from '@/locales';

interface UseTTSSleepTimerOptions {
  /** Invoked when the timer fires; typically stop TTS. */
  onExpire: () => void;
  updateVisibleStatus: (status: TTSVisibleStatus) => void;
}

const TIMER_OFF: TTSSleepTimer = { mode: 'off', label: t('未设置') };
const MAX_TIMEOUT_MS = 2_147_483_647;

export function useTTSSleepTimer({
  onExpire,
  updateVisibleStatus,
}: UseTTSSleepTimerOptions) {
  const [sleepTimer, setSleepTimer] = useState(TIMER_OFF);
  const sleepTimerRef = useRef(TIMER_OFF);
  const sleepTimerTimeoutRef = useRef<number | null>(null);
  const onExpireRef = useRef(onExpire);

  useEffect(() => {
    onExpireRef.current = onExpire;
  }, [onExpire]);

  const clearSleepTimerTimeout = useCallback(() => {
    if (sleepTimerTimeoutRef.current !== null) {
      window.clearTimeout(sleepTimerTimeoutRef.current);
      sleepTimerTimeoutRef.current = null;
    }
  }, []);

  useEffect(() => clearSleepTimerTimeout, [clearSleepTimerTimeout]);

  const clearSleepTimer = useCallback(() => {
    clearSleepTimerTimeout();
    sleepTimerRef.current = TIMER_OFF;
    setSleepTimer(TIMER_OFF);
  }, [clearSleepTimerTimeout]);

  const setSleepTimerForMinutes = useCallback(
    (minutes: number) => {
      const delay = Math.ceil(minutes * 60_000);
      if (!Number.isFinite(minutes) || delay <= 0 || delay > MAX_TIMEOUT_MS) return;
      clearSleepTimerTimeout();
      const nextTimer: TTSSleepTimer = {
        mode: 'minutes',
        minutes,
        endsAt: Date.now() + delay,
        label: t('{0} 分钟后停止', minutes),
      };
      sleepTimerRef.current = nextTimer;
      setSleepTimer(nextTimer);
      sleepTimerTimeoutRef.current = window.setTimeout(() => {
        if (sleepTimerRef.current !== nextTimer || sleepTimerTimeoutRef.current === null) return;
        clearSleepTimer();
        onExpireRef.current();
      }, delay);
      updateVisibleStatus({
        headline: t('已设置睡眠定时'),
        detail: t('{0} 分钟后自动停止', minutes),
        tone: 'active',
      });
    },
    [clearSleepTimer, clearSleepTimerTimeout, updateVisibleStatus]
  );

  const setSleepTimerEndOfChapter = useCallback(() => {
    clearSleepTimerTimeout();
    const nextTimer: TTSSleepTimer = {
      mode: 'chapter',
      label: t('播完本章后停止'),
    };
    sleepTimerRef.current = nextTimer;
    setSleepTimer(nextTimer);
    updateVisibleStatus({
      headline: t('已设置睡眠定时'),
      detail: t('播完当前章节后自动停止'),
      tone: 'active',
    });
  }, [clearSleepTimerTimeout, updateVisibleStatus]);

  return {
    sleepTimer,
    sleepTimerRef,
    setSleepTimerForMinutes,
    setSleepTimerEndOfChapter,
    clearSleepTimer,
  };
}
