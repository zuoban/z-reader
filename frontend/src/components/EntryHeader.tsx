import type { ReactNode } from 'react';
import { locale, switchLanguage, t } from '@/locales';
import { BrandLogo } from '@/components/AppShell';
import { AppLink as Link } from '@/lib/navigation';

/** Sticky top bar shared by the landing, login and not-found pages. */
export function EntryHeader({ nav, children }: { nav?: ReactNode; children?: ReactNode }) {
  return (
    <header className="entry-header">
      <div className="app-container entry-header-row">
        <Link href="/" aria-label={t('Z Reader 首页')} className="entry-brand">
          <BrandLogo compact />
        </Link>
        {nav ? <nav aria-label={t('页面导航')} className="entry-header-nav">{nav}</nav> : null}
        <div className="entry-header-actions">
          <button type="button" className="ui-btn px-2 text-sm" onClick={switchLanguage}
            aria-label={locale === 'en' ? '切换到中文' : 'Switch to English'}>
            {locale === 'en' ? '中文' : 'EN'}
          </button>
          {children}
        </div>
      </div>
    </header>
  );
}
