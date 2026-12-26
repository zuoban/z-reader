import { useEffect } from 'react';
import { Toaster, toast } from 'sonner';
import '@/app/styles/toaster.css';
import { t } from '@/locales';

export function AppToaster({ attach }: { attach: (target: typeof toast) => () => void }) {
  // Sonner subscribes in the child effect. Deliver messages only after that subscription.
  useEffect(() => attach(toast), [attach]);
  return (
    <Toaster
      position="top-center"
      closeButton
      containerAriaLabel={t('应用通知')}
      offset={{ top: 'calc(env(safe-area-inset-top, 0px) + 1rem)' }}
      mobileOffset={{
        top: 'calc(env(safe-area-inset-top, 0px) + 0.75rem)',
        left: 'max(1rem, env(safe-area-inset-left, 0px))',
        right: 'max(1rem, env(safe-area-inset-right, 0px))',
      }}
      toastOptions={{
        closeButtonAriaLabel: t('关闭通知'),
        style: {
          background: 'color-mix(in srgb, var(--toast-bg) 92%, transparent)',
          color: 'var(--toast-fg)',
          border: '1px solid var(--toast-border)',
          borderRadius: 'var(--radius-xl)',
          paddingRight: '3.25rem',
          boxShadow: 'var(--shadow-3)',
        },
      }}
    />
  );
}
