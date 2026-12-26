import { t } from '@/locales';
export const DEFAULT_TIMEOUT = 30000;

function createTimeoutReason(timeout: number): Error {
  if (typeof DOMException !== 'undefined') {
    return new DOMException(t('请求在 {0}ms 后超时', timeout), 'TimeoutError');
  }

  const error = new Error(t('请求在 {0}ms 后超时', timeout));
  error.name = 'TimeoutError';
  return error;
}

export function createAbortController(timeout: number = DEFAULT_TIMEOUT): {
  controller: AbortController;
  timeoutId: NodeJS.Timeout;
} {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => {
    if (!controller.signal.aborted) {
      controller.abort(createTimeoutReason(timeout));
    }
  }, timeout);
  return { controller, timeoutId };
}

export function isAbortError(error: unknown): boolean {
  // Fetch and DOM exceptions can originate from a different JavaScript realm.
  return typeof error === 'object' && error !== null && 'name' in error &&
    error.name === 'AbortError';
}

export function isAbortLikeError(error: unknown): boolean {
  // Fetch and DOM exceptions can originate from a different JavaScript realm.
  return isAbortError(error) ||
    (typeof error === 'object' && error !== null && 'name' in error &&
      error.name === 'TimeoutError');
}

export function normalizeRequestError(
  error: unknown,
  timeoutMessage = t('请求超时，请稍后重试')
): Error {
  if (isAbortError(error)) {
    if (error instanceof Error) return error;
    const msg =
      typeof error === 'object' && error !== null && 'message' in error &&
      typeof error.message === 'string' && error.message
        ? error.message
        : t('请求已取消');
    return Object.assign(new Error(msg), { name: 'AbortError' });
  }
  if (isAbortLikeError(error)) return new Error(timeoutMessage);
  if (error instanceof Error) return error;
  return new Error(t('未知错误'));
}
