---
name: Z Reader
description: A calm personal library on a cool-neutral base with one indigo accent, a shared UI primitive layer, and an immersive reader with four reading papers.
colors:
  background: "#f8f9fb"
  foreground: "#111827"
  card: "#ffffff"
  primary: "#4338ca"
  primary-hover: "#3730a3"
  primary-foreground: "#ffffff"
  primary-soft: "color-mix(primary 9% in card)"
  accent: "#eef2ff"
  accent-foreground: "#3730a3"
  muted-foreground: "#525c6a"
  border: "#e2e5ea"
  input: "#cbd1da"
  destructive: "#b91c1c"
  success: "#15803d"
  warning: "#a16207"
  dark-background: "#111317"
  dark-foreground: "#f1f3f6"
  dark-card: "#191c22"
  dark-primary: "#818cf8"
  dark-primary-foreground: "#0f1117"
  dark-accent: "#222742"
  dark-muted-foreground: "#a0a8b5"
  dark-border: "#2b303a"
  dark-input: "#434b59"
  dark-destructive: "#f87171"
  paper-sepia: "#f3ead7"
  paper-green: "#e6ede1"
rounded:
  control: "10px"
  card: "14px"
  sheet: "20px"
  pill: "999px"
spacing:
  control-height: "40px"
  control-touch-size: "44px"
  page-gutter-mobile: "16px"
  page-gutter-desktop: "32px"
typography:
  scale: "12 / 14 / 16 / 18 / 20 / 24 / 30 px"
  ui: "system sans-serif"
  reading: "reader font packs (serif by default)"
components:
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.primary-foreground}"
    rounded: "{rounded.control}"
  chip-selected:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.primary-foreground}"
    rounded: "{rounded.pill}"
---

## Overview

Z Reader puts the library and the text first. The shelf header carries only the logo, global search, the upload action and an account menu. The reader starts immersive: the book fills the screen and the chrome appears on demand. The landing page demonstrates reading with a switchable excerpt.

## Colors

The app chrome uses a cool-neutral base with a single indigo accent and semantic red, green and amber for danger, success and warning. Surfaces are layered: page, card, raised (menus and floating bars). Runtime values live in `frontend/src/app/styles/theme.css`; reading papers live in `frontend/src/lib/reader-theme-presets.ts`.

Appearance (follow system, light, dark) is chosen from the shelf account menu and applies to the shelf, sign-in, landing and dialogs. Reading papers (white, sepia, green, night) are a separate choice that only affects the reader. The reader toolbar, sheets and status bar derive their colors from the active paper through CSS variables.

## Typography

Controls, metadata and dialogs use the system sans stack on a seven-step scale (12, 14, 16, 18, 20, 24, 30 px). Serif faces appear only in book text and in a few large landing headings. Use tabular numerals for progress and counts.

## Layout

Align the masthead and content with the shared 72rem width. The shelf has two layers: a header (logo, search, upload, account menu) and a body with category chips followed by a secondary row for sort, grid/list view and library management. Categories scroll horizontally on narrow screens. Batch selection shows a floating action bar at the bottom.

Dialogs are centered cards on desktop and bottom sheets on phones. In the reader, table of contents, search, bookmarks, preferences and read-aloud share one sheet: a right-hand drawer from 48rem up and a bottom sheet below that. The preferences preview stays pinned to the bottom of the sheet.

Show import progress and results above the shelf. Keep failure details visible until dismissed.

## Elevation & Depth

Use fine borders for fields and cards, and reserve shadows for overlays: `shadow-1` for small controls, `shadow-2` for hovered cards and menus, `shadow-3` for dialogs, sheets and toasts. Book covers use a narrow spine and a soft shadow; books without artwork use one of three deterministic fallback layouts.

Motion is brief (120 to 260 ms) and always respects reduced motion. Honor `prefers-contrast` with stronger borders and focus outlines.

## Components

Shared primitives live in `frontend/src/components/ui`: `Button` (primary, secondary, soft, ghost, danger), `IconButton`, `Input` and `Field`, `Card`, `Chip` and `Segmented`, and `Badge`. Business components compose these and do not set colors or radii themselves. Use Mantine only for heavy interactions such as modals, drawers and menus.

Interactive targets are at least 44px on touch screens and 40px on desktop, with a visible focus outline. Controls that sit side by side, such as the upload button and the account menu, share one height, radius and border weight.

The reader toolbar hides once a book is ready, stays visible while a sheet is open, and remembers the last choice. Click the middle of the page, press `H`, use the footer toggle, or move the pointer to the top edge on desktop to bring it back. Keep keyboard focus on the footer toggle as the toolbar changes state. While read-aloud runs, a floating mini player offers pause, stop and expand.
