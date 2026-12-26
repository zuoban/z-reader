import { t } from '@/locales';
import type { ReactNode } from 'react';
import { Modal } from '@mantine/core';
import { withMantine } from './MantineAppProvider';
import '@/app/styles/mantine-modal.css';
import '@/app/styles/dialog.css';
import { X } from 'lucide-react';
import { IconButton } from '@/components/ui/IconButton';
import { useComposingEscapeGuard } from '@/hooks/useComposingEscapeGuard';
import { cn } from '@/lib/utils';

const ModalRoot = withMantine(Modal.Root);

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
  closeLabel = t('关闭'),
  contentClassName,
  children,
}: AppModalProps) {
  useComposingEscapeGuard(open);

  return (
    <ModalRoot
      opened={open}
      onClose={onClose}
      size={size}
      zIndex={zIndex}
      returnFocus={returnFocus}
      closeOnClickOutside={!closeDisabled}
      closeOnEscape={closeOnEscape}
      classNames={{
        inner: 'ui-dialog-inner',
        content: cn(
          'ui-dialog-content app-dialog-shell p-0',
          contentClassName ?? 'max-h-[min(82svh,34rem)]'
        ),
      }}
    >
      <Modal.Overlay backgroundOpacity={0.4} blur={0} />
      <Modal.Content>
        <div className="ui-dialog-header">
          <div className="min-w-0 pt-1">
            <Modal.Title className="ui-dialog-title">{title}</Modal.Title>
            {subtitle ? (
              <p className={cn('ui-dialog-subtitle', subtitleClassName)}>{subtitle}</p>
            ) : null}
          </div>
          <IconButton
            label={closeLabel}
            title={t('关闭 (Esc)')}
            disabled={closeDisabled}
            onClick={onClose}
            icon={<X className="size-4" aria-hidden="true" />}
          />
        </div>

        {children}
      </Modal.Content>
    </ModalRoot>
  );
}
