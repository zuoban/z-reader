package bookrender

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"z-reader/backend/models"
)

func TestLibrarySearchPDFMissCacheAndLaterHit(t *testing.T) {
	file, err := os.Open(buildTestTwoPagePDF(t))
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	cacheDir := t.TempDir()
	engine := NewEngine(cacheDir, 1<<20)
	defer engine.Close()
	book := &models.Book{ID: "paper", Format: "pdf", ContentHash: "edition-a"}
	search := func(engine *Engine, query string) ([]SearchMatchItem, error) {
		var hits []SearchMatchItem
		err := engine.SearchContentLimited(t.Context(), book, file, query, 5, func(ev ContentSearchEvent) error {
			hits = append(hits, ev.Items...)
			if ev.Type == "done" && (!ev.HasText || ev.Skipped != 0) {
				t.Errorf("misclassified selectable text: %+v", ev)
			}
			return nil
		})
		return hits, err
	}
	if hits, err := search(engine, "missing"); err != nil || len(hits) != 0 {
		t.Fatalf("cold miss: %+v, %v", hits, err)
	}
	// An independent engine with PDFium disabled can reject a different query
	// using only cached plain text, but must never reuse a different edition.
	warm := NewEngine(cacheDir, 1<<20)
	defer warm.Close()
	if err := warm.pdf.Close(); err != nil {
		t.Fatal(err)
	}
	if hits, err := search(warm, "another miss"); err != nil || len(hits) != 0 {
		t.Fatalf("warm miss required PDFium: %+v, %v", hits, err)
	}
	hits, err := search(engine, "BOTTOM")
	if err != nil || len(hits) != 1 || !strings.HasPrefix(hits[0].CFI, "zr:v1:page=1&blk=0&off=") ||
		hits[0].Excerpt.Match != "Bottom" || hits[0].Position != 0.5 {
		t.Fatalf("plain text blocked a later hit: %+v, %v", hits, err)
	}
	if hits, err := search(warm, "Bottom"); err != nil || len(hits) != 1 {
		t.Fatalf("structured hit required PDFium: %+v, %v", hits, err)
	}
	book.ContentHash = "edition-b"
	if hits, err := search(warm, "Bottom"); err == nil || len(hits) != 0 {
		t.Fatalf("reused a different edition: %+v, %v", hits, err)
	}
}

func TestLibrarySearchPDFSummaryYieldsToNewPageText(t *testing.T) {
	file, err := os.Open(buildTestTwoPagePDF(t))
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	cacheDir := t.TempDir()
	book := &models.Book{ID: "paper", Format: "pdf", ContentHash: "edition-a"}
	key, _ := BookCacheKeyForHash(book)
	engine := NewEngine(cacheDir, 1<<20)
	defer engine.Close()
	const query = "joinedword"
	search := func(e *Engine) int {
		t.Helper()
		hits := 0
		err := e.SearchContentLimited(t.Context(), book, file, query, 5, func(ev ContentSearchEvent) error {
			hits += len(ev.Items)
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
		return hits
	}
	if search(engine) != 0 {
		t.Fatal("expected an initial plain-text miss")
	}
	// Rendering can publish structured spans after the first plain-text scan.
	// Emulate a word whose layout differs between those representations.
	page := RenderedPDFPageText{Page: 1, Width: 612, Height: 792,
		Spans: []PDFTextSpan{{Text: query, Width: 80, Height: 12}}}
	if err := engine.cache.WriteJSON(key, pdfTextCacheFilename(1), page); err != nil {
		t.Fatal(err)
	}
	restarted := NewEngine(cacheDir, 1<<20)
	defer restarted.Close()
	if search(restarted) != 1 {
		t.Error("persisted summary masked new structured text")
	}
	if search(engine) != 1 {
		t.Error("in-memory summary masked new structured text")
	}
}

func TestLibrarySearchPDFSyncsExtractedPageTextAndAvoidsRepeatedScans(t *testing.T) {
	const pageCount = 24
	pdfPath := buildTestMultiPagePDF(t, pageCount, "PDFSyncDoc")
	file, err := os.Open(pdfPath)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()

	cacheDir := t.TempDir()
	book := &models.Book{ID: "pdf-sync-perf", Format: "pdf", ContentHash: "pdf-sync-v1"}
	key, _ := BookCacheKeyForHash(book)
	source := testPDFPageSource(t, pdfPath)

	engine := NewEngine(cacheDir, 16<<20)
	// Reuse the process-wide wazero compilation cache so this search-index test
	// doesn't spend ~50s recompiling PDFium WASM under -race into a throwaway dir.
	engine.pdf.compCacheDir = ""
	defer engine.Close()

	searchHits := func(e *Engine, query string) []SearchMatchItem {
		t.Helper()
		var hits []SearchMatchItem
		err := e.SearchContentLimited(t.Context(), book, file, query, 5, func(ev ContentSearchEvent) error {
			hits = append(hits, ev.Items...)
			return nil
		})
		if err != nil {
			t.Fatalf("SearchContentLimited(%q): %v", query, err)
		}
		return hits
	}

	// 1. Cold negative search indexes all 24 pages with plain text.
	if hits := searchHits(engine, "absent-cold-0"); len(hits) != 0 {
		t.Fatalf("expected 0 cold hits, got %+v", hits)
	}
	// Ensure initial async cache eviction settles before checking steady-state counters.
	engine.cache.wg.Wait()
	// One stabilizing negative query if initial eviction finished after search-index.bin write.
	if hits := searchHits(engine, "absent-settle"); len(hits) != 0 {
		t.Fatalf("expected 0 hits, got %+v", hits)
	}

	// 2. Reading pages via GetPDFPageTextJSON and GetPDFPageText immediately syncs
	//    their structured text into both memory and search-index.bin on disk.
	for _, p := range []int{0, 1, 2} {
		if _, _, err := engine.GetPDFPageTextJSON(t.Context(), book, source, p); err != nil {
			t.Fatalf("GetPDFPageTextJSON(%d): %v", p, err)
		}
	}
	if _, _, err := engine.GetPDFPageText(t.Context(), book, source, 3); err != nil {
		t.Fatalf("GetPDFPageText(3): %v", err)
	}

	rawIdx, err := os.ReadFile(filepath.Join(cacheDir, key, searchIndexFilename))
	if err != nil {
		t.Fatalf("read persisted search-index.bin: %v", err)
	}
	decSummary, _, decPresent, decStructured, ok := decodeSearchIndex(key, rawIdx, false)
	if !ok || !decSummary.complete || !decSummary.hasPlain || decPresent != pageCount || decStructured != 4 {
		t.Fatalf("unexpected persisted search-index.bin after page text extraction: ok=%v summary=%+v present=%d structured=%d",
			ok, decSummary, decPresent, decStructured)
	}
	for p := range pageCount {
		wantStructured := p < 4
		if got := decSummary.isStructured(p); got != wantStructured {
			t.Fatalf("isStructured(%d) = %v, want %v", p, got, wantStructured)
		}
	}

	// 3. Repeated negative searches on this partially-read PDF must trigger ZERO
	//    directory scans and ZERO per-page stats.
	dirScansBefore := engine.pdfSearchDirScans.Load()
	pageStatsBefore := engine.pdfSearchPageStats.Load()
	for i := range 5 {
		if hits := searchHits(engine, fmt.Sprintf("absent-repeat-%d", i)); len(hits) != 0 {
			t.Fatalf("unexpected hit on negative query %d: %+v", i, hits)
		}
	}
	if got := engine.pdfSearchDirScans.Load() - dirScansBefore; got != 0 {
		t.Fatalf("repeated negative searches triggered %d dir scans, want 0", got)
	}
	if got := engine.pdfSearchPageStats.Load() - pageStatsBefore; got != 0 {
		t.Fatalf("repeated negative searches triggered %d per-page stats, want 0", got)
	}

	// 4. Positive search matching a single page must not stat all 20 plain pages.
	pageStatsBefore = engine.pdfSearchPageStats.Load()
	dirScansBefore = engine.pdfSearchDirScans.Load()
	hits := searchHits(engine, "Page 16, line 1:")
	if len(hits) != 1 || !strings.HasPrefix(hits[0].CFI, "zr:v1:page=15&") {
		t.Fatalf("expected 1 hit on page 15, got %+v", hits)
	}
	if got := engine.pdfSearchDirScans.Load() - dirScansBefore; got != 0 {
		t.Fatalf("positive search triggered %d dir scans, want 0", got)
	}
	if got := engine.pdfSearchPageStats.Load() - pageStatsBefore; got > 2 {
		t.Fatalf("positive search stat'd %d pages (expected <= 2, not all %d plain pages)", got, pageCount-4)
	}

	// 5. Even when the per-section index is evicted from the 64-book LRU,
	//    GetPDFPageTextJSON still upgrades summary + search-index.bin on disk
	//    without repopulating the per-section LRU or forcing repeated dir scans.
	engine.searchIndexes.purge(book.ID)
	if _, _, err := engine.GetPDFPageTextJSON(t.Context(), book, source, 4); err != nil {
		t.Fatalf("GetPDFPageTextJSON(4) with evicted per-section index: %v", err)
	}
	if engine.searchIndexes.slots != 0 {
		t.Fatalf("GetPDFPageTextJSON should not populate per-section LRU, got slots=%d", engine.searchIndexes.slots)
	}
	dirScansBefore = engine.pdfSearchDirScans.Load()
	pageStatsBefore = engine.pdfSearchPageStats.Load()
	for i := range 3 {
		if hits := searchHits(engine, fmt.Sprintf("absent-post-evict-%d", i)); len(hits) != 0 {
			t.Fatalf("unexpected hit: %+v", hits)
		}
	}
	if got := engine.pdfSearchDirScans.Load() - dirScansBefore; got != 0 {
		t.Fatalf("negative searches after LRU-evicted GetPDFPageTextJSON triggered %d dir scans, want 0", got)
	}
	if got := engine.pdfSearchPageStats.Load() - pageStatsBefore; got != 0 {
		t.Fatalf("negative searches after LRU-evicted GetPDFPageTextJSON triggered %d page stats, want 0", got)
	}

	// 6. Restart with synced search-index.bin: at most 1 initial directory check,
	//    0 per-page stats, and 0 further scans on repeated negative searches (even with PDFium closed).
	restartedSynced := NewEngine(cacheDir, 16<<20)
	defer restartedSynced.Close()
	if err := restartedSynced.pdf.Close(); err != nil {
		t.Fatal(err)
	}
	if hits := searchHits(restartedSynced, "absent-restart-0"); len(hits) != 0 {
		t.Fatalf("unexpected hit after restart: %+v", hits)
	}
	if got := restartedSynced.pdfSearchDirScans.Load(); got != 1 {
		t.Fatalf("first post-restart search dir scans = %d, want 1", got)
	}
	if got := restartedSynced.pdfSearchPageStats.Load(); got != 0 {
		t.Fatalf("first post-restart search page stats = %d, want 0", got)
	}
	for i := range 4 {
		if hits := searchHits(restartedSynced, fmt.Sprintf("absent-restart-%d", i+1)); len(hits) != 0 {
			t.Fatalf("unexpected hit after restart: %+v", hits)
		}
	}
	if got := restartedSynced.pdfSearchDirScans.Load(); got != 1 {
		t.Fatalf("repeated post-restart negative searches rescanned dir: scans=%d, want 1", got)
	}
	if got := restartedSynced.pdfSearchPageStats.Load(); got != 0 {
		t.Fatalf("repeated post-restart negative searches stat'd pages: stats=%d, want 0", got)
	}

	// 7. Unsynced on-disk structured text (simulating older cache / external write
	//    whose token differs from plain text) is reconciled once, persisted into
	//    search-index.bin, 100% searchable on both restarted and running engines,
	//    and does not regress subsequent negative searches.
	const syntheticToken = "structuredonlytokenp10"
	syntheticPage := RenderedPDFPageText{
		Page: 10, Width: 612, Height: 792,
		Spans: []PDFTextSpan{{Index: 0, Text: syntheticToken, Width: 80, Height: 12}},
	}
	if err := engine.cache.WriteJSON(key, pdfTextCacheFilename(10), syntheticPage); err != nil {
		t.Fatal(err)
	}

	restartedUnsynced := NewEngine(cacheDir, 16<<20)
	defer restartedUnsynced.Close()
	if err := restartedUnsynced.pdf.Close(); err != nil {
		t.Fatal(err)
	}
	if hits := searchHits(restartedUnsynced, "absent-reconcile-first"); len(hits) != 0 {
		t.Fatalf("unexpected hit on miss: %+v", hits)
	}
	if got := restartedUnsynced.pdfSearchDirScans.Load(); got != 1 {
		t.Fatalf("reconcile dir scans = %d, want 1", got)
	}
	if got := restartedUnsynced.pdfSearchPageStats.Load(); got != 0 {
		t.Fatalf("reconcile miss should not stat all pages, got %d", got)
	}
	// Newly reconciled structured token must be found on both restarted and running engines.
	restartedHits := searchHits(restartedUnsynced, syntheticToken)
	if len(restartedHits) != 1 || !strings.HasPrefix(restartedHits[0].CFI, "zr:v1:page=10&") {
		t.Fatalf("restarted engine missed reconciled structured token: %+v", restartedHits)
	}
	runningHits := searchHits(engine, syntheticToken)
	if len(runningHits) != 1 || !strings.HasPrefix(runningHits[0].CFI, "zr:v1:page=10&") {
		t.Fatalf("running engine missed new structured token: %+v", runningHits)
	}
	// Subsequent negative searches after reconciliation stay at 0 additional dir scans / page stats.
	restartedUnsynced.cache.wg.Wait()
	_ = searchHits(restartedUnsynced, "absent-post-reconcile-settle")
	scansAfter := restartedUnsynced.pdfSearchDirScans.Load()
	statsAfter := restartedUnsynced.pdfSearchPageStats.Load()
	for i := range 4 {
		if hits := searchHits(restartedUnsynced, fmt.Sprintf("absent-post-reconcile-%d", i)); len(hits) != 0 {
			t.Fatalf("unexpected hit: %+v", hits)
		}
	}
	if got := restartedUnsynced.pdfSearchDirScans.Load() - scansAfter; got != 0 {
		t.Fatalf("post-reconcile repeated negative searches triggered %d dir scans, want 0", got)
	}
	if got := restartedUnsynced.pdfSearchPageStats.Load() - statsAfter; got != 0 {
		t.Fatalf("post-reconcile repeated negative searches triggered %d page stats, want 0", got)
	}
}

func TestLibrarySearchReflowLimitsAndCancellation(t *testing.T) {
	engine := NewEngine(t.TempDir(), 1<<20)
	defer engine.Close()
	img := buildTestPNG(t)
	for _, tc := range []struct{ format, path, query string }{
		{"epub", buildTestEPUBFile(t), "章"},
		{"mobi", buildTestMOBI6(t, img), "MOBI"},
		{"azw3", buildTestAZW3(t, img), "AZW3"},
	} {
		t.Run(tc.format, func(t *testing.T) {
			file, err := os.Open(tc.path)
			if err != nil {
				t.Fatal(err)
			}
			defer file.Close()
			book := &models.Book{ID: tc.format, Format: tc.format}
			var matches []SearchMatchItem
			var done ContentSearchEvent
			emit := func(event ContentSearchEvent) error {
				matches = append(matches, event.Items...)
				if event.Type == "done" {
					done = event
				}
				return nil
			}
			err = engine.SearchContentLimited(t.Context(), book, file, tc.query, 1, emit)
			if err != nil || len(matches) != 1 || !strings.HasPrefix(matches[0].CFI, "zr:v1:sec=0&blk=") ||
				done.Truncated == nil || !*done.Truncated || !done.HasText {
				t.Fatalf("bad limited search: %+v %+v %v", matches, done, err)
			}
			matches = nil
			if err := engine.SearchContent(t.Context(), book, file, tc.query, emit); err != nil ||
				len(matches) < 2 || *done.Truncated {
				t.Fatalf("single-book search lost hits: %+v, %v", matches, err)
			}
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			err = engine.SearchContentLimited(ctx, book, file, tc.query, 5, func(event ContentSearchEvent) error {
				if event.Type == "results" {
					cancel()
				}
				return nil
			})
			if !errors.Is(err, context.Canceled) {
				t.Fatalf("did not stop after the first section: %v", err)
			}
		})
	}
}

func TestLibrarySearchRestartPersistenceAllFormatsAndImageOnlyPDF(t *testing.T) {
	cacheDir := t.TempDir()
	img := buildTestPNG(t)

	// 1. Reflow formats (EPUB, MOBI, AZW3): post-restart miss uses search-index.bin alone;
	// post-restart hit skips non-matching sections and finds exact matches.
	for _, tc := range []struct {
		format string
		path   string
		query  string
	}{
		{"epub", buildTestEPUBFile(t), "样例书第二章"},
		{"mobi", buildTestMOBI6(t, img), "Second"},
		{"azw3", buildTestAZW3(t, img), "Second AZW3"},
	} {
		t.Run(tc.format, func(t *testing.T) {
			file, err := os.Open(tc.path)
			if err != nil {
				t.Fatal(err)
			}
			defer file.Close()
			book := &models.Book{ID: "restart-" + tc.format, Format: tc.format, ContentHash: "hash-" + tc.format}
			key, _ := BookCacheKeyForHash(book)

			e1 := NewEngine(cacheDir, 16<<20)
			if err := e1.SearchContentLimited(t.Context(), book, file, "definitely-absent-term", 5, func(ev ContentSearchEvent) error {
				if ev.Type == "done" && (!ev.HasText || ev.Skipped != 0) {
					t.Errorf("cold miss bad done: %+v", ev)
				}
				return nil
			}); err != nil {
				t.Fatal(err)
			}
			e1.Close()

			// Post-restart hit with full cache intact finds exact match and hydrates index.
			eHit := NewEngine(cacheDir, 16<<20)
			var hits []SearchMatchItem
			if err := eHit.SearchContentLimited(t.Context(), book, file, tc.query, 5, func(ev ContentSearchEvent) error {
				hits = append(hits, ev.Items...)
				return nil
			}); err != nil || len(hits) == 0 {
				t.Fatalf("post-restart hit failed: hits=%+v err=%v", hits, err)
			}
			eHit.Close()

			// Remove manifest.json and sec-*-search.json and pass an empty placeholder file
			// to prove post-restart miss uses ONLY search-index.bin without opening the book.
			for _, pattern := range []string{"manifest.json", "sec-*-search.json", "sec-*.json"} {
				matches, _ := filepath.Glob(filepath.Join(cacheDir, key, pattern))
				for _, m := range matches {
					_ = os.Remove(m)
				}
			}
			dummy, err := os.CreateTemp(t.TempDir(), "dummy-*")
			if err != nil {
				t.Fatal(err)
			}
			defer dummy.Close()

			eMiss := NewEngine(cacheDir, 16<<20)
			defer eMiss.Close()
			var done ContentSearchEvent
			if err := eMiss.SearchContentLimited(t.Context(), book, dummy, "still-absent-after-restart", 5, func(ev ContentSearchEvent) error {
				if ev.Type == "done" {
					done = ev
				}
				return nil
			}); err != nil {
				t.Fatalf("post-restart miss failed: %v", err)
			}
			if done.Total == nil || *done.Total != 0 || !done.HasText || done.Skipped != 0 {
				t.Fatalf("unexpected post-restart miss done: %+v", done)
			}
			if eMiss.searchIndexes.slots != 0 || eMiss.searchSummaries.len() != 1 {
				t.Fatalf("post-restart miss should populate summary only: slots=%d summaries=%d",
					eMiss.searchIndexes.slots, eMiss.searchSummaries.len())
			}
		})
	}

	// 2. Image-only PDF (NoText) survives restart without opening PDFium or manifest.json.
	t.Run("image-only-pdf-notext", func(t *testing.T) {
		pdfPath := filepath.Join(t.TempDir(), "scan.pdf")
		if err := os.WriteFile(pdfPath, buildTestPDFBytes([]string{"   ", ""}), 0600); err != nil {
			t.Fatal(err)
		}
		file, err := os.Open(pdfPath)
		if err != nil {
			t.Fatal(err)
		}
		defer file.Close()

		book := &models.Book{ID: "scan-pdf", Format: "pdf", ContentHash: "scan-hash-1"}
		key, _ := BookCacheKeyForHash(book)

		e1 := NewEngine(cacheDir, 16<<20)
		var done ContentSearchEvent
		if err := e1.SearchContentLimited(t.Context(), book, file, "e", 5, func(ev ContentSearchEvent) error {
			if ev.Type == "done" {
				done = ev
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}
		if done.HasText || done.Skipped != 0 || *done.Total != 0 {
			t.Fatalf("cold image-only PDF done: %+v", done)
		}
		e1.Close()

		// Remove manifest and per-page search files; close PDFium on the restarted engine.
		for _, pattern := range []string{"manifest.json", "pdf-p*-search.json"} {
			matches, _ := filepath.Glob(filepath.Join(cacheDir, key, pattern))
			for _, m := range matches {
				_ = os.Remove(m)
			}
		}
		e2 := NewEngine(cacheDir, 16<<20)
		defer e2.Close()
		if err := e2.pdf.Close(); err != nil {
			t.Fatal(err)
		}
		done = ContentSearchEvent{}
		if err := e2.SearchContentLimited(t.Context(), book, file, "a", 5, func(ev ContentSearchEvent) error {
			if ev.Type == "done" {
				done = ev
			}
			return nil
		}); err != nil {
			t.Fatalf("post-restart image-only PDF failed: %v", err)
		}
		if done.HasText || done.Skipped != 0 || *done.Total != 0 {
			t.Fatalf("post-restart image-only PDF lost NoText: %+v", done)
		}
	})
}

func TestLibrarySearchOver64BooksNoThrashing(t *testing.T) {
	const bookCount = 80
	cacheDir := t.TempDir()

	type fixture struct {
		book *models.Book
		file *os.File
	}
	fixtures := make([]fixture, bookCount)
	for i := range bookCount {
		extra := ""
		switch i {
		case 0:
			extra = "<p>First book special-alpha-token.</p>"
		case 40:
			extra = "<p>Middle book special-middle-token.</p>"
		case bookCount - 1:
			extra = "<p>Last book special-omega-token.</p>"
		}
		path := buildTestMultiSectionEPUB(t, []string{
			fmt.Sprintf("<p>Book %d chapter one common reading text.</p>", i),
			fmt.Sprintf("<p>Book %d chapter two more shared prose.</p>%s", i, extra),
		})
		f, err := os.Open(path)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = f.Close() })
		fixtures[i] = fixture{
			book: &models.Book{
				ID:          fmt.Sprintf("lib-%03d", i),
				Format:      "epub",
				ContentHash: fmt.Sprintf("hash-%03d", i),
			},
			file: f,
		}
	}

	// 1. Cold scan across all 80 books builds persistent search-index.bin and fills summaries.
	e1 := NewEngine(cacheDir, 64<<20)
	for _, fx := range fixtures {
		var done ContentSearchEvent
		if err := e1.SearchContentLimited(t.Context(), fx.book, fx.file, "absent-across-all", 5, func(ev ContentSearchEvent) error {
			if ev.Type == "done" {
				done = ev
			}
			return nil
		}); err != nil || !done.HasText || *done.Total != 0 {
			t.Fatalf("cold scan %s: done=%+v err=%v", fx.book.ID, done, err)
		}
	}
	if e1.searchSummaries.len() != bookCount {
		t.Fatalf("summaries len = %d, want %d", e1.searchSummaries.len(), bookCount)
	}
	if e1.searchIndexes.books.Len() > maxSearchIndexBooks {
		t.Fatalf("per-section LRU exceeded budget: %d > %d", e1.searchIndexes.books.Len(), maxSearchIndexBooks)
	}

	// 2. Repeated warm miss across 80 books uses summaries without touching the 64-book LRU.
	beforeSlots := e1.searchIndexes.slots
	for range 3 {
		for _, fx := range fixtures {
			if err := e1.SearchContentLimited(t.Context(), fx.book, fx.file, "another-absent-query", 5, func(ContentSearchEvent) error { return nil }); err != nil {
				t.Fatal(err)
			}
		}
	}
	if e1.searchIndexes.slots != beforeSlots {
		t.Fatalf("warm miss across >64 books thrashed per-section LRU: before=%d after=%d", beforeSlots, e1.searchIndexes.slots)
	}
	e1.Close()

	// 3. Post-restart miss across all 80 books loads summaries without populating per-section LRU.
	e2 := NewEngine(cacheDir, 64<<20)
	defer e2.Close()
	for _, fx := range fixtures {
		var done ContentSearchEvent
		if err := e2.SearchContentLimited(t.Context(), fx.book, fx.file, "post-restart-miss", 5, func(ev ContentSearchEvent) error {
			if ev.Type == "done" {
				done = ev
			}
			return nil
		}); err != nil || !done.HasText || *done.Total != 0 {
			t.Fatalf("post-restart miss %s: done=%+v err=%v", fx.book.ID, done, err)
		}
	}
	if e2.searchSummaries.len() != bookCount || e2.searchIndexes.slots != 0 {
		t.Fatalf("post-restart miss state: summaries=%d slots=%d", e2.searchSummaries.len(), e2.searchIndexes.slots)
	}

	// 4. Hits on first, middle, and last books find exact matches while skipping non-matching books.
	for _, want := range []struct {
		query  string
		bookID string
	}{
		{"special-omega-token", fmt.Sprintf("lib-%03d", bookCount-1)},
		{"special-middle-token", "lib-040"},
		{"special-alpha-token", "lib-000"},
	} {
		var matchedBooks []string
		for _, fx := range fixtures {
			var count int
			if err := e2.SearchContentLimited(t.Context(), fx.book, fx.file, want.query, 5, func(ev ContentSearchEvent) error {
				count += len(ev.Items)
				return nil
			}); err != nil {
				t.Fatal(err)
			}
			if count > 0 {
				matchedBooks = append(matchedBooks, fx.book.ID)
			}
		}
		if len(matchedBooks) != 1 || matchedBooks[0] != want.bookID {
			t.Fatalf("query %q matched %v, want [%s]", want.query, matchedBooks, want.bookID)
		}
	}
	if e2.searchIndexes.books.Len() != 3 {
		t.Fatalf("expected only the 3 matching books in per-section LRU, got %d", e2.searchIndexes.books.Len())
	}
}

func BenchmarkLibrarySearch80Books(b *testing.B) {
	const (
		bookCount    = 80
		chapterCount = 8
		hitBookIdx   = bookCount - 1
		hitChapIdx   = 5
		hitNeedle    = "crossbook-persistent-needle"
		missNeedle   = "absent-crossbook-query"
	)

	paragraph := strings.Repeat(`<p>A realistic book chapter paragraph with English prose and 中文全文搜索测试内容。</p>`, 40)
	type fixture struct {
		book *models.Book
		file *os.File
	}
	fixtures := make([]fixture, bookCount)
	for i := range bookCount {
		chapters := make([]string, chapterCount)
		for ch := range chapterCount {
			body := fmt.Sprintf("<h1>Book %d Chapter %d</h1>%s", i, ch, paragraph)
			if i == hitBookIdx && ch == hitChapIdx {
				body += "<p>Target phrase: " + hitNeedle + ".</p>"
			}
			chapters[ch] = body
		}
		path := buildTestMultiSectionEPUB(b, chapters)
		f, err := os.Open(path)
		if err != nil {
			b.Fatal(err)
		}
		b.Cleanup(func() { _ = f.Close() })
		fixtures[i] = fixture{
			book: &models.Book{
				ID:          fmt.Sprintf("bench-%03d", i),
				Format:      "epub",
				ContentHash: fmt.Sprintf("bench-hash-%03d", i),
			},
			file: f,
		}
	}

	scanAll := func(engine *Engine, query string, wantHits int) {
		b.Helper()
		ctx := context.Background()
		totalHits := 0
		for _, fx := range fixtures {
			if err := engine.SearchContentLimited(ctx, fx.book, fx.file, query, 5, func(ev ContentSearchEvent) error {
				totalHits += len(ev.Items)
				return nil
			}); err != nil {
				b.Fatal(err)
			}
		}
		if totalHits != wantHits {
			b.Fatalf("query %q: got %d hits, want %d", query, totalHits, wantHits)
		}
	}

	b.Run("ColdScan_Miss", func(b *testing.B) {
		dir := b.TempDir()
		b.ReportAllocs()
		for b.Loop() {
			engine := NewEngine(dir, 256<<20)
			scanAll(engine, missNeedle, 0)
			b.StopTimer()
			_ = engine.Close()
			if err := os.RemoveAll(dir); err != nil {
				b.Fatal(err)
			}
			b.StartTimer()
		}
	})

	// Legacy baseline: manifest.json + sec-*-search.json cached on disk, but NO search-index.bin.
	// Measures repeated scanning after restart (and matches >64-book LRU thrashing without persistent index).
	b.Run("LegacyDiskJSONOnly_PostRestart_Miss", func(b *testing.B) {
		dir := b.TempDir()
		prime := NewEngine(dir, 256<<20)
		scanAll(prime, missNeedle, 0)
		_ = prime.Close()
		removeIndexes := func() {
			matches, _ := filepath.Glob(filepath.Join(dir, "*", searchIndexFilename))
			for _, m := range matches {
				_ = os.Remove(m)
			}
		}
		removeIndexes()
		b.ReportAllocs()
		b.ResetTimer()
		for b.Loop() {
			engine := NewEngine(dir, 256<<20)
			scanAll(engine, missNeedle, 0)
			b.StopTimer()
			_ = engine.Close()
			removeIndexes()
			b.StartTimer()
		}
	})

	// Persistent index primed once on disk for post-restart and warm benchmarks.
	persistedDir := b.TempDir()
	prime := NewEngine(persistedDir, 256<<20)
	scanAll(prime, missNeedle, 0)
	_ = prime.Close()

	b.Run("PersistentIndex_PostRestart_Miss", func(b *testing.B) {
		b.ReportAllocs()
		for b.Loop() {
			engine := NewEngine(persistedDir, 256<<20)
			scanAll(engine, missNeedle, 0)
			b.StopTimer()
			_ = engine.Close()
			b.StartTimer()
		}
	})

	b.Run("PersistentIndex_PostRestart_Hit", func(b *testing.B) {
		b.ReportAllocs()
		for b.Loop() {
			engine := NewEngine(persistedDir, 256<<20)
			scanAll(engine, hitNeedle, 1)
			b.StopTimer()
			_ = engine.Close()
			b.StartTimer()
		}
	})

	b.Run("PersistentIndex_Warm80Books_Miss", func(b *testing.B) {
		engine := NewEngine(persistedDir, 256<<20)
		defer engine.Close()
		scanAll(engine, missNeedle, 0)
		b.ReportAllocs()
		b.ResetTimer()
		for b.Loop() {
			scanAll(engine, missNeedle, 0)
		}
	})

	b.Run("PersistentIndex_Warm80Books_Hit", func(b *testing.B) {
		engine := NewEngine(persistedDir, 256<<20)
		defer engine.Close()
		scanAll(engine, missNeedle, 0)
		b.ReportAllocs()
		b.ResetTimer()
		for b.Loop() {
			scanAll(engine, hitNeedle, 1)
		}
	})
}
