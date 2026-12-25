import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';

export function useShelfActionMenu() {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const fromEnd = useRef(false);

  function close(restoreFocus: boolean) {
    setOpen(false);
    if (restoreFocus) triggerRef.current?.focus({ preventScroll: true });
  }

  function items() {
    return Array.from(menuRef.current?.querySelectorAll<HTMLElement>(
      '[role^="menuitem"]:not(:disabled)',
    ) ?? []);
  }

  useEffect(() => {
    if (!open) return;
    const menu = menuRef.current;
    if (menu && menu.getBoundingClientRect().bottom > window.innerHeight) {
      menu.scrollIntoView({ block: 'nearest' });
    }
    const options = items();
    const initial = fromEnd.current ? options.at(-1) :
      options.find(item => item.getAttribute('aria-checked') === 'true') ?? options[0];
    initial?.focus();

    function dismiss(event: PointerEvent) {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    }
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [open]);

  function handleMenuKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close(true);
      return;
    }
    if (event.key === 'Tab') {
      close(false);
      return;
    }
    const options = items();
    const index = options.indexOf(document.activeElement as HTMLElement);
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        (options[index + 1] ?? options[0])?.focus();
        break;
      case 'ArrowUp':
        event.preventDefault();
        options.at(index - 1)?.focus();
        break;
      case 'Home':
        event.preventDefault();
        options[0]?.focus();
        break;
      case 'End':
        event.preventDefault();
        options.at(-1)?.focus();
        break;
    }
  }

  return {
    open, close, rootRef,
    triggerProps: {
      ref: triggerRef,
      'aria-haspopup': 'menu' as const,
      'aria-expanded': open,
      'aria-controls': open ? menuId : undefined,
      onClick: () => {
        fromEnd.current = false;
        setOpen(current => !current);
      },
      onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => {
        if (!open && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
          event.preventDefault();
          fromEnd.current = event.key === 'ArrowUp';
          setOpen(true);
        }
      },
    },
    menuProps: { ref: menuRef, id: menuId, role: 'menu', onKeyDown: handleMenuKeyDown },
  };
}
