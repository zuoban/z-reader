package bookrender

import (
	"crypto/sha256"
	"maps"
	"sync/atomic"
)

const maxMemoizedStylesheetBytes = 128 * 1024

type stylesheetMemoEntry struct {
	sourceHash [sha256.Size]byte
	depth      int
	css        string
}

// A memo holds at most 4 MiB of cleaned stylesheets and no archive handles.
type stylesheetMemo struct {
	entries [32]atomic.Pointer[stylesheetMemoEntry]
}

func (m *stylesheetMemo) sanitizeLinked(
	raw, basePath string, opts SanitizeOptions, visited map[string]bool, depth int,
) string {
	if opts.epubCSSCache != nil && opts.epubVersionTag != "" && basePath != "" &&
		raw != "" && len(raw) <= maxMemoizedStylesheetBytes {
		if cached, ok := opts.epubCSSCache.getCleanCSS(opts.epubVersionTag, basePath, depth, visited); ok {
			return cached
		}
		before := maps.Clone(visited)
		canCache := true
		load := opts.LoadStylesheet
		if load != nil {
			opts.LoadStylesheet = func(base, href string) (string, string, bool) {
				cssText, resolvedBase, ok := load(base, href)
				if ok && before[resolvedBase] {
					canCache = false
				}
				return cssText, resolvedBase, ok
			}
		}
		css := SanitizeStylesheet(raw, basePath, opts, visited, depth)
		if canCache && len(css) <= maxMemoizedStylesheetBytes {
			var imports []string
			for k, v := range visited {
				if v && !before[k] {
					imports = append(imports, k)
				}
			}
			opts.epubCSSCache.putCleanCSS(opts.epubVersionTag, basePath, depth, css, imports)
		}
		return css
	}

	if m == nil || opts.LoadStylesheet == nil || opts.ResolveResource == nil ||
		raw == "" || len(raw) > maxMemoizedStylesheetBytes {
		return SanitizeStylesheet(raw, basePath, opts, visited, depth)
	}

	hash := sha256.Sum256([]byte(raw))
	slot := &m.entries[(int(hash[0])+depth)%len(m.entries)]
	if entry := slot.Load(); entry != nil && entry.sourceHash == hash && entry.depth == depth {
		return entry.css
	}

	// Relative resources and imports depend on the archive, and imports also
	// update the chapter's visited set. Reuse only results that need neither.
	usesArchive := false
	load := opts.LoadStylesheet
	opts.LoadStylesheet = func(base, href string) (string, string, bool) {
		usesArchive = true
		return load(base, href)
	}
	resolve := opts.ResolveResource
	opts.ResolveResource = func(base, href string) string {
		usesArchive = true
		return resolve(base, href)
	}
	css := SanitizeStylesheet(raw, basePath, opts, visited, depth)
	if !usesArchive && len(css) <= maxMemoizedStylesheetBytes {
		slot.Store(&stylesheetMemoEntry{sourceHash: hash, depth: depth, css: css})
	}
	return css
}
