export const API_BASE = '';

export function getApiBaseCandidates(): string[] {
  return [API_BASE];
}

export const DEFAULT_TIMEOUT = 30000;

function createTimeoutReason(timeout: number): Error {
  if (typeof DOMException !== 'undefined') {
    return new DOMException(`请求在 ${timeout}ms 后超时`, 'TimeoutError');
  }

  const error = new Error(`请求在 ${timeout}ms 后超时`);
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

export function isAbortLikeError(error: unknown): boolean {
  // Fetch and DOM exceptions can originate from a different JavaScript realm.
  return typeof error === 'object' && error !== null && 'name' in error &&
    (error.name === 'AbortError' || error.name === 'TimeoutError');
}

export function normalizeRequestError(
  error: unknown,
  timeoutMessage = '请求超时，请稍后重试'
): Error {
  if (isAbortLikeError(error)) return new Error(timeoutMessage);
  if (error instanceof Error) return error;
  return new Error('未知错误');
}
