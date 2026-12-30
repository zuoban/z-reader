import {
  createAbortController,
  DEFAULT_TIMEOUT,
  normalizeRequestError,
} from '@/lib/config';
import {
  clearRecentSearches,
  getAccessGeneration,
  newClientId,
  setAccessGeneration,
} from '@/lib/library-access';
import { transitionOfflineProgress } from '@/lib/offline-progress-storage';
import { clearOfflineBooks } from '@/lib/offline-books-index';
import { setClientMetricsEnabled } from '@/lib/client-metrics';
import { t, translateError } from '@/locales';

export type SpeechProvider = 'microsoft' | 'azure' | 'custom' | 'disabled';

export interface AccessStatus {
  tts_provider?: SpeechProvider;
  backup?: {
    enabled: boolean;
    last_success_unix: number;
    last_failure?: 'permission' | 'no_space' | 'failed';
  };
  valid: boolean;
  password_required: boolean;
}

export class ApiError extends Error {
  status: number;
  details?: unknown;
  retryAfterMs?: number;

  constructor(message: string, status: number, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.details = details;
  }
}

export const AUTH_EXPIRED_EVENT = 'z-reader-auth-expired';

const accessRotateListeners = new Set<() => void>();

export function onAccessRotate(listener: () => void): () => void {
  accessRotateListeners.add(listener);
  return () => {
    accessRotateListeners.delete(listener);
  };
}

function rotateAccess(generation: string | null, reason: 'expired' | 'login' | 'logout') {
  if (typeof window === 'undefined' || getAccessGeneration() !== generation) return false;
  const next = newClientId();
  if (reason !== 'login') setClientMetricsEnabled(false);
  clearOfflineBooks();
  transitionOfflineProgress(generation, next, reason);
  setAccessGeneration(next);
  clearRecentSearches(generation);
  try {
    localStorage.removeItem('token');
    localStorage.removeItem('user');
  } catch {
    // The current tab can still invalidate access when storage is blocked.
  }
  for (const listener of accessRotateListeners) listener();
  return true;
}

function authChangedError() {
  return new ApiError(t('登录状态已变更，请重新打开书籍'), 401);
}

export function assertCurrentAccess(generation: string | null) {
  if (getAccessGeneration() !== generation) throw authChangedError();
}

let authOperation = Promise.resolve();
let authChanging = false;
let deferredExpiry: { generation: string | null } | undefined;

function expireAccess(generation: string | null) {
  if (rotateAccess(generation, 'expired')) window.dispatchEvent(new Event(AUTH_EXPIRED_EVENT));
}

export function handleAuthResponse(res: Response, generation = getAccessGeneration()): void {
  if (res.status !== 401 || generation !== getAccessGeneration()) return;
  if (authChanging) {
    deferredExpiry = { generation };
    return;
  }
  expireAccess(generation);
}

function changeAccess<T>(reason: 'login' | 'logout', request: () => Promise<T>): Promise<T> {
  const operation = authOperation.then(async () => {
    authChanging = true;
    try {
      const result = await request();
      rotateAccess(getAccessGeneration(), reason);
      return result;
    } finally {
      authChanging = false;
      const expiry = deferredExpiry;
      deferredExpiry = undefined;
      if (expiry) expireAccess(expiry.generation);
    }
  });
  authOperation = operation.then(() => {}, () => {});
  return operation;
}

export async function parseApiError(res: Response, fallback: string): Promise<ApiError> {
  const body = await res.json().catch(() => null) as { error?: string; message?: string } | null;
  return new ApiError(translateError(body?.error || body?.message || fallback), res.status, body);
}

export async function requestApi(
  path: string,
  options: RequestInit = {},
  timeout: number | null = DEFAULT_TIMEOUT,
  checkAccess = true,
): Promise<Response> {
  const generation = getAccessGeneration();
  if (checkAccess) assertCurrentAccess(generation);

  const abortRequest = timeout === null ? null : createAbortController(timeout);
  const cancel = () => abortRequest?.controller.abort(options.signal?.reason);
  if (options.signal?.aborted) cancel();
  else if (abortRequest) options.signal?.addEventListener('abort', cancel, { once: true });

  try {
    const request = import.meta.env.MODE === 'demo'
      ? (await import('../../demo/api')).demoRequest : fetch;
    const res = await request(path, {
      ...options,
      credentials: options.credentials ?? 'include',
      cache: options.cache ?? 'no-store',
      signal: abortRequest?.controller.signal ?? options.signal,
    });

    if (checkAccess) {
      assertCurrentAccess(generation);
      handleAuthResponse(res, generation);
    }
    return res;
  } catch (error) {
    throw normalizeRequestError(error);
  } finally {
    if (abortRequest) {
      clearTimeout(abortRequest.timeoutId);
      options.signal?.removeEventListener('abort', cancel);
    }
  }
}

export async function fetchApi<T>(
  path: string,
  options: RequestInit = {},
  timeout?: number,
  config: { errorFallback?: string; emptyError?: string } = {},
): Promise<T> {
  const generation = getAccessGeneration();
  const changesAccess = path === '/api/login' || path === '/api/logout';
  const headers = options.body instanceof FormData
    ? options.headers
    : {
        'Content-Type': 'application/json',
        ...options.headers,
      };
  const res = await requestApi(
    path,
    {
      ...options,
      headers,
    },
    timeout,
    !changesAccess,
  );

  if (!res.ok) {
    const error = await parseApiError(res, config.errorFallback ?? t('请求失败'));
    if (!changesAccess && res.status !== 401) assertCurrentAccess(generation);
    throw error;
  }

  const text = await res.text();
  if (!changesAccess) assertCurrentAccess(generation);
  if (path === '/api/auth/verify' || path === '/api/login') {
    setClientMetricsEnabled(res.headers?.get('X-Reader-Metrics') === '1');
  }
  if (!text) {
    if (config.emptyError) throw new ApiError(config.emptyError, res.status);
    return null as T;
  }
  return JSON.parse(text) as T;
}

export const authApi = {
  login: (password: string) => changeAccess('login', () => fetchApi<AccessStatus>('/api/login', {
    method: 'POST',
    body: JSON.stringify({ password }),
  })),

  logout: () => changeAccess('logout', async () => {
    await fetchApi('/api/logout', { method: 'POST' });
  }),

  verify: () => fetchApi<AccessStatus>('/api/auth/verify'),
};
