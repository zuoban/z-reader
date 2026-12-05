---
name: Z Reader
description: Warm paper, graphite, and pine for a personal reading library.
colors:
  background: "#f5f5ee"
  foreground: "#222822"
  card: "#fffef9"
  primary: "#285744"
  primary-hover: "#1d4535"
  primary-foreground: "#fffef9"
  accent: "#e2ebdf"
  accent-foreground: "#285744"
  muted-foreground: "#60675e"
  border: "#d9ded2"
  input: "#838e80"
  destructive: "#ab342e"
  dark-background: "#191d1b"
  dark-foreground: "#edf0e7"
  dark-card: "#222825"
  dark-primary: "#a9ccad"
  dark-primary-foreground: "#182b21"
  dark-accent: "#2f4035"
  dark-accent-foreground: "#b7d8ba"
  dark-muted-foreground: "#adb7ab"
  dark-border: "#3a453c"
  dark-input: "#738175"
  dark-destructive: "#f19a92"
rounded:
  control: "8px"
  panel: "16px"
spacing:
  control-touch-size: "44px"
  surface-gutter-mobile: "20px"
  surface-gutter-desktop: "32px"
components:
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.primary-foreground}"
    rounded: "{rounded.control}"
  filter-selected:
    textColor: "{colors.primary}"
    borderBottom: "2px solid {colors.primary}"
---

## Overview

Z Reader puts the library and the text first. The landing page demonstrates reading with a switchable excerpt. The library places search and sorting beside the continuation action on desktop and above it on narrow screens. The reader keeps navigation and preferences close to the book.

## Colors

Use the pine accent for primary actions, reading progress, and selection. Use the field border to distinguish inputs from their surroundings. Keep sepia and moss as distinct reading papers. The light and dark papers share the app palette. Runtime colors live in `frontend/src/app/styles/theme.css` and `frontend/src/lib/reader-theme-presets.ts`.

## Typography

Use the app sans stack for controls and application headings. Use serif for book and chapter text, the landing title, and the reading preview. Use tabular numerals for progress and book counts.

## Layout

Align the masthead and content with the shared 72rem width on the entry pages and library. Keep the two-column cover grid on narrow screens. Give categories the flexible space in the filter row, with the organization menu at the end. On narrow screens the categories scroll horizontally. The reading-preference tabs and paper choices stay visible at the top of the panel.

## Elevation & Depth

Use fine borders for fields and the book preview and a subtle fill for the single-line continuation action. Reserve the floating shadow for overlays such as menus and the batch-action bar in the light theme.

## Components

Use a filled button to enter the library and add the first book. Use an outlined upload button in the library heading. Underline the selected example book, library category, and preference tab. Each paper choice shows the color it applies. Give buttons and fields a visible focus outline. Keep the paper and example-book controls in the landing preview labelled with their pressed state.
