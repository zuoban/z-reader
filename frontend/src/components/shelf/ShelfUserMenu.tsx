import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import {
  BookDown, ChartColumn, Check, LogOut, Monitor, Moon, Rss, Sun, SunMoon, UserRound,
} from 'lucide-react';
import { IconButton } from '@/components/ui';
import type { Appearance } from '@/lib/appearance';

const APPEARANCE_OPTIONS: ReadonlyArray<{
  value: Appearance;
  label: string;
  Icon: typeof Sun;
}> = [
  { value: 'system', label: '跟随系统', Icon: Monitor },
  { value: 'light', label: '浅色', Icon: Sun },
  { value: 'dark', label: '深色', Icon: Moon },
];

export interface ShelfUserMenuProps {
  appearance: Appearance;
  onAppearanceChange: (appearance: Appearance) => void;
  onLogout?: () => void;
  onStats?: () => void;
  onDownloads?: () => void;
  onOpds?: () => void;
}

/** Account and appearance menu: a small native popover with roving keyboard focus. */
export function ShelfUserMenu({
  appearance, onAppearanceChange, onLogout, onStats, onDownloads, onOpds,
}: ShelfUserMenuProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const label = onLogout ? '账户与外观' : '外观设置';
  const TriggerIcon = onLogout ? UserRound : SunMoon;

  const close = useCallback((restoreFocus: boolean) => {
    setOpen(false);
    if (restoreFocus) requestAnimationFrame(() => triggerRef.current?.focus());
  }, []);

  const getItems = useCallback(
    () => Array.from(menuRef.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ?? []),
    []
  );

  useEffect(() => {
    if (!open) return;
    const items = getItems();
    (items.find((item) => item.getAttribute('aria-checked') === 'true') ?? items[0])?.focus();

    function handlePointerDown(event: PointerEvent) {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    }
    document.addEventListener('pointerdown', handlePointerDown);
    return () => document.removeEventListener('pointerdown', handlePointerDown);
  }, [open, getItems]);

  function handleMenuKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const items = getItems();
    const index = items.indexOf(document.activeElement as HTMLElement);
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        items[(index + 1) % items.length]?.focus();
        break;
      case 'ArrowUp':
        event.preventDefault();
        items[(index - 1 + items.length) % items.length]?.focus();
        break;
      case 'Home':
        event.preventDefault();
        items[0]?.focus();
        break;
      case 'End':
        event.preventDefault();
        items[items.length - 1]?.focus();
        break;
      case 'Escape':
        event.preventDefault();
        event.stopPropagation();
        close(true);
        break;
      case 'Tab':
        close(false);
        break;
    }
  }

  return (
    <div ref={rootRef} className="shelf-user-menu">
      <IconButton
        ref={triggerRef}
        label={label}
        variant="outline"
        icon={<TriggerIcon className="size-[18px]" strokeWidth={1.75} aria-hidden="true" />}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        active={open}
        onClick={() => setOpen((current) => !current)}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown' && !open) {
            event.preventDefault();
            setOpen(true);
          }
        }}
      />
      {open && (
        <div
          ref={menuRef}
          id={menuId}
          role="menu"
          aria-label={label}
          className="shelf-menu"
          onKeyDown={handleMenuKeyDown}
        >
          {onStats && <button type="button" role="menuitem" tabIndex={-1} className="shelf-menu-item"
            onClick={() => { close(false); onStats(); }}>
            <ChartColumn className="size-4" aria-hidden="true" />阅读统计
          </button>}
          {onDownloads && <button type="button" role="menuitem" tabIndex={-1} className="shelf-menu-item"
            onClick={() => { close(false); onDownloads(); }}>
            <BookDown className="size-4" aria-hidden="true" />离线书库
          </button>}
          {onOpds && <button type="button" role="menuitem" tabIndex={-1} className="shelf-menu-item"
            onClick={() => { close(false); onOpds(); }}>
            <Rss className="size-4" aria-hidden="true" />连接 OPDS
          </button>}
          {(onStats || onDownloads || onOpds) && <div role="separator" className="shelf-menu-separator" />}
          <div role="presentation" className="shelf-menu-heading">
            外观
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
                <span className="min-w-0 flex-1 truncate text-left">退出登录</span>
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
