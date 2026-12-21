import type { ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import { cn } from '@/lib/utils';

interface EmptyStateProps {
  icon: LucideIcon;
  title: string;
  description: string;
  detail?: ReactNode;
  tone?: 'default' | 'error';
  action?: ReactNode;
}

export function EmptyState({
  icon: Icon,
  title,
  description,
  detail,
  tone = 'default',
  action,
}: EmptyStateProps) {
  return (
    <section className="mx-auto flex w-full max-w-md flex-col items-center px-4 py-14 text-center sm:py-20">
      <div
        className={cn(
          'flex size-12 items-center justify-center rounded-2xl border',
          tone === 'error'
            ? 'border-destructive/20 bg-destructive/10 text-destructive'
            : 'border-border bg-card text-muted-foreground'
        )}
      >
        <Icon aria-hidden="true" className="size-5" strokeWidth={1.6} />
      </div>
      <div className="mt-4 min-w-0" role={tone === 'error' ? 'alert' : undefined}>
        <h2 className="font-heading text-xl font-semibold leading-tight tracking-[-0.015em] text-foreground sm:text-2xl">
          {title}
        </h2>
        <p className="mt-2 text-sm leading-6 text-muted-foreground">{description}</p>
        {detail && (
          <div className="mt-2 [overflow-wrap:anywhere] text-xs leading-5 text-muted-foreground">
            {detail}
          </div>
        )}
      </div>
      {action && <div className="mt-6 flex flex-wrap items-center justify-center gap-2">{action}</div>}
    </section>
  );
}
