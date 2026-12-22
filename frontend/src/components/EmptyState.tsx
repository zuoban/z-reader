import type { ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';

interface EmptyStateProps {
  icon: LucideIcon;
  title: string;
  description: string;
  detail?: ReactNode;
  tone?: 'default' | 'error';
  action?: ReactNode;
}

/** Shared empty / error panel for the shelf (empty library, no results, offline, load error). */
export function EmptyState({
  icon: Icon,
  title,
  description,
  detail,
  tone = 'default',
  action,
}: EmptyStateProps) {
  return (
    <section className="shelf-state" data-tone={tone === 'error' ? 'error' : undefined}>
      <div className="shelf-state-icon">
        <Icon aria-hidden="true" className="size-5" strokeWidth={1.6} />
      </div>
      <div className="mt-4 min-w-0" role={tone === 'error' ? 'alert' : undefined}>
        <h2 className="text-lg font-semibold leading-7 tracking-[-0.01em] text-foreground sm:text-xl">
          {title}
        </h2>
        <p className="mt-1.5 text-sm leading-6 text-muted-foreground">{description}</p>
        {detail && (
          <div className="mt-2 [overflow-wrap:anywhere] text-xs leading-5 text-muted-foreground">
            {detail}
          </div>
        )}
      </div>
      {action && (
        <div className="mt-6 flex flex-wrap items-center justify-center gap-2">{action}</div>
      )}
    </section>
  );
}
