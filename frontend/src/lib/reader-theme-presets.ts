export type ReaderThemePreset = "light" | "sepia" | "green" | "dark";

export interface ThemeColors {
  bg: string;
  fg: string;
  link: string;
  cardBg: string;
  cardBorder: string;
  buttonBg: string;
  mutedText: string;
}

export const PRESET_STYLES: Record<ReaderThemePreset, ThemeColors> = {
  /* 净白 — white paper, on the app's cool-neutral light palette */
  light: {
    bg: "#f8f9fb",
    fg: "#111827",
    link: "#1f2937",
    cardBg: "#ffffff",
    cardBorder: "#e2e5ea",
    buttonBg: "#eef0f4",
    mutedText: "#525c6a",
  },
  /* 旧书 — classic parchment */
  sepia: {
    bg: "#f3ead7",
    fg: "#3f3124",
    link: "#7a4e2a",
    cardBg: "#f8f1e2",
    cardBorder: "#d8c4a0",
    buttonBg: "#eee0c4",
    mutedText: "#5c4a36",
  },
  /* 苔纸 — soft moss green */
  green: {
    bg: "#e6ede1",
    fg: "#1f2e25",
    link: "#3d6349",
    cardBg: "#eef3e9",
    cardBorder: "#c8d6c3",
    buttonBg: "#d8e3d3",
    mutedText: "#3d4f42",
  },
  /* 夜读 — graphite, on the app's cool-neutral dark palette */
  dark: {
    bg: "#111317",
    fg: "#eceff3",
    link: "#e2e6ec",
    cardBg: "#191c22",
    cardBorder: "#2b303a",
    buttonBg: "#232730",
    mutedText: "#a0a8b5",
  },
};
