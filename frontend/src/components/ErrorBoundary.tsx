'use client';

import { Component, useSyncExternalStore, type ReactNode } from 'react';
import { AlertTriangle, ArrowLeft } from 'lucide-react';
import { reportClientError } from '@/lib/error-reporting';
import { LazyLoadError, reloadAfterLazyLoadFailure } from '@/lib/lazy-module';

interface ErrorBoundaryProps {
  children: ReactNode;
  fallback?: ReactNode;
  buildUrl?: string;
}

interface ErrorBoundaryState {
  hasError: boolean;
  error: Error | null;
}

function subscribeToConnectivity(onChange: () => void) {
  window.addEventListener('online', onChange);
  window.addEventListener('offline', onChange);
  return () => {
    window.removeEventListener('online', onChange);
    window.removeEventListener('offline', onChange);
  };
}

function PageError({ lazyLoadFailed, reset }: { lazyLoadFailed: boolean; reset: () => void }) {
  const online = useSyncExternalStore(subscribeToConnectivity, () => navigator.onLine);
  const offlineModule = lazyLoadFailed && !online;
  let title = '页面出现了问题';
  let description = '页面遇到意外错误，请重试或刷新。如果问题持续，请联系管理员。';
  if (offlineModule) {
    title = '此页面暂无法离线打开';
    description = '此页面所需的文件尚未缓存到这台设备。请在恢复网络连接后刷新页面。';
  } else if (lazyLoadFailed) {
    title = '页面文件加载失败';
    description = '请刷新页面以重新加载所需文件。如果问题持续，请检查网络连接。';
  }

  return (
    <main id="main-content" className="flex min-h-[60dvh] flex-col items-center justify-center pl-[max(1.5rem,env(safe-area-inset-left,0px))] pr-[max(1.5rem,env(safe-area-inset-right,0px))] pt-[max(1.5rem,env(safe-area-inset-top,0px))] pb-[max(1.5rem,env(safe-area-inset-bottom,0px))] text-center">
      <div role="alert" className="paper-panel w-full max-w-md rounded-3xl px-6 py-10 sm:px-8">
        <div className="mx-auto mb-5 flex h-13 w-13 items-center justify-center rounded-2xl border border-destructive/20 bg-destructive/10 text-destructive">
          <AlertTriangle className="h-6 w-6" strokeWidth={1.75} aria-hidden="true" />
        </div>
        <h2 className="font-heading text-xl font-medium text-foreground sm:text-2xl">{title}</h2>
        <p className="mx-auto mt-2.5 max-w-sm text-sm leading-6 text-muted-foreground">{description}</p>
        <div className="mt-6 flex flex-wrap justify-center gap-3">
          {!lazyLoadFailed && (
            <button
              type="button"
              onClick={reset}
              className="app-secondary-link min-w-[6.5rem] cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
            >
              重试
            </button>
          )}
          <button
            type="button"
            onClick={() => window.location.reload()}
            disabled={offlineModule}
            className="app-primary-link min-w-[6.5rem] cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
          >
            刷新页面
          </button>
        </div>
        <div className="mt-4">
          <a
            href={offlineModule ? '/' : '/shelf'}
            className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
          >
            <ArrowLeft className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
            <span>{offlineModule ? '返回首页' : '返回书架'}</span>
          </a>
        </div>
      </div>
    </main>
  );
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false, error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error) {
    if (error instanceof LazyLoadError) {
      if (!navigator.onLine || (this.props.buildUrl && reloadAfterLazyLoadFailure(this.props.buildUrl))) {
        return;
      }
    }
    reportClientError(error, 'ErrorBoundary');
  }

  handleReset = () => {
    this.setState({ hasError: false, error: null });
  };

  render() {
    if (this.state.hasError) {
      return this.props.fallback ?? (
        <PageError lazyLoadFailed={this.state.error instanceof LazyLoadError} reset={this.handleReset} />
      );
    }
    return this.props.children;
  }
}
