import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { lazyComponent } from '@/lib/lazy-component';
import { subscribeToasts } from '@/lib/toast';
import type { toast } from 'sonner';
import type { Notification } from '@/lib/toast';

const AppToaster = lazyComponent(() => import('./AppToaster').then(module => module.AppToaster));

export function NotificationHost() {
  const [requested, setRequested] = useState(false);
  const queue = useRef<Notification[]>([]);
  const renderer = useRef<typeof toast | null>(null);

  useLayoutEffect(() => subscribeToasts((notification, dismiss) => {
    if (renderer.current) {
      notification(renderer.current);
      return;
    }
    if (dismiss && !queue.current.length) return;
    queue.current.push(notification);
    setRequested(true);
  }), []);

  const attach = useCallback((target: typeof toast) => {
    renderer.current = target;
    for (const notify of queue.current) notify(target);
    queue.current.length = 0;
    return () => { renderer.current = null; };
  }, []);

  return requested ? <AppToaster attach={attach} /> : null;
}
