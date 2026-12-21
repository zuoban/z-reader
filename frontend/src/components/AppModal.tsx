import type { ReactNode } from 'react';
import { ActionIcon, Modal } from '@mantine/core';
import '@/app/styles/mantine-buttons.css';
import '@/app/styles/mantine-modal.css';
import { X } from 'lucide-react';
import { useComposingEscapeGuard } from '@/hooks/useComposingEscapeGuard';
import { cn } from '@/lib/utils';

export interface AppModalProps {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  subtitle?: ReactNode;
  subtitleClassName?: string;
  size?: number;
  zIndex?: number;
  returnFocus?: boolean;
  closeDisabled?: boolean;
  closeOnEscape?: boolean;
  closeLabel?: string;
  contentClassName?: string;
  children: ReactNode;
}

export function AppModal({
  open,
  onClose,
  title,
  subtitle,
  subtitleClassName,
  size = 440,
  zIndex,
  returnFocus,
  closeDisabled = false,
  closeOnEscape = !closeDisabled,
  closeLabel = '关闭',
  contentClassName,
  children,
}: AppModalProps) {
  useComposingEscapeGuard(open);

  return (
    <Modal.Root
      opened={open}
      onClose={onClose}
      size={size}
      zIndex={zIndex}
      returnFocus={returnFocus}
      closeOnClickOutside={!closeDisabled}
      closeOnEscape={closeOnEscape}
      classNames={{
        inner:
          'pl-[max(0.75rem,env(safe-area-inset-left,0px))] pr-[max(0.75rem,env(safe-area-inset-right,0px))] pt-[max(0.75rem,env(safe-area-inset-top,0px))] pb-[max(0.75rem,env(safe-area-inset-bottom,0px))]',
        content: cn(
          'app-dialog-shell flex flex-col overflow-hidden overscroll-contain rounded-2xl border p-0',
          contentClassName ?? 'max-h-[min(82svh,34rem)]',
        ),
      }}
    >
      <Modal.Overlay backgroundOpacity={0.38} blur={0} />
      <Modal.Content>
        <div className="dialog-inset flex shrink-0 items-center justify-between gap-3 border-b border-border py-3">
          <div className="min-w-0">
            <Modal.Title className="dialog-title text-foreground">{title}</Modal.Title>
            {subtitle ? (
              <p
                className={cn('mt-1 break-words text-xs leading-5 text-muted-foreground', subtitleClassName)}
              >
                {subtitle}
              </p>
            ) : null}
          </div>
          <ActionIcon
            variant="subtle"
            color="gray"
            size={44}
            radius="md"
            disabled={closeDisabled}
            onClick={onClose}
            className="dialog-close-btn"
            aria-label={closeLabel}
            title="关闭 (Esc)"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </ActionIcon>
        </div>

        {children}
      </Modal.Content>
    </Modal.Root>
  );
}
