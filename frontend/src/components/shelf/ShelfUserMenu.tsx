import {
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import { SunMoon, UserRound } from 'lucide-react';
import { IconButton } from '@/components/ui';
import { useShelfActionMenu } from './useShelfActionMenu';
import { locale, switchLanguage, t } from '@/locales';
import type { Appearance } from '@/lib/appearance';
import type { ShelfUserMenuIcons } from './ShelfUserMenuDropdown';

export interface ShelfUserMenuProps {
  appearance: Appearance;
  onAppearanceChange: (appearance: Appearance) => void;
  onLogout?: () => void;
  onStats?: () => void;
  onDownloads?: () => void;
  onOpds?: () => void;
  onPrivacy?: () => void;
}

const APPEARANCE_OPTIONS: ReadonlyArray<{
  value: Appearance;
  label: string;
  iconKey: 'Monitor' | 'Sun' | 'Moon';
}> = [
  { value: 'system', label: t('跟随系统'), iconKey: 'Monitor' },
  { value: 'light', label: t('浅色'), iconKey: 'Sun' },
  { value: 'dark', label: t('深色'), iconKey: 'Moon' },
];

let cachedIcons: ShelfUserMenuIcons | null = null;
let iconsPromise: Promise<ShelfUserMenuIcons> | null = null;

function loadShelfUserMenuIcons(): Promise<ShelfUserMenuIcons> {
  if (cachedIcons) return Promise.resolve(cachedIcons);
  if (!iconsPromise) {
    iconsPromise = import('./ShelfUserMenuDropdown')
      .then((mod) => {
        cachedIcons = mod.SHELF_USER_MENU_ICONS;
        return cachedIcons;
      })
      .catch((err) => {
        iconsPromise = null;
        throw err;
      });
  }
  return iconsPromise;
}

function preloadShelfUserMenuIcons(): void {
  void loadShelfUserMenuIcons().catch(() => {});
}

const ICON_PLACEHOLDER = <span className="size-4 shrink-0" aria-hidden="true" />;

/** Account and appearance menu: a small native popover with roving keyboard focus. */
export function ShelfUserMenu({
  appearance,
  onAppearanceChange,
  onLogout,
  onStats,
  onDownloads,
  onOpds,
  onPrivacy,
}: ShelfUserMenuProps) {
  const { open, close, rootRef, triggerProps, menuProps } = useShelfActionMenu();
  const [icons, setIcons] = useState<ShelfUserMenuIcons | null>(() => cachedIcons);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const ensureIcons = useCallback(() => {
    if (icons) return;
    if (cachedIcons) {
      setIcons(cachedIcons);
      return;
    }
    void loadShelfUserMenuIcons()
      .then((loaded) => {
        if (mountedRef.current) setIcons(loaded);
      })
      .catch(() => {});
  }, [icons]);

  const label = onLogout ? t('账户与外观') : t('外观设置');
  const TriggerIcon = onLogout ? UserRound : SunMoon;

  return (
    <div ref={rootRef} className="shelf-user-menu">
      <IconButton
        {...triggerProps}
        onPointerEnter={preloadShelfUserMenuIcons}
        onFocus={preloadShelfUserMenuIcons}
        onClick={() => {
          ensureIcons();
          triggerProps.onClick();
        }}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') ensureIcons();
          triggerProps.onKeyDown(event);
        }}
        label={label}
        variant="outline"
        icon={<TriggerIcon className="size-[18px]" strokeWidth={1.75} aria-hidden="true" />}
        active={open}
      />
      {open && (
        <div {...menuProps} aria-label={label} className="shelf-menu">
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            className="shelf-menu-item"
            onClick={switchLanguage}
          >
            {icons ? <icons.Languages className="size-4" aria-hidden="true" /> : ICON_PLACEHOLDER}
            {locale === 'en' ? '简体中文' : 'English'}
          </button>
          {onStats && (
            <button
              type="button"
              role="menuitem"
              tabIndex={-1}
              className="shelf-menu-item"
              onClick={() => {
                close(false);
                onStats();
              }}
            >
              {icons ? <icons.ChartColumn className="size-4" aria-hidden="true" /> : ICON_PLACEHOLDER}
              {t('阅读统计')}
            </button>
          )}
          {onDownloads && (
            <button
              type="button"
              role="menuitem"
              tabIndex={-1}
              className="shelf-menu-item"
              onClick={() => {
                close(false);
                onDownloads();
              }}
            >
              {icons ? <icons.BookDown className="size-4" aria-hidden="true" /> : ICON_PLACEHOLDER}
              {t('离线书库')}
            </button>
          )}
          {onOpds && (
            <button
              type="button"
              role="menuitem"
              tabIndex={-1}
              className="shelf-menu-item"
              onClick={() => {
                close(false);
                onOpds();
              }}
            >
              {icons ? <icons.Rss className="size-4" aria-hidden="true" /> : ICON_PLACEHOLDER}
              {t('连接 OPDS')}
            </button>
          )}
          {onPrivacy && (
            <button
              type="button"
              role="menuitem"
              tabIndex={-1}
              className="shelf-menu-item"
              onClick={() => {
                close(false);
                onPrivacy();
              }}
            >
              {icons ? <icons.ShieldCheck className="size-4" aria-hidden="true" /> : ICON_PLACEHOLDER}
              {t('备份与隐私')}
            </button>
          )}
          {(onStats || onDownloads || onOpds || onPrivacy) && (
            <div role="separator" className="shelf-menu-separator" />
          )}
          <div role="presentation" className="shelf-menu-heading">
            {t('外观')}
          </div>
          {APPEARANCE_OPTIONS.map(({ value, label: optionLabel, iconKey }) => {
            const OptionIcon = icons?.[iconKey];
            return (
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
                {OptionIcon ? (
                  <OptionIcon className="size-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />
                ) : (
                  ICON_PLACEHOLDER
                )}
                <span className="min-w-0 flex-1 truncate text-left">{optionLabel}</span>
                {appearance === value &&
                  (icons ? (
                    <icons.Check
                      className="size-4 shrink-0 text-primary"
                      strokeWidth={2}
                      aria-hidden="true"
                    />
                  ) : (
                    ICON_PLACEHOLDER
                  ))}
              </button>
            );
          })}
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
                {icons ? (
                  <icons.LogOut className="size-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />
                ) : (
                  ICON_PLACEHOLDER
                )}
                <span className="min-w-0 flex-1 truncate text-left">{t('退出登录')}</span>
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
