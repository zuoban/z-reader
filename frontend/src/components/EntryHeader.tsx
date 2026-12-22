import type { ReactNode } from 'react';
import { BrandLogo } from '@/components/AppShell';
import { AppLink as Link } from '@/lib/navigation';

/** Sticky top bar shared by the landing, login and not-found pages. */
export function EntryHeader({ nav, children }: { nav?: ReactNode; children?: ReactNode }) {
  return (
    <header className="entry-header">
      <div className="app-container entry-header-row">
        <Link href="/" aria-label="Z Reader 首页" className="entry-brand">
          <BrandLogo compact />
        </Link>
        {nav ? <nav aria-label="页面导航" className="entry-header-nav">{nav}</nav> : null}
        <div className="entry-header-actions">{children}</div>
      </div>
    </header>
  );
}
