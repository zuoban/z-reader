import { useMemo } from 'react';
import { Link as RouterLink, useNavigate, type LinkProps } from 'react-router';
import { loadHome, loadLogin, loadReader, loadShelf } from '@/app/route-loaders';

function prefetch(path: string) {
  const load = path === '/' ? loadHome : path === '/login' ? loadLogin
    : path === '/shelf' ? loadShelf : path.startsWith('/read/') ? loadReader : undefined;
  // Navigation also imports the chunk. A speculative request may fail offline.
  void load?.().catch(() => {});
}

export function useAppNavigation() {
  const navigate = useNavigate();
  return useMemo(() => ({
    push: (path: string, state?: unknown) => { void navigate(path, { state }); },
    back: () => { void navigate(-1); },
    replace: (path: string, state?: unknown) => { void navigate(path, { replace: true, state }); },
    prefetch,
  }), [navigate]);
}

type AppLinkProps = Omit<LinkProps, 'to'> & { href: string };

export function AppLink({ href, onFocus, onPointerEnter, ...props }: AppLinkProps) {
  return (
    <RouterLink
      {...props}
      to={href}
      onFocus={event => { onFocus?.(event); prefetch(href); }}
      onPointerEnter={event => { onPointerEnter?.(event); prefetch(href); }}
    />
  );
}
