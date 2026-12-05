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
  /* 净白 — warm neutral paper with terracotta accent (aligned with app shell) */
  light: {
    bg: "#f7f6f2",
    fg: "#23211e",
    link: "#8e4934",
    cardBg: "#fffefa",
    cardBorder: "#e2ded6",
    buttonBg: "#ece9e2",
    mutedText: "#68635b",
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
  /* 夜读 — calm warm graphite night (aligned with app shell dark mode) */
  dark: {
    bg: "#171614",
    fg: "#eeeae2",
    link: "#e4a186",
    cardBg: "#1f1e1b",
    cardBorder: "#302e2b",
    buttonBg: "#292825",
    mutedText: "#a09d95",
  },
};
