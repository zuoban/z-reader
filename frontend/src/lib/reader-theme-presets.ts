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
  /* 净白 — white paper, aligned with the light app theme */
  light: {
    bg: "#fafafa",
    fg: "#171717",
    link: "#202020",
    cardBg: "#ffffff",
    cardBorder: "#dadada",
    buttonBg: "#eaeaea",
    mutedText: "#606060",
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
  /* 夜读 — graphite, aligned with the dark app theme */
  dark: {
    bg: "#171717",
    fg: "#eeeeee",
    link: "#e4e4e4",
    cardBg: "#222222",
    cardBorder: "#404040",
    buttonBg: "#323232",
    mutedText: "#b3b3b3",
  },
};
