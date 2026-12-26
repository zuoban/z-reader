import {
  BookDown, ChartColumn, Check, Languages, LogOut, Monitor, Moon, Rss, ShieldCheck, Sun, SunMoon, UserRound,
} from 'lucide-react';
import { IconButton } from '@/components/ui';
import { useShelfActionMenu } from './useShelfActionMenu';
import { locale, switchLanguage, t } from '@/locales';
import type { Appearance } from '@/lib/appearance';

const APPEARANCE_OPTIONS: ReadonlyArray<{
  value: Appearance;
  label: string;
  Icon: typeof Sun;
}> = [
  { value: 'system', label: t('跟随系统'), Icon: Monitor },
  { value: 'light', label: t('浅色'), Icon: Sun },
  { value: 'dark', label: t('深色'), Icon: Moon },
];

export interface ShelfUserMenuProps {
  appearance: Appearance;
  onAppearanceChange: (appearance: Appearance) => void;
  onLogout?: () => void;
  onStats?: () => void;
  onDownloads?: () => void;
  onOpds?: () => void;
  onPrivacy?: () => void;
}

/** Account and appearance menu: a small native popover with roving keyboard focus. */
export function ShelfUserMenu({
  appearance, onAppearanceChange, onLogout, onStats, onDownloads, onOpds, onPrivacy,
}: ShelfUserMenuProps) {
  const { open, close, rootRef, triggerProps, menuProps } = useShelfActionMenu();
  const label = onLogout ? t('账户与外观') : t('外观设置');
  const TriggerIcon = onLogout ? UserRound : SunMoon;

  return (
    <div ref={rootRef} className="shelf-user-menu">
      <IconButton
        {...triggerProps}
        label={label}
        variant="outline"
        icon={<TriggerIcon className="size-[18px]" strokeWidth={1.75} aria-hidden="true" />}
        active={open}
      />
      {open && (
        <div {...menuProps} aria-label={label} className="shelf-menu">
          <button type="button" role="menuitem" tabIndex={-1} className="shelf-menu-item"
            onClick={switchLanguage}>
            <Languages className="size-4" aria-hidden="true" />
            {locale === 'en' ? '简体中文' : 'English'}
          </button>
          {onStats && <button type="button" role="menuitem" tabIndex={-1} className="shelf-menu-item"
            onClick={() => { close(false); onStats(); }}>
            <ChartColumn className="size-4" aria-hidden="true" />{t('阅读统计')}
          </button>}
          {onDownloads && <button type="button" role="menuitem" tabIndex={-1} className="shelf-menu-item"
            onClick={() => { close(false); onDownloads(); }}>
            <BookDown className="size-4" aria-hidden="true" />{t('离线书库')}
          </button>}
          {onOpds && <button type="button" role="menuitem" tabIndex={-1} className="shelf-menu-item"
            onClick={() => { close(false); onOpds(); }}>
            <Rss className="size-4" aria-hidden="true" />{t('连接 OPDS')}
          </button>}
          {onPrivacy && <button type="button" role="menuitem" tabIndex={-1} className="shelf-menu-item"
            onClick={() => { close(false); onPrivacy(); }}>
            <ShieldCheck className="size-4" aria-hidden="true" />{t('备份与隐私')}
          </button>}
          {(onStats || onDownloads || onOpds || onPrivacy) && <div role="separator" className="shelf-menu-separator" />}
          <div role="presentation" className="shelf-menu-heading">
            {t('外观')}
          </div>
          {APPEARANCE_OPTIONS.map(({ value, label: optionLabel, Icon }) => (
            <button
              key={value}
              type="button"
              role="menuitemradio"
              aria-checked={appearance === value}
              tabIndex={-1}
              className="shelf-menu-item"
              onClick={() => {
                onAppearanceChange(value);
                close(true);
              }}
            >
              <Icon className="size-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate text-left">{optionLabel}</span>
              {appearance === value && (
                <Check className="size-4 shrink-0 text-primary" strokeWidth={2} aria-hidden="true" />
              )}
            </button>
          ))}
          {onLogout && (
            <>
              <div role="separator" className="shelf-menu-separator" />
              <button
                type="button"
                role="menuitem"
                tabIndex={-1}
                className="shelf-menu-item"
                data-tone="danger"
                onClick={() => {
                  close(false);
                  onLogout();
                }}
              >
                <LogOut className="size-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate text-left">{t('退出登录')}</span>
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
