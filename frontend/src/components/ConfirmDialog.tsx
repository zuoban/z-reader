import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Modal } from '@mantine/core';
import { withMantine } from './MantineAppProvider';
import '@/app/styles/mantine-modal.css';
import '@/app/styles/dialog.css';
import { Button } from '@/components/ui/Button';
import { t } from '@/locales';

const ModalRoot = withMantine(Modal.Root);

interface ConfirmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: string;
  confirmLabel: string;
  confirmVariant?: 'destructive' | 'default';
  confirmDisabled?: boolean;
  loading?: boolean;
  onConfirm: () => void | Promise<void>;
}

export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  confirmVariant = 'destructive',
  confirmDisabled = false,
  loading = false,
  onConfirm,
}: ConfirmDialogProps) {
  const descriptionId = useId();
  const contentNodeRef = useRef<HTMLElement | null>(null);
  const mountedRef = useRef(true);
  const [isSubmitting, setIsSubmitting] = useState(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const isBusy = loading || isSubmitting;
  const isDestructive = confirmVariant === 'destructive';

  const applyAlertDialogAttributes = useCallback(
    (node: HTMLElement | null) => {
      if (!node) return;
      node.setAttribute('role', 'alertdialog');
      node.setAttribute('aria-describedby', descriptionId);
    },
    [descriptionId]
  );

  const handleContentRef = useCallback(
    (node: HTMLElement | null) => {
      contentNodeRef.current = node;
      applyAlertDialogAttributes(node);
    },
    [applyAlertDialogAttributes]
  );

  useLayoutEffect(() => {
    if (!open) return;
    applyAlertDialogAttributes(contentNodeRef.current);
  }, [open, applyAlertDialogAttributes, confirmDisabled, isBusy, title, description]);

  const handleClose = useCallback(() => {
    if (isBusy) return;
    onOpenChange(false);
  }, [isBusy, onOpenChange]);

  const handleConfirmClick = useCallback(async () => {
    if (confirmDisabled || isBusy) return;
    const result = onConfirm();
    if (result && typeof (result as Promise<void>).then === 'function') {
      setIsSubmitting(true);
      try {
        await result;
      } finally {
        if (mountedRef.current) {
          setIsSubmitting(false);
        }
      }
    }
  }, [confirmDisabled, isBusy, onConfirm]);

  return (
    <ModalRoot
      opened={open}
      onClose={handleClose}
      centered
      size={360}
      padding={0}
      zIndex={95}
      closeOnClickOutside={!isBusy}
      closeOnEscape={!isBusy}
      transitionProps={{ duration: 160, transition: 'fade' }}
      classNames={{
        inner: 'ui-dialog-inner',
        content: 'ui-dialog-content ui-dialog-alert app-dialog-shell p-5 text-sm outline-none sm:p-6',
      }}
    >
      <Modal.Overlay backgroundOpacity={0.42} blur={0} />
      <Modal.Content ref={handleContentRef}>
        <Modal.Title className="ui-dialog-title">{title}</Modal.Title>
        <p id={descriptionId} className="mt-2 break-words text-sm leading-6 text-muted-foreground">
          {description}
        </p>
        <div className="mt-6 grid grid-cols-2 gap-2">
          <Button
            variant="secondary"
            size="lg"
            data-autofocus={isDestructive ? true : undefined}
            onClick={handleClose}
            disabled={isBusy}
          >
            {t('取消')}
          </Button>
          <Button
            variant={isDestructive ? 'danger' : 'primary'}
            size="lg"
            loading={isBusy}
            onClick={() => void handleConfirmClick()}
            disabled={confirmDisabled || isBusy}
          >
            {confirmLabel}
          </Button>
        </div>
      </Modal.Content>
    </ModalRoot>
  );
}
