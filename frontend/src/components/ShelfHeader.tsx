import { t } from '@/locales';
import type { ReactNode } from 'react';
import { WifiOff } from 'lucide-react';
import { BrandLogo } from '@/components/AppShell';
import { ShelfUserMenu } from '@/components/shelf/ShelfUserMenu';
import { Badge } from '@/components/ui';
import { AppLink } from '@/lib/navigation';
import type { Appearance } from '@/lib/appearance';

interface ShelfHeaderProps {
  isOffline: boolean;
  appearance: Appearance;
  onAppearanceChange: (appearance: Appearance) => void;
  onLogout?: () => void;
  onStats?: () => void;
  onDownloads?: () => void;
  onOpds?: () => void;
  onPrivacy?: () => void;
  /** Global search; omitted while the library is empty, offline or failed to load. */
  search?: ReactNode;
  /** Primary call to action (upload). */
  action?: ReactNode;
}

/** First layer of the shelf: logo, global search, primary action and the account menu. */
export function ShelfHeader({
  isOffline,
  appearance,
  onAppearanceChange,
  onLogout,
  onStats,
  onDownloads,
  onOpds,
  onPrivacy,
  search,
  action,
}: ShelfHeaderProps) {
  return (
    <header className="shelf-header">
      <div className="app-container shelf-header-inner">
        <AppLink
          href="/"
          aria-label={t('Z Reader，返回首页')}
          title={t('返回首页')}
          className="shelf-header-brand"
        >
          <BrandLogo compact className="whitespace-nowrap" />
        </AppLink>

        {search ? <div className="shelf-header-search">{search}</div> : <div className="flex-1" />}

        <div className="shelf-header-actions">
          {isOffline && (
            <Badge role="status" className="shelf-offline-badge">
              <WifiOff aria-hidden="true" className="size-3.5 shrink-0" strokeWidth={1.75} />
              <span>{t('离线模式')}</span>
            </Badge>
          )}
          {action}
          <ShelfUserMenu
            appearance={appearance}
            onAppearanceChange={onAppearanceChange}
            onLogout={onLogout}
            onStats={onStats}
            onDownloads={onDownloads}
            onOpds={onOpds}
            onPrivacy={onPrivacy}
          />
        </div>
      </div>
    </header>
  );
}
