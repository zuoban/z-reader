---
name: Z Reader
description: White paper and graphite for a personal reading library.
colors:
  background: "#fafafa"
  foreground: "#171717"
  card: "#ffffff"
  primary: "#202020"
  primary-hover: "#383838"
  primary-foreground: "#ffffff"
  accent: "#e8e8e8"
  accent-foreground: "#202020"
  muted-foreground: "#606060"
  border: "#dadada"
  input: "#858585"
  destructive: "#262626"
  dark-background: "#171717"
  dark-foreground: "#eeeeee"
  dark-card: "#222222"
  dark-primary: "#e4e4e4"
  dark-primary-foreground: "#171717"
  dark-accent: "#343434"
  dark-accent-foreground: "#eeeeee"
  dark-muted-foreground: "#b3b3b3"
  dark-border: "#404040"
  dark-input: "#828282"
  dark-destructive: "#e4e4e4"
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

Z Reader puts the library and the text first. The landing page demonstrates reading with a switchable excerpt. The library places the continuation action between the title row and category filters. The reader keeps navigation and preferences close to the book.

## Colors

Use contrasting ink for primary actions, reading progress, and selection. Use the field border to distinguish inputs from their surroundings. Keep sepia and moss as distinct reading papers. The light and dark papers share the app palette. Runtime colors live in `frontend/src/app/styles/theme.css` and `frontend/src/lib/reader-theme-presets.ts`.

## Typography

Use the app sans stack for controls and application headings. Use serif for book and chapter text, the landing title, and the reading preview. Use tabular numerals for progress and book counts.

## Layout

Align the masthead and content with the shared 72rem width on the entry pages and library. Keep the two-column cover grid on narrow screens. Give categories the flexible space in the filter row, with the labeled library actions menu at the end. On narrow screens the categories scroll horizontally. In reading preferences, keep the tabs above the scrollable settings and the preview below them.

Show book import progress and results above the shelf. Distinguish newly added books, duplicates, and file failures. Keep failure details visible until dismissed and retry only recoverable files.

On short landscape screens, place the chapter list beside the reading progress and chapter controls. Keep the search summary near its results and make the jump and return controls large enough for touch.

Keep bookmark search and sorting above the list. Put export and copy in the bookmark header menu. In the note editor, give the text its own scroll area and keep save and cancel within reach.

Keep the read-aloud playback controls and status visible while its preferences scroll. Label the playback actions and leave recovery available in the panel when playback fails to start.

## Elevation & Depth

Use fine borders for fields and the book preview and a subtle fill for the continuation action. Show the book title with numeric and linear progress. Reserve the floating shadow for overlays such as menus and the batch-action bar in the light theme.

## Components

Use a filled button to enter the library and add the first book. Use an outlined upload button in the library heading. Underline the selected example book, library category, and preference tab. Each paper choice shows the color it applies. Give buttons and fields a visible focus outline. Keep the paper and example-book controls in the landing preview labelled with their pressed state.

The reader footer uses up and down chevrons to indicate whether the action will reveal or hide the toolbar. Keep keyboard focus on the footer toggle as the toolbar changes state.
