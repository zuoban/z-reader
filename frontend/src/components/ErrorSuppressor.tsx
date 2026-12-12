import { useEffect } from 'react';
import { reportClientError } from '@/lib/error-reporting';

const IGNORED_ERROR_PATTERNS = [
  "Cannot read properties of null (reading 'documentElement')",
  'this.document is null',
  'ResizeObserver loop completed with undelivered notifications',
  'ResizeObserver loop limit exceeded',
];

function isIgnoredClientError(message: unknown, error?: unknown): boolean {
  const candidates = [
    typeof message === 'string' ? message : '',
    error instanceof Error ? error.message : typeof error === 'string' ? error : '',
  ];
  return candidates.some((text) =>
    IGNORED_ERROR_PATTERNS.some((pattern) => text.includes(pattern))
  );
}

export function ErrorSuppressor() {
  useEffect(() => {
    const originalError = window.onerror;

    const handleError: OnErrorEventHandler = (message, source, lineno, colno, error) => {
      // 忽略阅读器切换过程中的良性 DOM 卸载错误及浏览器 ResizeObserver 循环提示
      if (isIgnoredClientError(message, error)) {
        return true;
      }
      void reportClientError(error ?? message, 'window.onerror');
      return originalError?.call(window, message, source, lineno, colno, error) ?? false;
    };
    window.onerror = handleError;

    const handleRejection = (event: PromiseRejectionEvent) => {
      if (isIgnoredClientError(event.reason?.message, event.reason)) {
        event.preventDefault();
        return;
      }
      void reportClientError(event.reason, 'unhandledrejection');
    };

    window.addEventListener('unhandledrejection', handleRejection);

    return () => {
      if (window.onerror === handleError) window.onerror = originalError;
      window.removeEventListener('unhandledrejection', handleRejection);
    };
  }, []);

  return null;
}
