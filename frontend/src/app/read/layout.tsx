import type { ReactNode } from 'react';
import { NotificationHost } from '@/components/NotificationHost';

export default function ReadLayout({ children }: { children: ReactNode }) {
  return (
    <>
      {children}
      <NotificationHost />
    </>
  );
}
