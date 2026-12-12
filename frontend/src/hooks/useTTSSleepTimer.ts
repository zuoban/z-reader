import { useCallback, useEffect, useRef, useState } from 'react';
import {
  type TTSSleepTimer,
  type TTSVisibleStatus,
} from '@/lib/tts-helpers';

interface UseTTSSleepTimerOptions {
  /** Invoked when the timer fires; typically stop TTS. */
  onExpire: () => void;
  updateVisibleStatus: (status: TTSVisibleStatus) => void;
}

const TIMER_OFF: TTSSleepTimer = { mode: 'off', label: '未设置' };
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
        label: `${minutes} 分钟后停止`,
      };
      sleepTimerRef.current = nextTimer;
      setSleepTimer(nextTimer);
      sleepTimerTimeoutRef.current = window.setTimeout(() => {
        if (sleepTimerRef.current !== nextTimer || sleepTimerTimeoutRef.current === null) return;
        clearSleepTimer();
        onExpireRef.current();
      }, delay);
      updateVisibleStatus({
        headline: '已设置睡眠定时',
        detail: `${minutes} 分钟后自动停止`,
        tone: 'active',
      });
    },
    [clearSleepTimer, clearSleepTimerTimeout, updateVisibleStatus]
  );

  return {
    sleepTimer,
    sleepTimerRef,
    setSleepTimerForMinutes,
    clearSleepTimer,
  };
}
