import { ActionIcon } from '@mantine/core';
import { LogOut, Moon, Sun, WifiOff } from 'lucide-react';
import { BrandLogo } from '@/components/AppShell';
import { AppLink } from '@/lib/navigation';

interface ShelfHeaderProps {
  isOffline: boolean;
  isDark: boolean;
  onToggleTheme: () => void;
  onLogout?: () => void;
}

export function ShelfHeader({
  isOffline,
  isDark,
  onToggleTheme,
  onLogout,
}: ShelfHeaderProps) {
  const ThemeIcon = isDark ? Sun : Moon;
  const themeLabel = isDark ? '切换为亮色模式' : '切换为暗色模式';

  return (
    <header className="shelf-header sticky top-0 z-50 w-full border-b border-border pt-[env(safe-area-inset-top,0px)]">
      <div className="app-container flex h-14 items-center justify-between gap-2 sm:gap-3">
        <AppLink
          href="/"
          aria-label="Z Reader，返回首页"
          title="返回首页"
          className="shrink-0 cursor-pointer rounded-lg focus-visible:outline-2 focus-visible:outline-ring"
        >
          <BrandLogo compact className="whitespace-nowrap" />
        </AppLink>

        <div className="flex min-w-0 items-center gap-1.5 sm:gap-2">
          {isOffline && (
            <span
              role="status"
              className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border border-border bg-surface-subtle px-2.5 text-xs font-medium text-muted-foreground"
            >
              <WifiOff aria-hidden="true" className="size-3.5 shrink-0" strokeWidth={1.6} />
              <span>离线模式</span>
            </span>
          )}

          <ActionIcon
            type="button"
            variant="subtle"
            size="md"
            onClick={onToggleTheme}
            className="size-11 shrink-0 cursor-pointer rounded-lg text-muted-foreground transition-[background-color,color,transform] duration-150 hover:bg-secondary hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring active:scale-95 motion-reduce:active:scale-100 sm:size-9"
            aria-label={themeLabel}
            title={themeLabel}
          >
            <ThemeIcon aria-hidden="true" className="size-[17px]" strokeWidth={1.75} />
          </ActionIcon>

          {onLogout && (
            <button
              type="button"
              onClick={onLogout}
              aria-label="退出登录"
              title="退出登录"
              className="inline-flex h-11 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-transparent px-2.5 text-xs font-medium text-muted-foreground transition-[background-color,color,border-color,transform] duration-150 hover:border-border hover:bg-secondary hover:text-destructive focus-visible:outline-2 focus-visible:outline-ring active:scale-[0.98] motion-reduce:active:scale-100 sm:h-9"
            >
              <LogOut aria-hidden="true" className="size-4 shrink-0" strokeWidth={1.6} />
              <span className="hidden sm:inline">退出</span>
            </button>
          )}
        </div>
      </div>
    </header>
  );
}
