import { useCallback, useLayoutEffect, useRef, useState } from "react";

export function useReaderSheetJump<T>(
  open: boolean,
  navigate: (target: T, signal: AbortSignal) => Promise<void> | void,
) {
  const active = useRef<AbortController | null>(null);
  const [pending, setPending] = useState(false);
  const [failedJump, setFailedJump] = useState<{ target: T; onSuccess: () => void } | null>(null);
  const [previousOpen, setPreviousOpen] = useState(open);
  if (open !== previousOpen) {
    setPreviousOpen(open);
    setPending(false);
    setFailedJump(null);
  }

  const abort = useCallback(() => {
    active.current?.abort();
    active.current = null;
  }, []);

  useLayoutEffect(() => abort, [abort, open]);

  const reset = useCallback(() => {
    abort();
    setPending(false);
    setFailedJump(null);
  }, [abort]);

  const jump = useCallback(async function jump(target: T, onSuccess: () => void) {
    if (!open || (active.current && !active.current.signal.aborted)) return;
    const controller = new AbortController();
    active.current = controller;
    setPending(true);
    setFailedJump(null);
    try {
      const navigation = navigate(target, controller.signal);
      if (navigation) await navigation;
      if (!controller.signal.aborted) onSuccess();
    } catch {
      if (!controller.signal.aborted) {
        setFailedJump({ target, onSuccess });
      }
    } finally {
      if (active.current === controller) {
        active.current = null;
        setPending(false);
      }
    }
  }, [navigate, open]);

  const retry = failedJump ? () => { void jump(failedJump.target, failedJump.onSuccess); } : null;
  return { jump, pending, retry, reset };
}
