'use client';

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
    <section className="mx-auto flex w-full max-w-md flex-col items-center px-4 py-12 text-center sm:py-16">
      <Icon
        aria-hidden="true"
        className={cn('size-6', tone === 'error' ? 'text-destructive' : 'text-muted-foreground')}
        strokeWidth={1.5}
      />
      <div className="mt-4 min-w-0" role={tone === 'error' ? 'alert' : undefined}>
        <h2 className="font-heading text-xl font-normal leading-tight text-foreground sm:text-2xl">
          {title}
        </h2>
        <p className="mt-2 text-sm leading-6 text-subtle-foreground">{description}</p>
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
