import type { toast as sonner } from 'sonner';

export type Notification = (target: typeof sonner) => void;
let publish: ((notification: Notification, dismiss: boolean) => void) | undefined;

export function subscribeToasts(listener: NonNullable<typeof publish>) {
  publish = listener;
  return () => {
    if (publish === listener) publish = undefined;
  };
}

export const toast = {
  error: (...args: Parameters<typeof sonner.error>) => publish?.(t => t.error(...args), false),
  success: (...args: Parameters<typeof sonner.success>) => publish?.(t => t.success(...args), false),
  message: (...args: Parameters<typeof sonner.message>) => publish?.(t => t.message(...args), false),
  dismiss: (...args: Parameters<typeof sonner.dismiss>) => publish?.(t => t.dismiss(...args), true),
};
