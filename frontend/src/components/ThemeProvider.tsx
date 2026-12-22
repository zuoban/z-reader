import { createContext, useContext, useEffect, type ReactNode } from 'react';
import { useInRouterContext, useLocation } from 'react-router';
import { useAppearance } from '@/hooks/useAppearance';
import { useShelfTheme } from '@/hooks/useShelfTheme';
import {
  applyThemeColor,
  themeColorForAppMode,
} from '@/lib/theme-color';

const EffectiveDarkContext = createContext<boolean | null>(null);

/** Whether the document is currently dark: reader route follows the reading theme. */
export function useEffectiveDark() {
  const provided = useContext(EffectiveDarkContext);
  const { isDark } = useShelfTheme();
  return provided ?? isDark;
}

function ThemeEffect({ readerRoute, children }: { readerRoute: boolean; children: ReactNode }) {
  const { isDark: readerDark, preset } = useShelfTheme();
  const { isDark: appDark } = useAppearance();
  const isDark = readerRoute ? readerDark : appDark;

  useEffect(() => {
    const root = document.documentElement;
    const scheme = isDark ? 'dark' : 'light';
    root.classList.toggle('dark', isDark);
    root.dataset.readerPreset = preset;
    root.dataset.mantineColorScheme = scheme;
    root.style.colorScheme = scheme;
    applyThemeColor(themeColorForAppMode(isDark));
  }, [isDark, preset]);

  return <EffectiveDarkContext.Provider value={isDark}>{children}</EffectiveDarkContext.Provider>;
}

function RouterThemeEffect({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  return <ThemeEffect readerRoute={pathname.startsWith('/read/')}>{children}</ThemeEffect>;
}

export function ThemeProvider({ children }: { children: ReactNode }) {
  const inRouter = useInRouterContext();
  return inRouter ? (
    <RouterThemeEffect>{children}</RouterThemeEffect>
  ) : (
    <ThemeEffect readerRoute={false}>{children}</ThemeEffect>
  );
}
