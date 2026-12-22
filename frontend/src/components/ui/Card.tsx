import { forwardRef, type HTMLAttributes } from 'react';
import { cn } from '@/lib/utils';

export interface CardProps extends HTMLAttributes<HTMLDivElement> {
  tone?: 'default' | 'subtle' | 'flat';
  padding?: 'none' | 'sm' | 'md' | 'lg';
  interactive?: boolean;
}

export const Card = forwardRef<HTMLDivElement, CardProps>(function Card(
  { tone = 'default', padding = 'md', interactive = false, className, ...rest },
  ref
) {
  return (
    <div
      ref={ref}
      data-tone={tone === 'default' ? undefined : tone}
      data-padding={padding === 'none' ? undefined : padding}
      data-interactive={interactive ? 'true' : undefined}
      className={cn('ui-card', className)}
      {...rest}
    />
  );
});
