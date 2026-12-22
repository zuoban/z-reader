import { useCallback, useSyncExternalStore } from 'react';
import {
  getAppearanceSnapshot,
  getServerAppearanceSnapshot,
  getSystemDark,
  setStoredAppearance,
  subscribeAppearance,
  subscribeSystemDark,
  type Appearance,
} from '@/lib/appearance';
import { getThemeSettings, updateThemeSettings } from '@/lib/theme-settings';
import { useShelfTheme } from '@/hooks/useShelfTheme';

/** Appearance of the app chrome (not the reader). Falls back to the legacy preset until chosen. */
export function useAppearance() {
  const stored = useSyncExternalStore(
    subscribeAppearance,
    getAppearanceSnapshot,
    getServerAppearanceSnapshot
  );
  const systemDark = useSyncExternalStore(subscribeSystemDark, getSystemDark, () => false);
  const { isDark: legacyDark } = useShelfTheme();

  const appearance: Appearance =
    stored === 'unset' ? (legacyDark ? 'dark' : 'light') : stored;
  const isDark =
    stored === 'unset' ? legacyDark : stored === 'dark' || (stored === 'system' && systemDark);

  const setAppearance = useCallback((next: Appearance) => {
    setStoredAppearance(next);
    const nextDark = next === 'dark' || (next === 'system' && getSystemDark());
    // Keep the neutral white / night reading themes aligned; sepia and green stay as chosen.
    const { preset } = getThemeSettings();
    if (preset === 'light' || preset === 'dark') {
      updateThemeSettings((current) => ({ ...current, preset: nextDark ? 'dark' : 'light' }));
    }
  }, []);

  const toggleAppearance = useCallback(() => {
    setAppearance(isDark ? 'light' : 'dark');
  }, [isDark, setAppearance]);

  return { appearance, isDark, setAppearance, toggleAppearance };
}
