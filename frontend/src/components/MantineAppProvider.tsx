import { useContext, type ComponentType, type ReactNode } from 'react';
import { MantineContext, MantineProvider, type MantineColorSchemeManager } from '@mantine/core';
import '@/app/styles/mantine.css';
import { useEffectiveDark } from '@/components/ThemeProvider';
import {
  mantineCssVariablesResolver,
  mantineTheme,
} from '@/lib/mantine-theme';

// Mantine reads the initial DOM scheme before applying the forced scheme.
const colorSchemeManager: MantineColorSchemeManager = {
  get: (fallback) => {
    if (typeof document === 'undefined') return fallback;
    return document.documentElement.classList.contains('dark') ? 'dark' : 'light';
  },
  set: () => {},
  subscribe: () => {},
  unsubscribe: () => {},
  clear: () => {},
};

// Mount theme context with the lazy overlay, sharing an existing provider for nested dialogs.
export function withMantine<Props extends object>(Component: ComponentType<Props>) {
  return function ThemedOverlay(props: Props) {
    const parent = useContext(MantineContext);
    const overlay = <Component {...props} />;
    return parent ? overlay : <MantineAppProvider>{overlay}</MantineAppProvider>;
  };
}

export function MantineAppProvider({ children }: { children: ReactNode }) {
  const isDark = useEffectiveDark();

  return (
    <MantineProvider
      theme={mantineTheme}
      cssVariablesResolver={mantineCssVariablesResolver}
      colorSchemeManager={colorSchemeManager}
      forceColorScheme={isDark ? 'dark' : 'light'}
    >
      {children}
    </MantineProvider>
  );
}
