import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { Menu as MantineMenu } from '@mantine/core';

type MenuComponent = typeof MantineMenu;

let cachedMenu: MenuComponent | null = null;
let menuPromise: Promise<MenuComponent> | null = null;

export function loadShelfMenu(): Promise<MenuComponent> {
  if (cachedMenu) return Promise.resolve(cachedMenu);
  if (!menuPromise) {
    menuPromise = import('./ShelfMenu')
      .then((mod) => {
        cachedMenu = mod.Menu;
        return cachedMenu;
      })
      .catch((err) => {
        menuPromise = null;
        throw err;
      });
  }
  return menuPromise;
}

export function preloadShelfMenu(): void {
  void loadShelfMenu().catch(() => {});
}

export function useLazyShelfMenu() {
  // A cached module must not mount a provider for every newly visible book card.
  const [MenuComponent, setMenuComponent] = useState<MenuComponent | null>(null);
  const [opened, setOpened] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const ensureLoaded = useCallback(() => {
    if (MenuComponent) return;
    if (cachedMenu) {
      setMenuComponent(() => cachedMenu);
      return;
    }
    void loadShelfMenu()
      .then((loaded) => {
        if (mountedRef.current) {
          setMenuComponent(() => loaded);
        }
      })
      .catch(() => {
        if (mountedRef.current) {
          setOpened(false);
        }
      });
  }, [MenuComponent]);

  const openLazyMenu = useCallback(() => {
    setOpened(true);
    ensureLoaded();
  }, [ensureLoaded]);

  const handleLazyKeyDown = useCallback(
    (event: KeyboardEvent<HTMLButtonElement>) => {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        event.stopPropagation();
        openLazyMenu();
      }
    },
    [openLazyMenu],
  );

  useEffect(() => {
    if (MenuComponent || !opened) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') setOpened(false);
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && triggerRef.current?.contains(target)) return;
      setOpened(false);
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('pointerdown', onPointerDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('pointerdown', onPointerDown);
    };
  }, [MenuComponent, opened]);

  useEffect(() => {
    if (!MenuComponent || !opened) return;
    if (document.activeElement === document.body) {
      triggerRef.current?.focus({ preventScroll: true });
    }
  }, [MenuComponent, opened]);

  return {
    MenuComponent,
    opened,
    setOpened,
    triggerRef,
    openLazyMenu,
    handleLazyKeyDown,
    preloadShelfMenu,
  };
}
