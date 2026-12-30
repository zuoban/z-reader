import { useAppNavigation } from '@/lib/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, AUTH_EXPIRED_EVENT, authApi } from '@/lib/auth-api';
import type { AccessStatus, SpeechProvider } from '@/lib/auth-api';
import {
  ACCESS_GENERATION_KEY,
  clearRecentSearches,
  getAccessGeneration,
  notifyAuthCacheReset,
} from '@/lib/library-access';

export type AuthStatus = 'loading' | 'authenticated' | 'unauthenticated' | 'offline';

const AUTH_CACHE_TTL_MS = 60_000;

interface CachedAuthState {
  generation: string | null;
  passwordRequired: boolean;
  ttsProvider?: SpeechProvider;
  verifiedAt: number;
}

let cachedAuthState: CachedAuthState | null = null;
let pendingWarmVerify: { generation: string | null; promise: Promise<AccessStatus> } | null = null;

export function clearAuthCache(): void {
  cachedAuthState = null;
  pendingWarmVerify = null;
}

export function warmAuthCheck(): void {
  if (typeof window === 'undefined' || navigator.onLine === false) return;
  if (getValidCachedAuth() || pendingWarmVerify) return;
  const generation = getAccessGeneration();
  const promise = authApi.verify();
  const entry = { generation, promise };
  pendingWarmVerify = entry;
  void promise.then(
    (res) => {
      if (pendingWarmVerify !== entry || generation !== getAccessGeneration()) return;
      cachedAuthState = {
        generation,
        passwordRequired: res.password_required,
        ttsProvider: res.tts_provider,
        verifiedAt: Date.now(),
      };
    },
    () => {
      // Handled when useAuth consumes pendingWarmVerify.
    },
  );
}

function getValidCachedAuth(): CachedAuthState | null {
  if (typeof window === 'undefined' || !cachedAuthState) return null;
  if (cachedAuthState.generation !== getAccessGeneration()) {
    cachedAuthState = null;
    return null;
  }
  if (Date.now() - cachedAuthState.verifiedAt > AUTH_CACHE_TTL_MS) {
    cachedAuthState = null;
    return null;
  }
  return cachedAuthState;
}

export function useAuth(options: { redirectOnExpire?: boolean } = {}) {
  const { redirectOnExpire = true } = options;
  const router = useAppNavigation();
  const [initialCachedAuth] = useState<CachedAuthState | null>(() => getValidCachedAuth());
  const [authStatus, setAuthStatus] = useState<AuthStatus>(
    initialCachedAuth ? 'authenticated' : 'loading'
  );
  const [passwordRequired, setPasswordRequired] = useState(
    initialCachedAuth ? initialCachedAuth.passwordRequired : true
  );

  const [ttsProvider, setTTSProvider] = useState(initialCachedAuth?.ttsProvider);
  const isLoading = authStatus === 'loading';
  const isAuthenticated = authStatus === 'authenticated';
  const isOffline = authStatus === 'offline';

  const checkSeqRef = useRef(0);
  const checkAuth = useCallback(async (): Promise<AuthStatus> => {
    const seq = ++checkSeqRef.current;
    const generation = getAccessGeneration();
    try {
      let res: AccessStatus;
      if (pendingWarmVerify && pendingWarmVerify.generation === generation) {
        const warm = pendingWarmVerify;
        pendingWarmVerify = null;
        res = await warm.promise;
      } else {
        pendingWarmVerify = null;
        res = await authApi.verify();
      }
      if (seq !== checkSeqRef.current || generation !== getAccessGeneration()) {
        return 'unauthenticated';
      }
      cachedAuthState = {
        generation,
        passwordRequired: res.password_required,
        ttsProvider: res.tts_provider,
        verifiedAt: Date.now(),
      };
      setAuthStatus('authenticated');
      setPasswordRequired(res.password_required);
      setTTSProvider(res.tts_provider);
      return 'authenticated';
    } catch (error) {
      if (seq !== checkSeqRef.current || generation !== getAccessGeneration()) {
        return 'unauthenticated';
      }
      if (error instanceof ApiError && error.status === 401) {
        clearAuthCache();
        notifyAuthCacheReset();
        setAuthStatus('unauthenticated');
        return 'unauthenticated';
      } else {
        clearAuthCache();
        setAuthStatus('offline');
        return 'offline';
      }
    }
  }, []);

  useEffect(() => {
    const timeoutId = window.setTimeout(() => {
      void checkAuth();
    }, 0);

    return () => window.clearTimeout(timeoutId);
  }, [checkAuth]);

  useEffect(() => {
    function handleAuthExpired() {
      clearAuthCache();
      notifyAuthCacheReset();
      setAuthStatus('unauthenticated');
      if (redirectOnExpire) {
        router.push('/login');
      }
    }

    function handleStorage(event: StorageEvent) {
      if (event.key === ACCESS_GENERATION_KEY && event.oldValue !== event.newValue) {
        clearRecentSearches(event.oldValue);
        // Ignore a fresh cross-tab sign-in (null -> generation) instead of expiring this tab.
        if (event.oldValue === null && event.newValue !== null) {
          return;
        }
        handleAuthExpired();
      }
    }

    window.addEventListener(AUTH_EXPIRED_EVENT, handleAuthExpired);
    window.addEventListener('storage', handleStorage);
    return () => {
      window.removeEventListener(AUTH_EXPIRED_EVENT, handleAuthExpired);
      window.removeEventListener('storage', handleStorage);
    };
  }, [router, redirectOnExpire]);

  async function login(password: string) {
    pendingWarmVerify = null;
    const res = await authApi.login(password);
    notifyAuthCacheReset();
    const nextPasswordRequired = res?.password_required ?? true;
    cachedAuthState = {
      generation: getAccessGeneration(),
      passwordRequired: nextPasswordRequired,
      ttsProvider: res?.tts_provider,
      verifiedAt: Date.now(),
    };
    setAuthStatus('authenticated');
    setPasswordRequired(nextPasswordRequired);
    setTTSProvider(res?.tts_provider);
    router.replace('/shelf');
  }

  async function logout() {
    await authApi.logout();
    clearAuthCache();
    notifyAuthCacheReset();
    setAuthStatus('unauthenticated');
    router.replace('/login');
  }

  return {
    isLoading,
    isAuthenticated,
    isOffline,
    authStatus,
    passwordRequired,
    ttsProvider,
    login,
    logout,
    checkAuth,
  };
}
