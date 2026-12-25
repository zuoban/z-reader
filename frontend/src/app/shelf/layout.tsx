import type { ReactNode } from 'react';
import { NotificationHost } from '@/components/NotificationHost';

export default function ShelfLayout({ children }: { children: ReactNode }) {
  return (
    <>
      {children}
      <NotificationHost />
    </>
  );
}
