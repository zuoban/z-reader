import '@fontsource/crimson-text/latin-400.css';
import '@fontsource/crimson-text/latin-600.css';
import '@fontsource/playfair-display/latin-400.css';
import '@fontsource/playfair-display/latin-500.css';
import '@fontsource/playfair-display/latin-600.css';
import '@fontsource/playfair-display/latin-700.css';
// Unicode ranges keep arbitrary book titles covered without downloading the full CJK font.
import '@fontsource/noto-serif-sc/400.css';
import './fonts/noto-serif-sc-compat.css';
import { ThemeProvider } from '@/components/ThemeProvider';
import { ErrorBoundary } from '@/components/ErrorBoundary';
import { ErrorSuppressor } from '@/components/ErrorSuppressor';
import { ServiceWorkerRegistration } from '@/components/ServiceWorkerRegistration';
import './globals.css';

export default function AppLayout({ buildUrl, children }: { buildUrl: string; children: React.ReactNode }) {
  return (
    <ThemeProvider>
      <a
        href="#main-content"
        className="fixed left-[max(1rem,env(safe-area-inset-left,0px))] top-[max(1rem,env(safe-area-inset-top,0px))] z-[var(--z-skip-link)] -translate-y-24 rounded-lg bg-primary px-4 py-2.5 text-sm font-medium text-primary-foreground shadow-[0_12px_28px_-16px_var(--paper-shadow)] transition-transform motion-reduce:transition-none focus:translate-y-0 focus-visible:translate-y-0 focus:outline-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
      >
        跳到主内容
      </a>
      <ServiceWorkerRegistration />
      <ErrorSuppressor />
      <ErrorBoundary buildUrl={buildUrl}>{children}</ErrorBoundary>
    </ThemeProvider>
  );
}
