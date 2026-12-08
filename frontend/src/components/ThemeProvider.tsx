import { useEffect, type ReactNode } from 'react';
import { useShelfTheme } from '@/hooks/useShelfTheme';
import {
  applyThemeColor,
  themeColorForAppMode,
} from '@/lib/theme-color';

export function ThemeProvider({ children }: { children: ReactNode }) {
  const { isDark, preset } = useShelfTheme();

  useEffect(() => {
    const root = document.documentElement;
    const scheme = isDark ? 'dark' : 'light';
    root.classList.toggle('dark', isDark);
    root.dataset.readerPreset = preset;
    root.dataset.mantineColorScheme = scheme;
    root.style.colorScheme = scheme;
    applyThemeColor(themeColorForAppMode(isDark));
  }, [isDark, preset]);

  return <>{children}</>;
}
