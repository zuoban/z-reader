import type { CSSProperties, KeyboardEvent } from "react";
import type { ThemeColors } from "@/hooks/useReaderTheme";

export function withOpacity(color: string | undefined, opacity: number) {
  if (!color) return "";
  if (!color.startsWith("#")) return color;

  const normalized =
    color.length === 4
      ? `#${color[1]}${color[1]}${color[2]}${color[2]}${color[3]}${color[3]}`
      : color;

  const hexOpacity = Math.round(Math.min(Math.max(opacity, 0), 1) * 255)
    .toString(16)
    .padStart(2, "0");

  return `${normalized}${hexOpacity}`;
}

export function getModernReaderSurface(uiScheme: ThemeColors) {
  return {
    fg: uiScheme.fg,
    // Keep secondary labels near WCAG AA on paper/card surfaces (avoid over-fading).
    muted: withOpacity(uiScheme.mutedText, 0.96),
    border: withOpacity(uiScheme.cardBorder, 0.72),
    hairline: withOpacity(uiScheme.cardBorder, 0.52),
  };
}

export function getReaderPanelThemeVars(uiScheme: ThemeColors): CSSProperties {
  const surface = getModernReaderSurface(uiScheme);

  return {
    "--reader-panel-bg": uiScheme.cardBg,
    "--reader-panel-fg": surface.fg,
    "--reader-panel-muted": surface.muted,
    "--reader-panel-border": surface.border,
    "--reader-panel-rule": surface.hairline,
    "--reader-panel-hover": uiScheme.buttonBg,
    "--reader-panel-accent": uiScheme.link,
    "--reader-panel-danger": uiScheme.fg,
    "--reader-panel-warning": uiScheme.fg,
  } as CSSProperties;
}

export interface RovingListKeyOptions {
  requireActiveItem?: boolean;
  onArrowUpFromFirst?: () => void;
  stopPropagation?: boolean;
}

export function handleRovingListKeyDown(
  event: KeyboardEvent<HTMLElement>,
  container: HTMLElement | null,
  options: RovingListKeyOptions = {},
): boolean {
  if (
    event.key !== "ArrowDown" &&
    event.key !== "ArrowUp" &&
    event.key !== "Home" &&
    event.key !== "End"
  ) {
    return false;
  }

  const items = Array.from(
    container?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? [],
  );
  if (items.length === 0) return false;

  const activeIndex = items.findIndex((item) => item === document.activeElement);
  if (options.requireActiveItem && activeIndex === -1) return false;

  event.preventDefault();
  if (options.stopPropagation) {
    event.stopPropagation();
  }

  if (event.key === "Home") {
    items[0]?.focus();
    return true;
  }
  if (event.key === "End") {
    items[items.length - 1]?.focus();
    return true;
  }
  if (event.key === "ArrowUp" && activeIndex === 0 && options.onArrowUpFromFirst) {
    options.onArrowUpFromFirst();
    return true;
  }

  const delta = event.key === "ArrowDown" ? 1 : -1;
  const nextIndex =
    activeIndex === -1
      ? delta > 0
        ? 0
        : items.length - 1
      : (activeIndex + delta + items.length) % items.length;
  items[nextIndex]?.focus();
  return true;
}
