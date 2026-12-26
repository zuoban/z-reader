import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from '@/lib/toast';
import { api, ApiError } from '@/lib/api';
import { accessStorageKey, getAccessGeneration, subscribeAccessGeneration } from '@/lib/library-access';
import { t } from '@/locales';
import type { BatchReparseBooksResponse as Job, ReparseMode } from '@/lib/api';

export interface ReparseState {
  job: Job | null;
  issue: string | null;
  pending: 'start' | 'cancel' | 'check' | null;
  running: boolean;
  check: () => Promise<void>;
  cancel: () => Promise<void>;
  dismiss: () => void;
}

const POLL_INTERVAL = 1500;
const FAST_POLLS = 200;
const SLOW_POLL_INTERVAL = 10_000;
const DISMISSED_JOB_KEY = 'z-reader-dismissed-reparse';

function isActive(job: Job | null) {
  return job?.status === 'queued' || job?.status === 'running';
}

export function useReparseJob(isAuthenticated: boolean, refreshBooks: () => void) {
  const [job, setJob] = useState<Job | null>(null);
  const [issue, setIssue] = useState<string | null>(null);
  const [pending, setPending] = useState<ReparseState['pending']>(null);
  const request = useRef<AbortController | null>(null);
  const session = useRef<string | null>(null);

  const accept = useCallback((next: Job | null, restoring = false) => {
    setIssue(null);
    if (restoring && next && !isActive(next)) {
      try {
        const key = accessStorageKey(DISMISSED_JOB_KEY, session.current);
        if (sessionStorage.getItem(key) === next.id) return;
      } catch {
        // The last result remains available if browser storage is disabled.
      }
    }
    setJob(next);
    if (!restoring && next?.updated_ids.length && !isActive(next)) refreshBooks();
  }, [refreshBooks]);

  // Supersede an in-flight status read before starting or cancelling a job.
  const begin = useCallback(() => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    return controller.signal;
  }, []);

  const current = useCallback((signal: AbortSignal) => (
    !signal.aborted && getAccessGeneration() === session.current
  ), []);

  const loadJob = useCallback((id?: string, restoring = false) => {
    const signal = begin();
    const result = id ? api.getReparseJob(id, signal) : api.getCurrentReparseJob(signal);
    return result.then((next) => {
      if (!current(signal)) return;
      accept(next, restoring);
      if (!restoring && !next) setIssue(t('尚未找到解析任务，可稍后再次查询。'));
    }, (error: unknown) => {
      if (!current(signal)) return;
      if (error instanceof ApiError && error.status === 401) return;
      if (id && error instanceof ApiError && error.status === 404) {
        setJob(null);
        setIssue(t('找不到这次解析记录，请查看最新任务。'));
        refreshBooks();
      } else {
        setIssue(t('无法获取解析进度，请稍后重新查询。'));
      }
    }).finally(() => {
      if (current(signal)) setPending(null);
    });
  }, [accept, begin, current, refreshBooks]);

  function check(id?: string) {
    setPending('check');
    return loadJob(id);
  }

  if (!isAuthenticated && (job || issue || pending)) {
    setJob(null);
    setIssue(null);
    setPending(null);
  }

  useEffect(() => {
    if (!isAuthenticated) return;
    const reset = () => {
      request.current?.abort();
      session.current = getAccessGeneration();
      setJob(null);
      setIssue(null);
      setPending(null);
    };
    session.current = getAccessGeneration();
    const unsubscribe = subscribeAccessGeneration(reset);
    void loadJob(undefined, true);
    return () => {
      unsubscribe();
      request.current?.abort();
    };
  }, [loadJob, isAuthenticated]);

  const activeId = isActive(job) ? job?.id : undefined;
  useEffect(() => {
    if (!isAuthenticated || !activeId || issue || pending) return;
    const id = activeId;
    const signal = begin();
    let polls = 0;
    let timer: number | undefined;
    let reading = false;
    function schedule() {
      if (document.visibilityState === 'hidden') return;
      timer = window.setTimeout(poll, polls < FAST_POLLS ? POLL_INTERVAL : SLOW_POLL_INTERVAL);
    }
    async function poll() {
      if (reading || !current(signal) || document.visibilityState === 'hidden') return;
      reading = true;
      try {
        const next = await api.getReparseJob(id, signal);
        if (!current(signal)) return;
        accept(next);
        if (!isActive(next)) return;
        polls++;
        schedule();
      } catch (error) {
        if (!current(signal)) return;
        if (error instanceof ApiError && error.status === 401) return;
        setIssue(t('进度查询中断，任务仍可能在运行。'));
      } finally {
        reading = false;
      }
    }
    function visibilityChanged() {
      window.clearTimeout(timer);
      if (document.visibilityState !== 'hidden') void poll();
    }
    schedule();
    document.addEventListener('visibilitychange', visibilityChanged);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', visibilityChanged);
    };
  }, [accept, activeId, begin, current, isAuthenticated, issue, pending]);

  async function start(ids: string[], mode: ReparseMode = 'missing') {
    const uniqueIds = Array.from(new Set(ids.filter(Boolean)));
    if (!uniqueIds.length || !isAuthenticated || pending || activeId ||
      session.current !== getAccessGeneration()) return false;
    const signal = begin();
    setPending('start');
    try {
      const next = await api.batchReparseBooks(uniqueIds, mode);
      if (!current(signal)) return false;
      accept(next);
      setPending(null);
      if (isActive(next)) toast.success(t('已提交解析任务，可在书架顶部查看进度'));
      return true;
    } catch (error) {
      if (!current(signal)) return false;
      if (error instanceof ApiError && error.status >= 400 && error.status < 500 &&
        error.status !== 408 && error.status !== 409) {
        setPending(null);
        if (error.status !== 401) toast.error(error.message);
      } else {
        toast.error(error instanceof ApiError && error.status === 409
          ? t('已有解析任务在运行，本次未提交。正在查询最新进度。')
          : t('无法确认任务是否提交，请先查看最新进度，避免重复提交。'));
        void check();
      }
      return false;
    }
  }

  async function cancel() {
    if (!activeId || pending || !isAuthenticated || session.current !== getAccessGeneration()) return;
    const signal = begin();
    setPending('cancel');
    try {
      const next = await api.cancelReparseJob(activeId);
      if (current(signal)) accept(next);
    } catch (error) {
      if (!current(signal) || (error instanceof ApiError && error.status === 401)) return;
      setIssue(t('无法确认是否已取消，请重新查询进度。'));
    } finally {
      if (current(signal)) setPending(null);
    }
  }

  const reparse: ReparseState = {
    job, issue, pending, cancel,
    running: Boolean(activeId),
    check: () => check(activeId),
    dismiss: () => {
      if (job) {
        try {
          sessionStorage.setItem(accessStorageKey(DISMISSED_JOB_KEY, session.current), job.id);
        } catch {
          // Dismiss for this visit even if storage is disabled.
        }
      }
      accept(null);
    },
  };
  return { reparse, handleReparseMany: start };
}
