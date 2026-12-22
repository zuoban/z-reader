import { forwardRef, type ButtonHTMLAttributes, type HTMLAttributes } from 'react';
import { cn } from '@/lib/utils';

export interface ChipProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'aria-pressed'> {
  selected?: boolean;
}

/** Toggle pill used for filters and categories. */
export const Chip = forwardRef<HTMLButtonElement, ChipProps>(function Chip(
  { selected = false, type = 'button', className, ...rest },
  ref
) {
  return (
    <button
      ref={ref}
      type={type}
      aria-pressed={selected}
      className={cn('ui-chip', className)}
      {...rest}
    />
  );
});

export function Segmented({ className, ...rest }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn('ui-segmented', className)} {...rest} />;
}

export interface SegmentedItemProps
  extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'aria-pressed'> {
  selected?: boolean;
}

export const SegmentedItem = forwardRef<HTMLButtonElement, SegmentedItemProps>(
  function SegmentedItem({ selected = false, type = 'button', className, ...rest }, ref) {
    return (
      <button
        ref={ref}
        type={type}
        aria-pressed={selected}
        className={cn('ui-segmented-item', className)}
        {...rest}
      />
    );
  }
);
