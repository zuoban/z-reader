import { useEffect, useLayoutEffect, useRef } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { ActionIcon, Drawer } from '@mantine/core';
import '@/app/styles/mantine-buttons.css';
import '@/app/styles/mantine-drawer.css';
import { X } from 'lucide-react';
import type { ThemeColors } from '@/hooks/useReaderTheme';
import { useComposingEscapeGuard } from '@/hooks/useComposingEscapeGuard';
import { getModernReaderSurface, getReaderPanelThemeVars } from '@/lib/reader-ui';
import { cn } from '@/lib/utils';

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
      <span>{pending ? '正在加载目标位置…' : '无法跳转到目标位置，请重试'}</span>
      {retry && (
        <button type="button" className="reader-panel-secondary" onClick={retry}>
          重试跳转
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
  widthClassName?: string;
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
  widthClassName = 'sm:w-[480px]',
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

  const surface = getModernReaderSurface(uiScheme);
  const panelThemeVars = getReaderPanelThemeVars(uiScheme);

  return (
    <Drawer.Root
      opened={open}
      onClose={onClose}
      position="bottom"
      size="auto"
      returnFocus={false}
      closeOnEscape={false}
      portalProps={{ target: overlayContainer ?? undefined }}
      transitionProps={{ transition: 'fade', duration: 160, exitDuration: 0 }}
      classNames={{
        inner: 'reader-sheet-inset',
        content: cn(
          'reader-panel flex max-h-[min(42rem,calc(100svh-1.5rem))] w-full flex-col overflow-hidden rounded-2xl border p-0 sm:max-h-[min(78svh,42rem)] sm:max-w-[calc(100vw-2rem)]',
          widthClassName,
        ),
      }}
      styles={{
        content: {
          ...panelThemeVars,
          flex: '0 1 auto',
          height: 'auto',
          background: 'var(--reader-panel-bg)',
          borderColor: surface.border,
          color: surface.fg,
          boxShadow: 'var(--paper-shadow-floating)',
        },
      }}
    >
      <Drawer.Overlay className="reader-sheet-overlay" blur={0} />
      <Drawer.Content ref={contentRef} data-reader-interactive="true" {...contentDataAttributes}>
        <div className="reader-sheet-layout min-h-0 flex-1 flex-col" onKeyDown={onContentKeyDown}>
          <div className={cn('dialog-inset shrink-0 py-3', headerClassName)}>
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                  <Drawer.Title
                    className="dialog-title"
                    style={{ color: surface.fg }}
                  >
                    {title}
                  </Drawer.Title>
                  {titleAddon}
                </div>
                {srDescription ? <p className="sr-only">{srDescription}</p> : null}
                {subtitle}
              </div>

              <div className="flex shrink-0 items-center gap-1">
                {headerActions}
                <ActionIcon
                  type="button"
                  variant="subtle"
                  size={44}
                  radius="md"
                  onClick={onClose}
                  className="reader-panel-icon"
                  aria-label={closeLabel}
                  title="关闭"
                >
                  <X className="h-4 w-4" strokeWidth={1.6} aria-hidden="true" />
                </ActionIcon>
              </div>
            </div>
            {headerExtra}
          </div>

          {children}
        </div>
      </Drawer.Content>
    </Drawer.Root>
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
