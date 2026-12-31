# Changelog

All notable changes to Z Reader are documented in this file.

The project follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and [Semantic Versioning](https://semver.org/spec/v2.0.0.html). Official releases
use annotated Git tags in the form `vMAJOR.MINOR.PATCH`.

## [Unreleased]

## [0.12.0] - 2026-12-31

### Added

- Dedicated full-screen read-aloud listening view for EPUB, MOBI and AZW3 books,
  replacing the legacy narration drawer while keeping reading progress, bookmarks and
  chapter jumps synchronized. Desktop displays an open-spread console alongside a live
  tap-to-jump chapter transcript; mobile switches between the cover console and
  full-screen transcript with a compact transport dock, end-of-chapter sleep timer,
  MediaSession cover artwork, keyboard shortcuts and `/read/:id?mode=listen` entry.
- Pause and resume verified local offline book downloads without discarding completed
  chapters.

### Changed

- Speed up server rendering, storage and HTTP delivery with an in-memory render hot
  cache, faster KF8/PDF decoding, batched bbolt writes, skipped no-op startup fsyncs,
  h2c/gzip/in-memory SPA asset serving and shared cross-book search text scans.
- Streamline shelf loading, book opening, mobile reader controls and first-chunk
  narration preparation while eliminating shelf progress waterfalls and skeleton flashes.
- Skip verified unchanged files in automatic NAS imports after restarts and tighten
  runtime memory bounds.

### Fixed

- Harden WebSocket/MSE gapless speech streaming with ManagedMediaSource support,
  stalled-audio recovery and isolated stream cancellation.
- Stabilize reflow/paged rendering, immediate chapter filter clearing, navigation,
  selection, shelf scroll restoration and cache freshness when book content changes.

### Upgrade notes

**Stop the service and back up both `/app/data` and `/app/uploads` before upgrading.**
Start `ghcr.io/zuoban/z-reader:v0.12.0` with the same volumes. Wait for `/readyz`,
refresh open tabs and check a saved reading position.

Upgrading from v0.11.0 does not change the database schema (schema 14). Upgrading
directly from v0.10.0 runs the schema 12 to 14 migration on first start; rolling back
to v0.10.0 requires restoring both pre-upgrade volumes. See the
[upgrade and rollback guide](https://github.com/zuoban/z-reader/blob/v0.12.0/docs/operations-runbook.md#升级与回滚).

## [0.11.0] - 2026-12-29

### Added

- Cross-book search can reuse indexes after a restart. The indexes share the existing
  render cache size limit and rebuild on demand after eviction.
- The library remembers duplicate NAS imports across restarts and uses an index for
  reading status and favorite filters.

### Changed

- Show books sooner on slow connections by loading the grid in parallel, sharing
  cover downloads and giving visible covers priority. Returning from a book opens
  the rows around the saved position without briefly showing the top of the library.
- Load the opening chapter alongside reader startup. Reuse resources when reading
  large EPUB, MOBI, AZW3, PDF and CBZ files. Rapid PDF page turns skip text requests
  for intermediate pages that never appear.

### Fixed

- Prevent stalled cover downloads, incomplete layout in long chapters and lingering
  narration preloads after cancellation.
- Include newly extracted PDF text in search results and recover the saved position
  when a search result points to an unreadable chapter.
- Cache the public app files needed to open the library offline after installation.

### Upgrade notes

**Stop the service and back up both `/app/data` and `/app/uploads` before upgrading.**
Start `ghcr.io/zuoban/z-reader:v0.11.0` with the same volumes. The first start upgrades
v0.10.0 databases from schema 12 to 14. Large libraries may take longer to start while
indexes are built. Wait for `/readyz`, refresh open tabs and check a saved reading position.

To roll back, stop the service and restore both pre-upgrade volumes before starting
v0.10.0. It cannot open the upgraded database. See the
[upgrade and rollback guide](https://github.com/zuoban/z-reader/blob/v0.11.0/docs/operations-runbook.md#升级与回滚).

### Known limitations

- The first search after a cache miss can still require scanning book contents.
- Sharing bandwidth across visible covers can delay the first individual cover even
  when the entire row finishes sooner. PDF page latency can vary during concurrent searches.

## [0.10.0] - 2026-12-29

### Added

- Import books automatically from a read-only NAS directory. Set `IMPORT_DIR` to enable
  scanning. Files must stay unchanged across two scans, five minutes apart by default.
  The importer uses the same validation and duplicate detection as browser uploads.
  See [NAS setup](https://github.com/zuoban/z-reader/blob/v0.10.0/docs/nas.md).
- Switch between Simplified Chinese and English on the home page, at sign-in or in the library.
  The reader uses the same language and loads English translations on demand.
- Try six original EPUB, PDF and CBZ samples in the [browser demo](https://zuoban.github.io/z-reader/).
- Use `make doctor`, `make setup`, `make test-e2e` and `make docker-smoke` for local checks.

### Fixed

- Wait for directory scans and pending renders to finish before closing library files
  during shutdown, including renders whose readers have already disconnected.

### Upgrade notes

To upgrade from v0.9.0, stop the service and copy both `/app/data` and `/app/uploads`.
Start `ghcr.io/zuoban/z-reader:v0.10.0` with the same volumes. Refresh open tabs, check
`/readyz` and confirm that a book opens at its saved position. Automatic import stays
off unless you set `IMPORT_DIR`. To roll back, stop the service, restore both copies and
restart v0.9.0 with its previous configuration. See the
[upgrade and rollback guide](https://github.com/zuoban/z-reader/blob/v0.10.0/docs/operations-runbook.md#升级与回滚).

### Known limitations

- Imports use additional space in `/app/uploads`. Removing a source file leaves the
  library copy in place. Remove the source first to prevent reimport after a restart.
- The demo disables uploads, book deletion and external narration. Progress and annotations
  stay in the current tab and reset when the session ends or on the next visit after UTC midnight.

## [0.9.0] - 2026-12-26

### Added

- View the latest verified backup timestamp and failure category in the shelf menu.
- Check which service processes narration before starting playback. Clear speech audio
  and timing data from this browser and the server, or set `TTS_ENABLED=false`.
- Monitor rendering, search, cache use, progress conflicts, task queues, reader opens and first playback in Grafana and Prometheus.
- Track reader readiness, sampled interaction latency and long tasks in Grafana when metrics are enabled.
- Replicate verified snapshots to a mounted backup volume and run isolated restore drills with JSON recovery times.
- Show per-file upload progress, failure details and an automatic countdown when uploads are rate limited.
- Connect OPDS 1.2 clients from the shelf menu to browse, search and download original books.
- Read CBZ comics in natural page order with zoom, page bookmarks, synced progress and offline reading.
- Save books, chapters or PDF pages for offline reading. Manage local copies and sync
  pending progress from the shelf after reconnecting.
- Track active reading time by day and book, organize series and tags, and search
  across books with direct links to matching passages.
- Added favorites, reading status controls and shelf filters that work with search and categories.
- Added per-book reading history on this browser and multiple steps back after a jump.
- Added colored highlights, underlines and notes for selectable text. Open saved passages
  from bookmarks or include them in a Markdown export.

### Changed

- Load dialogs, notifications and image gestures on demand and skip virtualization for small libraries.
- Fetch reading progress alongside the book manifest and reuse recently opened chapters when the book version and access are unchanged.
- Open library management actions without loading an extra menu module and restore focus on Escape.
- Prepare audio output when the narration panel opens and wait for playback before highlighting text.
- Restore deep shelf positions from a short-lived tab cache and refresh visible books on demand.
- Mount only nearby PDF and CBZ pages during scrolling and skip irrelevant sections on repeated searches.
- Metadata refresh fills gaps by default. Readers can also refresh automatically extracted
  fields or explicitly replace edited metadata and covers.
- Batch metadata refresh now returns a background job. Check its progress from the shelf,
  cancel unfinished work or retry failed books. Interrupted jobs resume on server restart.

### Fixed

- Store automatic Docker backups on the persistent data volume. Using the example
  environment file now preserves the image's writable paths and built-in web interface.
- Reserve the Docker `latest` alias for stable tags. Verify published digests and both
  Linux architectures before creating a GitHub Release from this changelog.
- Opening a book before its saved position loads no longer replaces that position with
  the first page. Progress saves use the version seen by the current reader even when
  browser storage is blocked. Conflicts keep both positions available for a decision.

### Upgrade notes

Upgrade directly from v0.7.0 to `ghcr.io/zuoban/z-reader:v0.9.0`. The v0.8.0 tag
did not produce a published image. Stop the old service and copy both data and uploads
volumes before starting the new version. Keep both copies for rollback. Review older
environment files and remove native overrides for `DB_PATH`, `UPLOAD_DIR`, `BACKUP_DIR`,
`TTS_CACHE_DIR`, `RENDER_CACHE_DIR` and `FRONTEND_DIR` when using the image defaults.
Refresh open tabs after upgrading. Check `/readyz`, open a book and confirm the latest
verified snapshot in the shelf menu. See the [upgrade and rollback guide](https://github.com/zuoban/z-reader/blob/v0.9.0/docs/operations-runbook.md#升级与回滚).

### Known limitations

- The library and its password are shared. OPDS clients download originals and manage
  their own progress. Offline copies are browser-specific.
- Speech synthesis is enabled by default and sends passages to the configured provider.
  Set `TTS_ENABLED=false` before startup to disable it. Image-only CBZ pages lack text narration.

## [0.8.0] - 2026-12-23

### Added

- Started the reader in immersive mode: once a book is ready the top toolbar hides,
  stays visible while the table of contents, search, bookmarks, settings or read-aloud
  sheets are open, and remembers your last choice. A one-time hint explains how to bring
  it back (click the middle of the page, press `H`, or move the pointer to the top edge
  on desktop).
- Added an app appearance setting (follow system, light, dark) in the shelf account
  menu, separate from the reading papers (white, sepia, green, night) that now only
  affect the reader. Existing theme choices keep working until an appearance is chosen.
- Added WebSocket/REST streaming TTS synthesis with pooled idle connections, TLS
  session reuse, background connection warmup (`POST /api/tts/warmup`), zero-copy disk
  cache streaming, and live word/sentence boundary metadata (`/api/tts/boundaries`) with
  instant in-chunk sentence seeking and pitch-preserving local `playbackRate` changes
  (no re-synthesis for `0.75×–2.0×`).
- Added continuous single-`MediaSource` gapless MP3 playback (`TTSGaplessSession`) that
  concatenates consecutive chunks onto one `HTMLAudioElement` with mid-stream ID3v2
  stripping, rolling buffer eviction, quota recovery, and cross-chunk sentence seeking
  (keeping the direct `<audio>` fallback on non-MSE browsers such as iOS Safari).

### Changed

- Aligned the shelf header upload and account controls to one height, radius and border
  weight, and pinned the desktop reading-preferences preview to the bottom of the drawer.
- Replaced the legacy `.app-primary-link`, `.app-secondary-link`, `.app-field` and
  `.paper-panel` styles with the shared `Button` and `Card` primitives, including the
  error boundary screen.
- Refreshed `DESIGN.md` to describe the current indigo design tokens, UI primitives and
  immersive reader.
- Switched TTS read-aloud highlights in reflow books to a `2px` rounded accent underline
  (`--zr-tts-underline`) with `prefers-contrast: more` overrides and same-line rect
  merging while keeping filled box highlights for search-jump range locators.
- Switched default TTS audio output to `audio-16khz-32kbitrate-mono-mp3`, dropped
  synthetic punctuation `<break>` injection, added a zero-DOM plain SSML serializer,
  stepped chunk sizing (`12s → 30s → 90s`), capped background preload concurrency to `1`
  while streaming, promoted in-flight preloads directly to live streaming on MSE
  browsers, and tightened live boundary polling to `400/800/1500/2500ms`.
- Tightened route asset budgets, removed dead CSS rules, and synced operations and
  performance documentation (including live streaming TTS baselines).

### Security

- Removed `unsafe-inline` from script CSP by moving initial theme bootstrapping into
  the external `frontend/public/theme-init.js` script.

### Fixed

- Fixed dialogs that open as bottom sheets on phones (such as category management)
  overflowing the viewport edges.
- Kept the shelf sort and view controls mounted while a search or filter reloads, so open
  menus no longer close unexpectedly.
- Merged rapid sort, search and category changes made before the router commits instead of
  overwriting the previous change.
- Stopped the reader toolbar from reappearing right after it is hidden with the keyboard
  while the pointer rests in the top edge, and improved text contrast of the author line on
  generated covers.
- Fixed TTS preload stalls, paired boundary cache cleanup, warmup coalescing, idle
  WebSocket closing on graceful shutdown, client Cache Storage steady-state scans,
  buffered-range seeking during streaming, and adaptive preload thresholds using
  `effectiveDuration`.
- Resolved reader regressions across TTS lifecycle, PDF toolbar, image zoom, and Pretext
  pagination/scroll layout; preserved failed category edits and stabilized auth/cover
  caching on the shelf.
- Prevented panics, file races, and cache/sanitizer bugs in `bookrender`, and hardened
  rate limits, PDF metadata scans, fsync durability, and TTS service error handling in
  the backend.
- Formatted `backend/services/tts_ws.go` and `backend/handlers/tts.go` with `gofmt`.

### Upgrade notes

- The v0.8.0 release checks failed before image publication. Use the v0.9.0 upgrade steps above.
- Readers now open with the toolbar hidden by default. Click the middle of the page or
  press `H` once to keep it visible; the choice is remembered per browser.
- Default TTS output format changed to `audio-16khz-32kbitrate-mono-mp3`. Previously
  cached 48 kbps disk entries remain harmlessly until LRU eviction or TTL expiry.
- To roll back, restore the previous image and configuration. If data
  compatibility is uncertain, restore the verified backup to empty directories
  first. See the [upgrade and rollback guide](https://github.com/zuoban/z-reader/blob/v0.8.0/docs/operations-runbook.md#升级与回滚).

## [0.7.0] - 2026-12-22

### Added

- Introduced a shared design-token, UI primitive (`Button`, `IconButton`, `Badge`,
  `Card`, `Chip`, `Input`), and appearance layer with unified dialogs and toasts,
  rebuilding the landing, sign-in, not-found, bookshelf, and reader interfaces on a
  clean cool-neutral light/dark palette with indigo accents, system color-scheme
  default, updated brand icons, and paper-harmonized sepia/green reader chrome.
- Redesigned the bookshelf header, toolbar, category chips, user menu, search
  controls (`/` shortcut), batch action bar, asymmetric spine book cards with three
  deterministic fallback cover layouts and hover/focus action menus, and a compact
  desktop resume banner.
- Redesigned the reader chrome with unified bottom/side sheets, a floating TTS mini
  player, direct mobile typography settings (`Aa`), desktop toolbar dividers,
  bookmarked state indicators, a draggable status-bar progress scrubber, desktop
  edge navigation controls, and refined chapter transitions, zoom controls, and
  reduced-motion fallbacks.

### Changed

- Removed legacy ink-wash WebP backgrounds and display font subsets, converted
  route stylesheets to pure CSS without duplicate `@property` declarations, and
  split `entry`, `landing`, `auth`, and `app-surfaces` CSS below route budgets.
- Significantly cut first-screen JS/CSS payloads across routes by lazy-splitting
  shelf menus, reader stages, search, and editorial font packs, replacing
  first-screen Mantine buttons with native `<button>` elements, and deferring
  `mantine-buttons.css` to on-demand dialogs and drawers.
- Enabled versioned browser caching for book covers (`cache: 'default'` with
  `?v=` cache busting while keeping `private, no-cache` when `ACCESS_PASSWORD`
  is set) and avoided loading 208–275 KiB reader font packs on unauthenticated,
  offline, error, or unopened PDF views.
- Accelerated cold and warm reading across EPUB, MOBI, AZW3, and PDF: split
  section/search cache JSON, memoized warm cache validation, EPUB package/ZIP
  offsets, and book-scoped sanitized CSS (including `@import` chains), pooled
  EPUB `flate` readers, combined PDF upload manifest and cover generation into a
  single PDFium session, and optimized `sanitize.go`, `mobi.go`, `pdf.go`,
  `tts-batch.ts`, `tts/ssml.ts`, `reflowStage.ts`, `pagedStage.ts`, and
  Pretext `text-wrap: pretty` early-exit paths.

### Upgrade notes

- Verify a current backup, keep `/app/data` and `/app/uploads` mounted, and
  upgrade to `ghcr.io/zuoban/z-reader:v0.7.0`. Refresh open browser tabs so the
  updated service worker and CSS/JS bundles take effect.
- To roll back, restore the previous image and configuration. If data
  compatibility is uncertain, restore the verified backup to empty directories
  first. See the [upgrade and rollback guide](https://github.com/zuoban/z-reader/blob/v0.7.0/docs/operations-runbook.md#升级与回滚).

## [0.6.1] - 2026-12-18

### Security

- Verify the library password with salted Argon2id and always mark session
  cookies `Secure`.
- Reject oversized resource and navigation indexes in MOBI and AZW3 books
  before converting them to prevent integer overflow.
- Decode local cover images before displaying a preview in the book editor
  to prevent script injection.
- Treat book text as plain text when retrying read-aloud requests so it cannot
  change the speech markup.

### Upgrade notes

- If you set `ACCESS_PASSWORD`, use HTTPS to sign in from another device,
  including on a LAN. On the host, use `http://localhost:8080` or HTTPS.
- Verify a current backup, keep `/app/data` and `/app/uploads` mounted, and
  upgrade to `ghcr.io/zuoban/z-reader:v0.6.1`. Refresh open browser tabs.
- To roll back, restore the previous image and configuration. If data
  compatibility is uncertain, restore the verified backup to empty directories
  first. See the [upgrade and rollback guide](https://github.com/zuoban/z-reader/blob/v0.6.1/docs/operations-runbook.md#升级与回滚).

## [0.6.0] - 2026-12-18

### Added

- Search the bookshelf, sort books and filter by reading status again. Category
  counts update as you browse. You can also reparse metadata from the shelf.
- Download the original file from a book's menu. The download endpoint
  (`GET /api/books/:id/file?download=1`) preserves UTF-8 filenames.
- Generate a cover from the first page when uploading or reparsing a PDF that
  has no embedded cover.
- Filter read-aloud voices by language and hear a sample in the selected language.
- Review import results and retry individual files that failed to upload.

### Changed

- The home page, sign-in screen and bookshelf now feature day and night ink
  landscapes. Books without cover art get illustrated covers. The home page
  preview keeps its controls in place as you switch books and respects reduced motion.
- Automatic backups now default to every 12 hours to leave recovery time within
  the 24-hour target. Explicit intervals, including 0 to disable, are unchanged.
- Reduced initial downloads by using WOFF2 fonts, simplifying sign-in and loading
  reader panels and font packs on demand. Browsers can reuse unchanged HTML.
- Reduced work when changing font size, starting read-aloud playback, searching
  PDFs, opening EPUB and MOBI chapters, and backing up unchanged book files.

### Fixed

- Returning from a book restores shelf filters, search, sort, and the visible
  books in both grid and list views. Filtered shelf URLs can also be reopened.
- Failed backups retry after 5 minutes, doubling up to 1 hour, instead of
  waiting a full cycle. A verified backup resets the retry delay even if
  removing expired copies fails.
- Slow uploads can continue while data is moving. You can cancel a batch from
  the import panel and choose when to retry interrupted files.
- Leaving the reader saves the last pending position locally before syncing.
  Retrying the same update from the same device no longer causes a conflict.
- Improved read-aloud playback across chapter boundaries and skipped code blocks.
- Fixed right-to-left paging, keyboard navigation and focus, PDF text alignment,
  image zoom, MOBI chapter links and bookmark retries after load errors.
- Offline navigation to `/shelf` now opens the cached app shell. Opening new
  books, chapters or pages still requires a connection to the server.
- Fixed storage error handling, stale temporary file cleanup, Prometheus metric
  grouping and the related alert and dashboard queries.

### Security

- Hardened the EPUB/MOBI CSS sanitizer against malformed/quoted URL escapes and
  bounded MOBI `HUFF`/`CDIC`/`INDX` parser allocations.
- Added panic recovery in `singleflight.DoContext`, IPv6 `/64` buckets plus a
  global login rate limiter, stricter release CORS/`X-Forwarded-Proto`/CSP headers,
  bounded startup/shutdown sequencing, and PDFium WebAssembly memory limits
  with per-operation deadlines and active `Kill()` cancellation.
- Updated Go to 1.26.12 and `golang.org/x/net` to 0.65.0. These updates address
  excessive CPU and memory use in HTTP and multipart processing and incorrect
  HTTPS proxy connection reuse (`GO-2026-7037`, `GO-2026-7039`, `GO-2026-7049`,
  `GO-2026-7051` and `GO-2026-7052`).
- Updated Vite to 8.3.8 to fix remote code execution in network-exposed
  development servers ([CVE-2026-140097](https://github.com/advisories/GHSA-p4f5-76q4-ffq7)).
  Updated `semver` to 6.3.2 and 7.8.6 to fix a denial of service in version
  range parsing ([CVE-2026-137201](https://github.com/advisories/GHSA-rfgr-cjwv-66j6)).

### Upgrade notes

- Verify a current backup and keep both `/app/data` and `/app/uploads` mounted
  when upgrading to `ghcr.io/zuoban/z-reader:v0.6.0`. Refresh open browser tabs.
- To generate covers for existing PDFs, reparse their metadata from the shelf.
- For source builds, use Go 1.26.12 or later with the latest security patches.
  If you run the development server, run `npm ci` in `frontend` and restart Vite.
- For rollback, use the previous image and configuration. If data compatibility
  is uncertain, restore the verified backup to empty directories first. See the
  [upgrade and rollback guide](https://github.com/zuoban/z-reader/blob/v0.6.0/docs/operations-runbook.md#升级与回滚).

## [0.5.1] - 2026-12-06

### Changed

- Adopt a monochrome theme and simplify the bookshelf, reader toolbar, and
  dialogs. Find Upload in the library heading and use the category bar to browse
  categories. The shelf search, sort, and reading status controls were removed.
- Keep large bookshelves responsive by rendering the rows near the viewport.
- Speed up chapter opening and in-book search by reusing EPUB validation and
  sanitized stylesheets and reducing render cache decoding. Reduce the work
  needed to find the current PDF page and start read-aloud playback.

### Fixed

- Preserve overlapping content when turning screens in scroll mode. Reach the
  chapter boundary before moving to the next chapter, and scroll through tall
  PDF pages a screen at a time.
- Keep cover-upload guidance visible in dialogs and link the bookshelf brand
  logo back to the home page.
- Handle concurrent backup restores that create the same uploads parent.

### Upgrade notes

- Preserve `/app/data` and `/app/uploads` when replacing the container. Existing
  libraries use the same storage layout. Refresh open browser tabs after upgrading.
- See the [upgrade and rollback guide](https://github.com/zuoban/z-reader/blob/v0.5.1/docs/operations-runbook.md#升级与回滚).

## [0.4.0] - 2026-12-04

### Added

- Render EPUB, MOBI, and AZW3 chapters on demand on the server. PDF opens with
  rendered pages and a searchable text layer, with reflow available for PDFs
  with extractable text. The reader fetches chapters or pages as needed.
- Improve reading of technical books with syntax-highlighted code blocks and
  horizontal scrolling for long lines.

### Changed

- Serve the React and Vite frontend and API from one Go process. The container
  serves both on port `8080`.
- Simplify the bookshelf and reader. Reading status is a dropdown that combines
  with search and categories. The mobile toolbar opens the table of contents
  directly, and the first preferences tab includes paper tone, font size, and
  reading mode.
- Improve ebook reflow with Pretext and reduce the work done during in-book
  search and PDF navigation.

### Fixed

- Restore saved reading locations, including legacy EPUB progress, and show
  edited book metadata when reopening a book.
- Retry failed book opens and jumps in place. Restore keyboard focus after
  closing a reader panel and improve read-aloud startup.
- Resume interrupted backup restores and keep library data intact when running
  `make clean`.

### Upgrade notes

- Verify a current backup and preserve your existing `/app/data` and
  `/app/uploads` mounts. The image no longer includes Caddy. Compose now binds
  the Go service to `127.0.0.1:8080` by default. For public access, configure an
  external HTTPS reverse proxy with the Go service as its upstream. See the
  [upgrade and rollback guide](https://github.com/zuoban/z-reader/blob/v0.4.0/docs/operations-runbook.md#升级与回滚).
- Refresh open tabs after upgrading so browsers load the new frontend assets.
  The reader can replay locally saved progress after reconnecting. Opening new
  chapters and pages requires a connection to the server.

## [0.3.0] - 2026-11-27

### Added

- Support pure-Go PDF, MOBI, and AZW3 metadata and cover extraction on upload and
  reparse.
- Redesign the landing page with an interactive reader desk preview, add an
  interactive clothbound book showcase on `/login`, provide a light/dark theme
  toggle across landing, `/login`, and `/404`, and introduce a branded 404 page.
- Add shelf productivity upgrades: persistent grid/list view toggle, reading
  status quick filters (`在读`/`未读`/`已读完`) with live category counts, a book
  metadata editor dialog supporting drag-and-drop and clipboard (`Ctrl/⌘+V`)
  cover replacement, header quick-resume pill and mobile menu entry, circular
  scroll-progress back-to-top button, finished-book cover seal, and end-of-shelf
  colophon.
- Add reader navigation and annotation upgrades: universal jump-back pill and TOC
  jump-back percentage, desktop edge page-turn buttons, quick paper preset
  switcher and font size stepper, keyboard shortcuts (`P`, `[`, `]`, `H`, `M`,
  `F3`/`Shift+F3`) with transient HUD feedback, TOC hierarchy guides, chapter
  steppers, progress milestones, and Enter jump, in-book search match stepping,
  sticky section headers, and recent history, plus bookmark keyword search,
  sorting, notes filter, inline note editing, and Enter jump.
- Add TTS and offline polish: live playback state indicators, clickable `1×`
  speed reset badge, available Chinese voice count badge, reader offline-saved
  indicator, proportional offline storage share bars, and quick search filter for
  cached offline books.

### Changed

- Elevate site-wide Modern Study surfaces with frosted-glass modals/drawers,
  paper-blended reader chrome, refined EPUB typography, typography and
  page-measure presets, and responsive mobile shelf/reader layouts.
- Overhaul frontend performance: enforce route-scoped CSS and first-screen
  JS/CSS budgets, lazy-load font packs, TTS runtime, and non-offline dialogs,
  speed up reader startup with auth caching and foliate preloading, and memoize
  virtual shelf rows.
- Overhaul backend storage and asset pipelines: modularize book storage and TTS
  cache, perform incremental search gram updates and single-pass summary
  rebuilds, add cover ETag caching, move TTS disk caching off the hot path, and
  reuse buffers across EPUB and backup workflows.

### Fixed

- Harden backend security headers, CORS/gzip/`sendfile` handling, session cache
  revocation, graceful shutdown draining, and Docker/Caddy proxy setup.
- Stabilize cover blob LRU lifecycles, virtual grid paging, service worker
  offline fallback guards, multi-touch swipe filtering, image zoom gestures,
  Mantine flex/menu truncation, and bundled offline reader sheets.
- Suppress benign `ResizeObserver loop completed with undelivered notifications.`
  browser noise and fix invalid `<p><div>` nesting in empty states.

### Upgrade notes

- Refresh open browser tabs after upgrading so the updated `z-reader-v0.3.0`
  service worker and static assets take effect.

## [0.2.0] - 2026-11-24

### Breaking Changes

- Replace multi-user account registration and per-user libraries with a single
  shared personal library protected by an optional `ACCESS_PASSWORD`. Existing
  books, bookmarks, and reading progress are merged into the shared library on
  upgrade. Set `ACCESS_PASSWORD` before upgrading if authentication is required.

### Added

- Support Azure Speech and custom SSML TTS providers alongside the existing
  speech synthesis flow, with URL-safe JWT decoding and format-matched audio
  response headers.
- Add offline reading management, a reader keyboard shortcuts dialog, and
  conflict-safe offline progress replay.
- Add unified local development startup via `make dev` for running frontend and
  backend together.

### Changed

- Migrate frontend UI components to Mantine v9 and refresh the full-site Modern
  Study design with a warm paper-and-terracotta palette and redesigned hardcover
  bookmark Z Reader logo.
- Refine shelf and reader ergonomics: consolidate header actions into a settings
  menu, polish book cards and upload buttons across desktop/mobile/empty states,
  soften the reader toolbar and status bar into paper-blended chrome, and center
  modal dialogs (category manager, offline books, keyboard shortcuts).
- Refactor backend storage and book handlers by domain, harden the async book
  processing queue, and deduplicate unchanged upload backups while skipping
  redundant startup backups.
- Upgrade Next.js to 16.4.6, bump Go to 1.26.11, and harden container runtime
  ownership, CSP headers, and CI workflows.

### Fixed

- Parse EPUB metadata and covers reliably via `container.xml` and merge
  concurrent metadata/cover updates without clobbering fields.
- Preserve files referenced by online backup snapshots, enforce strict `Bearer`
  prefix checks, honor `X-Forwarded-Proto` only from trusted proxies, and
  restrict service worker caching to same-origin OK responses while skipping
  `/shelf` routes.
- Recover the current TTS passage after browser audio decode failures, offer
  search retry on failure, keep reader toolbar actions visible with long titles,
  leave paging keys to focused controls, and keep book action menus at a fixed
  width.

### Upgrade notes

- **Authentication change**: If your deployment requires login, set
  `ACCESS_PASSWORD` before starting `v0.2.0` (an empty `ACCESS_PASSWORD` allows
  direct access to the library). Back up your `data` and `uploads` volumes
  before upgrading from `v0.1.x` so you can roll back if needed.
- Refresh open browser tabs after upgrading so the updated `z-reader-v0.2.0`
  service worker and static assets take effect.

## [0.1.5] - 2026-10-20

### Fixed

- Keep sentence navigation responsive while future speech requests are pending;
  navigate original sentences and reload expired history using exact EPUB CFIs.
- Split long passages into duration-bounded chunks without losing text, word
  positions, formatting, or resumable offsets. Avoid repeating pronunciation
  overrides when an oversized phoneme or alias must be split.
- Preserve the current audio and playback position when changing highlight mode,
  and ignore settings updates that do not change a value.
- Distinguish cancellation, timeout, permission, invalid SSML, and provider
  failures. Retry temporary failures with cancellable backoff, honor Retry-After
  from background prefetch, and retain failed chunks for manual recovery.
- Apply a single 55-second backend queue/endpoint/synthesis deadline, preserve
  independent cancellation for shared work, and sanitize public provider errors.
- Keep Stop available while preparing speech, reject stale asynchronous playback,
  and coordinate voice previews with narration to prevent overlapping audio.
- Read numeric body content while excluding semantic page markers and non-content.
  Avoid artificial pauses inside decimals, versions, abbreviations, and URLs,
  including tokens split across inline formatting.
- Prefer current provider voice metadata over fallback data, clear unsupported
  styles on voice changes, and release preview requests, timers, and audio URLs.

### Changed

- Estimate word timing using spoken length and punctuation, calibrate buffering
  from decoded audio duration, and coalesce progress writes with lifecycle flushes.
- Bound retained text and avoid repeatedly parsing or copying entire long passages
  when preparing a short first chunk or skipping a sentence.

### Added

- Privacy-filtered local first-audio, chunk-gap, buffer, retry, and recovery
  diagnostics; backend cache/result counters and queue/synthesis histograms.
- An opt-in real-provider measurement script, isolated sample results, and
  regression coverage for cancellation, CFI slicing, pronunciation, and previews.

### Upgrade notes and limitations

- No database migration or new speech-service configuration is required. Preserve
  data and uploads volumes, and refresh open readers for the matching frontend and
  Foliate assets. Existing saved settings and sessions remain usable.
- Word highlighting remains an estimate because the current provider returns MP3
  without word-boundary timestamps. Operating-system process termination and
  device-specific background restrictions still require real-device acceptance.
- The isolated two-sample provider measurement observed 2555.2 ms to first browser
  playback and a 27 ms inter-chunk gap. It is a single sample, not a latency SLA.
- Roll back to v0.1.4 with the same persistent volumes. See the
  [background reading guide](docs/tts-background-playback.md) for diagnostics.

## [0.1.4] - 2026-10-19

### Changed

- Unify the landing page, login, library, and reader controls around a modern
  study theme with paper-white surfaces, forest-green accents, and clearer type.
- Refine light and dark palettes, responsive layouts, shared library previews,
  and interaction states for reading on phones, tablets, and desktops.
- Refresh all 23 Linux and macOS visual baselines and extend responsive layout
  coverage for mixed book-title lengths and lazy-loaded reader controls.
- Match Linux snapshot generation to the pinned Ubuntu 24.04 amd64 CI runner.

### Fixed

- Keep book cards in the same shelf row equal in height, with aligned reading
  progress and footer actions while preserving cover proportions.
- Align all seven reader action-menu icons and labels before and after the
  read-aloud controls load, using consistent icon sizes and row heights.
- Keep the reader toolbar clear of the reading surface and preserve the initial
  shelf scroll position and browser theme colors.

### Upgrade notes and limitations

- No database migration or new configuration is required. Preserve the existing
  data and uploads volumes, and reload open pages to receive the refreshed UI.
- A real-book reload in the local development in-app browser encountered a
  reading-position initialization timeout. Automated reader tests pass; the cause
  of that browser-specific observation remains unconfirmed.
- Existing mobile background-audio limitations remain unchanged. This UI release
  does not modify the backend, speech pipeline, or vendored reader engine.
- For rollback, deploy v0.1.3 with the same persistent volumes. Follow the
  [operations runbook](docs/operations-runbook.md) if backup restoration is needed.

## [0.1.3] - 2026-10-19

### Changed

- Speed up large libraries with category indexes, adaptive search, batched status
  refreshes, and resumable background backfill of missing content hashes.
- Share resumable book downloads, bound cache writes, load ZIP worker assets on
  demand, and defer reader controls to reduce startup work.
- Improve mobile search, sorting, category management, and batch actions. Keep
  compact reader controls below 1024px and simplify book cards with a working
  reading button.
- Bundle a distinct Chinese calligraphic reading font, share font faces with EPUB
  chapters, and show the selected font size in a compact, collapsible preview.
- Split shared styles by responsibility and expand responsive, visual, and
  production-performance regression coverage.

### Fixed

- Limit status queries to 100 book IDs per request so real UUIDs do not exceed
  HTTP request limits and leave processing-state refreshes stuck on HTTP 431.
- Move keyboard focus into the reader action menu immediately and consume Escape
  when closing it, preventing an unintended return to the shelf.

### Security

- Update the two development-only `brace-expansion` versions to 1.1.21 and 5.0.12,
  addressing the dependency alerts for quadratic-time expansion.

### Upgrade notes and limitations

- Keep persistent data and uploads volumes and verify a backup before upgrading.
  The first startup automatically builds the new library indexes; allow it to
  finish before restarting the service. Missing legacy content hashes are filled
  in the background.
- Reload open readers after upgrading. Saved reading preferences remain usable;
  the existing classic font option now uses the bundled calligraphic face.
- For rollback, deploy v0.1.2 and restore the verified pre-upgrade backup using the
  [operations runbook](docs/operations-runbook.md). Existing mobile background-audio
  limitations remain unchanged.

## [0.1.2] - 2026-10-18

### Fixed

- Preserve SSML language elements when sanitizing speech requests. This fixes a
  v0.1.1 regression where sentence language tags were escaped and spoken aloud.
- Remove language overrides from newly generated speech, retaining their text
  and other speech controls, so monolingual voices also accept the request.
- Refresh the service-worker cache so existing readers receive the updated speech
  builder after upgrading.
- Compile the container backend for the requested target architecture instead of
  forcing amd64, and reject a binary/image architecture mismatch during builds.

### Upgrade notes

- Reload an already open reader after upgrading to discard audio clips that were
  synthesized and buffered before the fix.

## [0.1.1] - 2026-10-18

### Fixed

- Android background speech now reuses a single audio element and replaces its
  source directly, preserving media-session continuity between speech chunks.
- Natural completion, external pauses, explicit pause/stop, and stale synthesis
  responses are handled separately. Recovery checks actual media state and keeps
  the current audio position when possible.
- Speech uses a short initial chunk and longer subsequent chunks with a duration
  based lookahead buffer. Detached chapter text and CFI locations allow background
  continuation without waiting for renderer navigation or layout.
- Lock-screen play resumes idempotently; updating highlights no longer clears or
  repeatedly registers system media controls. Released screen wake locks can be
  acquired again.
- Speech sessions persist the spoken CFI, including in the background. Permission
  failures retain the current content instead of skipping sentences.
- Service-worker cache refreshes the matching Foliate and frontend APIs on upgrade.

### Security

- Update Next.js, image-processing, and affected frontend tooling dependencies to
  patched versions identified by the repository's dependency alerts.
- Update sharp to 0.35.5 and x/net to 0.60.0 to address the image-decoding and
  HTTP/2 vulnerabilities caught by release CI. Build the backend with Go 1.26.9.

### Added

- Opt-in local speech diagnostics and regression tests for background continuation,
  real browser audio decoding, detached chapters, pause/resume, and cancellation.
- Opt-in pprof endpoints on a separate, protected diagnostics listener; disabled by
  default. Existing `/healthz` and `/readyz` routes are unchanged.

### Upgrade notes and limitations

- No database migration or new TTS credentials are required. Keep persistent data
  volumes and reopen/refresh an existing reader after upgrading.
- From-source builds now require Go 1.26.9 or later; the Docker image includes the
  updated backend and needs no host Go installation.
- Android process termination and vendor battery restrictions can still interrupt
  web audio. Word highlighting uses estimated timing within a speech chunk.
- See [mobile background reading](docs/tts-background-playback.md) for diagnostics,
  device acceptance checks, and rollback guidance.

## [0.1.0] - 2026-07-27

First official release for personal and household self-hosting. This tag freezes the
quality baseline built on `main`: reading core, multi-user library, verified backups,
observability assets, and CI gates.

### Added

- Multi-user online reader for EPUB, MOBI, AZW3, and PDF with shelf management,
  categories, progress sync, optional offline book copies, and optional TTS.
- Open registration with per-user libraries and token/session authentication.
- Verified backup create / verify / restore tooling, automated backup loop, and CI
  coverage of the backup → restore → `/readyz` path.
- Low-cardinality Prometheus metrics (`METRICS_ENABLED`), example Grafana dashboard,
  and alert rules for errors, operation latency, TTS queue, backups, and rate limits.
- Container startup smoke test (health, readiness, volume retention) and deployment /
  upgrade / restore runbook with a monthly recovery-drill log.
- Backend library benchmarks (1k / 10k books), HTTP core load test command, and
  documented performance baselines.
- Frontend first-screen JS budget gate, Web Vitals/CLS regression checks, and offline
  shell budget documentation.
- Architecture notes, ADRs, verified support matrix, release checklist, coverage
  baselines, CodeQL, Dependabot, and PR quality gates (unit, E2E, visual, Docker).
- Contributor entry points for `good first issue` and `help wanted`.

### Fixed

- Reader authentication loading visual baseline targets a stable accessible status.
- Security and toolchain dependency hardening for Go, frontend, and vendored assets.
- Reader accessibility and mobile action panel refinements across toolbar, TOC, and TTS.

### Upgrade notes

- Pull or deploy image tag `v0.1.0` / `0.1.0` (or `ghcr.io/zuoban/z-reader:0.1.0`).
- Keep persistent `data/` and `uploads/` volumes across upgrades; do not use
  `docker compose down -v` on production data.
- Before upgrading a live instance: verify the latest backup
  (`go run ./cmd/verify-backup --dir <backup>`), then rebuild/restart Compose.
- Metrics are off by default. Set `METRICS_ENABLED=true` only on a trusted private
  network; do not expose `/metrics` publicly.
- TTS still requires your own speech service configuration; the image does not ship
  third-party credentials.
- Minimum toolchain for from-source builds: Go 1.25+, Node.js 20+.

### Known limitations

- Scope is personal / household self-hosting, not multi-tenant SaaS.
- The seed recovery-drill log entry covers CLI verify+restore; operators should still
  complete a monthly drill that includes `/readyz` and a login check.
- Upload and TTS load-test scenarios are optional and intended for isolated environments only.
- Production Web Vitals baselines are documented for manual capture; CI uses a
  catastrophic LCP ceiling on the dev server plus hard first-screen JS budgets.

[Unreleased]: https://github.com/zuoban/z-reader/compare/v0.9.0...HEAD
[0.9.0]: https://github.com/zuoban/z-reader/releases/tag/v0.9.0
[0.8.0]: https://github.com/zuoban/z-reader/tree/v0.8.0
[0.7.0]: https://github.com/zuoban/z-reader/releases/tag/v0.7.0
[0.6.1]: https://github.com/zuoban/z-reader/releases/tag/v0.6.1
[0.6.0]: https://github.com/zuoban/z-reader/releases/tag/v0.6.0
[0.5.1]: https://github.com/zuoban/z-reader/releases/tag/v0.5.1
[0.4.0]: https://github.com/zuoban/z-reader/releases/tag/v0.4.0
[0.3.0]: https://github.com/zuoban/z-reader/releases/tag/v0.3.0
[0.2.0]: https://github.com/zuoban/z-reader/releases/tag/v0.2.0
[0.1.5]: https://github.com/zuoban/z-reader/releases/tag/v0.1.5
[0.1.4]: https://github.com/zuoban/z-reader/releases/tag/v0.1.4
[0.1.3]: https://github.com/zuoban/z-reader/releases/tag/v0.1.3
[0.1.2]: https://github.com/zuoban/z-reader/releases/tag/v0.1.2
[0.1.1]: https://github.com/zuoban/z-reader/releases/tag/v0.1.1
[0.1.0]: https://github.com/zuoban/z-reader/releases/tag/v0.1.0
