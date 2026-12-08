import { useSyncExternalStore } from 'react';
import {
  getDefaultThemeSettings,
  getThemeSettings,
  subscribeThemeSettings,
  updateThemeSettings,
} from '@/lib/theme-settings';

function getPreset() {
  return getThemeSettings().preset;
}

function getDefaultPreset() {
  return getDefaultThemeSettings().preset;
}

function toggleTheme() {
  updateThemeSettings((settings) => ({
    ...settings,
    preset: settings.preset === 'dark' ? 'light' : 'dark',
  }));
}

export function useShelfTheme() {
  const preset = useSyncExternalStore(subscribeThemeSettings, getPreset, getDefaultPreset);
  return { preset, isDark: preset === 'dark', toggleTheme };
}
