import { ThemeProvider } from '@/components/ThemeProvider';
import { ErrorBoundary } from '@/components/ErrorBoundary';
import { ErrorSuppressor } from '@/components/ErrorSuppressor';
import { ServiceWorkerRegistration } from '@/components/ServiceWorkerRegistration';
import './globals.css';
import { t } from '@/locales';

export default function AppLayout({ buildUrl, children }: { buildUrl: string; children: React.ReactNode }) {
  return (
    <ThemeProvider>
      <a
        href="#main-content"
        onClick={event => {
          if (import.meta.env.MODE === 'demo') {
            event.preventDefault();
            document.getElementById('main-content')?.focus();
          }
        }}
        className="fixed left-[max(1rem,env(safe-area-inset-left,0px))] top-[max(1rem,env(safe-area-inset-top,0px))] z-[var(--z-skip-link)] -translate-y-24 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground focus:translate-y-0 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
      >
        {t('跳到主内容')}
      </a>
      {import.meta.env.MODE !== 'demo' && <ServiceWorkerRegistration />}
      <ErrorSuppressor />
      <ErrorBoundary buildUrl={buildUrl}>{children}</ErrorBoundary>
    </ThemeProvider>
  );
}
