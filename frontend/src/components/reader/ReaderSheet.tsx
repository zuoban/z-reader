import { useEffect, useLayoutEffect, useRef } from 'react';
import { t } from '@/locales';
import type { KeyboardEvent, ReactNode } from 'react';
import { Drawer } from '@mantine/core';
import { withMantine } from '@/components/MantineAppProvider';
import '@/app/styles/mantine-drawer.css';
import { X } from 'lucide-react';
import type { ThemeColors } from '@/hooks/useReaderTheme';
import { useComposingEscapeGuard } from '@/hooks/useComposingEscapeGuard';
import { getModernReaderSurface, getReaderPanelThemeVars } from '@/lib/reader-ui';
import { cn } from '@/lib/utils';

const DrawerRoot = withMantine(Drawer.Root);

export function ReaderSheetJumpStatus({
  pending,
  retry,
}: {
  pending: boolean;
  retry: (() => void) | null;
}) {
  if (!pending && !retry) return null;
  return (
    <div role="status" className="mt-2.5 flex items-center justify-between gap-2 text-sm">
      <span>{pending ? t('正在加载目标位置…') : t('无法跳转到目标位置，请重试')}</span>
      {retry && (
        <button type="button" className="reader-panel-secondary" onClick={retry}>
          {t('重试跳转')}
        </button>
      )}
    </div>
  );
}

export interface ReaderSheetProps {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  titleAddon?: ReactNode;
  subtitle?: ReactNode;
  srDescription?: string;
  headerActions?: ReactNode;
  headerExtra?: ReactNode;
  headerClassName?: string;
  closeLabel: string;
  uiScheme: ThemeColors;
  overlayContainer?: HTMLElement | null;
  /** Desktop drawer width: md ≈ 26rem, lg ≈ 31rem. Mobile is always a full-width bottom sheet. */
  size?: 'md' | 'lg';
  closeOnEscape?: boolean;
  guardComposingEscape?: boolean;
  contentDataAttributes?: Record<string, string | undefined>;
  onContentKeyDown?: (event: KeyboardEvent<HTMLDivElement>) => void;
  children: ReactNode;
}

export function ReaderSheet({
  open,
  onClose,
  title,
  titleAddon,
  subtitle,
  srDescription,
  headerActions,
  headerExtra,
  headerClassName = 'reader-panel-header',
  closeLabel,
  uiScheme,
  overlayContainer,
  size = 'md',
  closeOnEscape = true,
  guardComposingEscape = false,
  contentDataAttributes,
  onContentKeyDown,
  children,
}: ReaderSheetProps) {
  useComposingEscapeGuard(open && guardComposingEscape);
  const contentRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLElement | null>(null);

  useLayoutEffect(() => {
    const active = document.activeElement;
    if (open) {
      // Reader sheets can mount already open, before Mantine traps focus.
      triggerRef.current = active instanceof HTMLElement ? active : null;
      return;
    }

    const trigger = triggerRef.current;
    triggerRef.current = null;
    if (trigger?.isConnected && (active === document.body || contentRef.current?.contains(active))) {
      trigger.focus({ preventScroll: true });
    }
  }, [open]);

  useEffect(() => {
    if (!open || !closeOnEscape) return;

    function handleEscape(event: globalThis.KeyboardEvent) {
      if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented) return;
      // Closing the sheet must consume Escape before the reader handles it as Back.
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }

    window.addEventListener('keydown', handleEscape, true);
    return () => window.removeEventListener('keydown', handleEscape, true);
  }, [open, closeOnEscape, onClose]);

  const panelThemeVars = getReaderPanelThemeVars(uiScheme);
  const reducedMotion =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  return (
    <DrawerRoot
      opened={open}
      onClose={onClose}
      position="bottom"
      size="auto"
      returnFocus={false}
      closeOnEscape={false}
      portalProps={{ target: overlayContainer ?? undefined }}
      transitionProps={{ transition: 'fade', duration: reducedMotion ? 0 : 80, exitDuration: 0 }}
      classNames={{
        inner: 'reader-sheet-inset',
        content: 'reader-panel reader-sheet',
      }}
      styles={{ content: panelThemeVars }}
    >
      <Drawer.Overlay className="reader-sheet-overlay" blur={0} />
      <Drawer.Content
        ref={contentRef}
        data-reader-interactive="true"
        data-reader-sheet-size={size}
        {...contentDataAttributes}
      >
        <div className="reader-sheet-layout min-h-0 flex-1 flex-col" onKeyDown={onContentKeyDown}>
          <span aria-hidden="true" className="reader-sheet-grabber" />
          <div className={cn('reader-pad-x shrink-0 py-3', headerClassName)}>
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                  <Drawer.Title className="reader-sheet-title">{title}</Drawer.Title>
                  {titleAddon}
                </div>
                {srDescription ? <p className="sr-only">{srDescription}</p> : null}
                {subtitle}
              </div>

              <div className="flex shrink-0 items-center gap-1">
                {headerActions}
                <button
                  type="button"
                  onClick={onClose}
                  className="reader-panel-icon"
                  aria-label={closeLabel}
                  title={t('关闭')}
                >
                  <X className="h-4 w-4" strokeWidth={1.6} aria-hidden="true" />
                </button>
              </div>
            </div>
            {headerExtra}
          </div>

          {children}
        </div>
      </Drawer.Content>
    </DrawerRoot>
  );
}

export interface ReaderEmptyStateProps {
  icon: ReactNode;
  title: string;
  description: string;
  uiScheme: ThemeColors;
  descriptionWidthClassName?: string;
  paddingClassName?: string;
  iconTone?: 'muted' | 'fg';
  action?: ReactNode;
}

export function ReaderEmptyState({
  icon,
  title,
  description,
  uiScheme,
  descriptionWidthClassName = 'max-w-[16rem]',
  paddingClassName = 'py-14',
  iconTone = 'fg',
  action,
}: ReaderEmptyStateProps) {
  const surface = getModernReaderSurface(uiScheme);

  return (
    <div className={cn('flex flex-col items-center justify-center px-6 text-center', paddingClassName)}>
      <div
        className="mb-3 flex size-8 items-center justify-center"
        style={{
          color: iconTone === 'muted' ? surface.muted : surface.fg,
        }}
      >
        {icon}
      </div>
      <p className="text-sm font-medium" style={{ color: surface.fg }}>
        {title}
      </p>
      <p
        className={cn('mt-2 text-sm leading-5', descriptionWidthClassName)}
        style={{ color: surface.muted }}
      >
        {description}
      </p>
      {action}
    </div>
  );
}
