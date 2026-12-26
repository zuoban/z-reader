import { useCallback, useState } from 'react';
import { toast } from '@/lib/toast';
import { t } from '@/locales';
import type { AuthStatus } from '@/hooks/useAuth';

export function useAuthRetry(checkAuth: () => Promise<AuthStatus>) {
  const [isRetryingAuth, setIsRetryingAuth] = useState(false);

  const handleRetryConnection = useCallback(async () => {
    if (isRetryingAuth) return;
    setIsRetryingAuth(true);
    try {
      const status = await checkAuth();
      if (status === 'offline') {
        toast.error(t('仍无法连接服务器，请检查网络后再试'));
      }
    } finally {
      setIsRetryingAuth(false);
    }
  }, [checkAuth, isRetryingAuth]);

  return { isRetryingAuth, handleRetryConnection };
}
