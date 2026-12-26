import { t } from '@/locales';
import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

interface AppScreenProps {
  children: ReactNode;
  className?: string;
  contentClassName?: string;
}

export function AppScreen({
  children,
  className,
  contentClassName,
}: AppScreenProps) {
  return (
    <div className={cn('relative min-h-dvh overflow-x-clip bg-background text-foreground', className)}>
      <div className={cn('relative z-10 min-h-dvh', contentClassName)}>
        {children}
      </div>
    </div>
  );
}

export function BrandLogo({
  className,
  compact = false,
}: {
  className?: string;
  compact?: boolean;
}) {
  return (
    <div className={cn('inline-flex items-center gap-2.5 text-foreground', className)}>
      <svg
        aria-hidden="true"
        viewBox="0 0 28 28"
        fill="none"
        className={cn('shrink-0', compact ? 'size-7' : 'size-8')}
      >
        <rect width="28" height="28" rx="8" className="fill-primary" />
        <path
          d="M8.5 9H19.5L11.2 19H19.5"
          className="stroke-primary-foreground"
          strokeWidth="2.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <circle cx="19.5" cy="19" r="1.4" className="fill-primary-foreground" />
      </svg>
      <span
        className={cn(
          'font-sans font-semibold leading-none tracking-[-0.015em] text-foreground',
          compact ? 'text-base' : 'text-lg'
        )}
      >
        Z Reader
      </span>
    </div>
  );
}

export function LoadingSpinner({
  className,
}: {
  className?: string;
}) {
  return (
    <div
      aria-hidden="true"
      className={cn(
        'h-7 w-7 animate-spin rounded-full border-2 border-primary/20 border-t-primary motion-reduce:animate-none',
        className
      )}
    />
  );
}

export function LoadingState({ title = t('加载中...') }: { title?: string }) {
  return (
    <div
      role="status"
      aria-live="polite"
      className="flex min-h-dvh items-center justify-center pl-[max(1.5rem,env(safe-area-inset-left,0px))] pr-[max(1.5rem,env(safe-area-inset-right,0px))] pt-[max(3rem,env(safe-area-inset-top,0px))] pb-[max(3rem,env(safe-area-inset-bottom,0px))]"
    >
      <div className="flex flex-col items-center">
        <LoadingSpinner />
        <div className="mt-3 text-center">
          <p className="text-sm font-medium text-foreground">{title}</p>
        </div>
      </div>
    </div>
  );
}
