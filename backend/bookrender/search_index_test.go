package bookrender

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"z-reader/backend/models"
)

func TestSearchIndexUnicodeAndLimits(t *testing.T) {
	engine := NewEngine(t.TempDir(), 1<<20)
	defer engine.Close()
	file, err := os.Open(buildTestSimpleEPUB(t, "unicode.epub"))
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	book := &models.Book{ID: "unicode", Format: "epub", ContentHash: "edition-a"}
	key, _ := BookCacheKeyForHash(book)
	manifest, err := engine.GetManifest(book, file)
	if err != nil {
		t.Fatal(err)
	}
	blocks := []PlainBlock{{Index: 4, Text: "𐐀Kelvin 汉字 café"}, {Index: 5, Text: "Kelvin"}}
	if err := engine.cache.WriteJSON(key, sectionSearchCacheFilename(0), blocks); err != nil {
		t.Fatal(err)
	}
	var hits []SearchMatchItem
	var done ContentSearchEvent
	emit := func(event ContentSearchEvent) error {
		hits = append(hits, event.Items...)
		if event.Type == "done" {
			done = event
		}
		return nil
	}
	if err := engine.SearchContentLimited(t.Context(), book, file, "kelvin", 1, emit); err != nil {
		t.Fatal(err)
	}
	if len(hits) != 1 || hits[0].CFI != "zr:v1:sec=0&blk=4&off=2&src=1&eblk=4&eoff=8" || !*done.Truncated {
		t.Fatalf("bad limited match: %+v %+v", hits, done)
	}
	index := engine.searchIndexes.get(key, len(manifest.Sections))
	if index.section(0) != nil || index.section(1) != nil {
		t.Fatal("indexed unvisited text after early termination")
	}
	for _, tc := range []struct {
		query string
		want  int
	}{
		{"missing", 0}, {"kelvin", 2}, {"字", 1}, {"汉字", 1}, {"𐐨KEL", 1},
		{"CAFÉ", 1}, {"caféKelvin", 0}, {"Hello", 1},
	} {
		hits = nil
		err := engine.SearchContentWithManifest(t.Context(), book, file, manifest, tc.query, emit)
		if err != nil || len(hits) != tc.want || !done.HasText || *done.Truncated || done.Skipped != 0 {
			t.Fatalf("search %q: %+v %+v %v", tc.query, hits, done, err)
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	progress := 0
	err = engine.SearchContent(ctx, book, file, "unrelated", func(event ContentSearchEvent) error {
		if event.Type == "progress" {
			progress++
			cancel()
		}
		return nil
	})
	if !errors.Is(err, context.Canceled) || progress != 1 {
		t.Fatalf("indexed miss ignored cancellation: %v, progress %d", err, progress)
	}
	book.ContentHash = "edition-b"
	hits = nil
	if err := engine.SearchContentLimited(t.Context(), book, file, "Hello", 5, emit); err != nil || len(hits) != 2 {
		t.Fatalf("library search used stale index: %+v %v", hits, err)
	}
	if err := engine.PurgeBook(book.ID); err != nil {
		t.Fatal(err)
	}
	if engine.searchIndexes.slots != 0 || engine.searchSummaries.len() != 0 {
		t.Fatal("purge retained index entries")
	}
}

func TestSearchIndexSkippedSectionRecovery(t *testing.T) {
	engine := NewEngine(t.TempDir(), 1<<20)
	defer engine.Close()
	file, err := os.Open(buildTestSimpleEPUB(t, "missing.epub"))
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	book := &models.Book{ID: "missing", Format: "epub", ContentHash: "edition"}
	manifest := &BookManifest{Format: "epub", Sections: make([]ManifestSection, 3)}
	key, _ := BookCacheKeyForHash(book)
	for attempt, recovered := range []bool{false, false, true} {
		wantSkipped, wantTotal := 1, 0
		if recovered {
			wantSkipped, wantTotal = 0, 1
			blocks := []PlainBlock{{Text: "recovered"}}
			if err := engine.cache.WriteJSON(key, sectionSearchCacheFilename(2), blocks); err != nil {
				t.Fatal(err)
			}
		}
		var done ContentSearchEvent
		progress := 0
		err := engine.SearchContentWithManifest(t.Context(), book, file, manifest, "recovered", func(ev ContentSearchEvent) error {
			if ev.Type == "progress" {
				progress++
			} else if ev.Type == "done" {
				done = ev
			}
			return nil
		})
		if err != nil || progress != 3 || !done.HasText ||
			done.Skipped != wantSkipped || *done.Total != wantTotal {
			t.Fatalf("attempt %d: progress %d, done %+v, %v", attempt, progress, done, err)
		}
	}
}

func TestSearchIndexCapacityAndConcurrentPDFPromotion(t *testing.T) {
	var memo searchIndexMemo
	old := memo.get("old", searchIndexSlots+1)
	if old.section(searchIndexSlots) != nil || memo.slots > searchIndexSlots {
		t.Fatal("oversized book exceeded the index budget")
	}
	index := memo.get("current", 1)
	if memo.slots != 1 || memo.books.Len() != 1 {
		t.Fatal("failed to evict older book")
	}
	plain := "plain"
	blocks := []PlainBlock{{Text: "structured"}}
	var group sync.WaitGroup
	for range 8 {
		group.Go(func() {
			if err := index.record(t.Context(), 0, &pdfSearchText{Text: &plain}, nil); err != nil {
				t.Error(err)
			}
		})
		group.Go(func() {
			if err := index.record(t.Context(), 0, nil, slices.Values(blocks)); err != nil {
				t.Error(err)
			}
		})
	}
	group.Wait()
	filter := index.section(0)
	if filter.plain || !filter.mayMatch([]rune("structured")) {
		t.Fatal("plain text displaced structured matches")
	}
}

func BenchmarkSearchIndexMiss(b *testing.B) {
	const sections = 128
	text := strings.Repeat("A reference line in a chapter. 一段用于全文搜索的文字。", 128)
	matcher := newTextSearchMatcher("absent")
	var memo searchIndexMemo
	index := memo.get("bench", sections)
	blocks := []PlainBlock{{Text: text}}
	for i := range sections {
		if err := index.record(b.Context(), i, nil, slices.Values(blocks)); err != nil {
			b.Fatal(err)
		}
	}
	for _, name := range []string{"scan", "indexed"} {
		b.Run(name, func(b *testing.B) {
			b.ReportAllocs()
			for b.Loop() {
				for i := range sections {
					if name == "indexed" && !index.section(i).mayMatch(matcher.query) {
						continue
					}
					if pdfTextMatches(matcher, text) {
						b.Fatal("unexpected match")
					}
				}
			}
		})
	}
}

func buildTestMultiSectionEPUB(t testing.TB, chapters []string) string {
	t.Helper()
	var opf strings.Builder
	opf.WriteString(`<?xml version="1.0" encoding="utf-8"?><package xmlns="http://www.idpf.org/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Multi</dc:title></metadata><manifest>`)
	for i := range chapters {
		fmt.Fprintf(&opf, `<item id="c%d" href="ch%d.xhtml" media-type="application/xhtml+xml"/>`, i, i)
	}
	opf.WriteString(`</manifest><spine>`)
	for i := range chapters {
		fmt.Fprintf(&opf, `<itemref idref="c%d"/>`, i)
	}
	opf.WriteString(`</spine></package>`)

	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	add := func(name, body string) {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write([]byte(body)); err != nil {
			t.Fatal(err)
		}
	}
	add("mimetype", "application/epub+zip")
	add("META-INF/container.xml", `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`)
	add("OEBPS/content.opf", opf.String())
	for i, ch := range chapters {
		add(fmt.Sprintf("OEBPS/ch%d.xhtml", i), fmt.Sprintf(`<html xmlns="http://www.w3.org/1999/xhtml"><body>%s</body></html>`, ch))
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "multi.epub")
	if err := os.WriteFile(path, buf.Bytes(), 0600); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestSearchIndexBinaryCodecAndCorruptionValidation(t *testing.T) {
	// 1. Round-trip complete mixed plain/structured PDF index including a blank page.
	var memo searchIndexMemo
	idx := memo.get("book.v7.0123456789abcdef0123456789abcdef", 3)
	plain0 := "Page zero plain text"
	plainBlank := "    \t\n  "
	if err := idx.record(t.Context(), 0, &pdfSearchText{Text: &plain0}, nil); err != nil {
		t.Fatal(err)
	}
	if err := idx.record(t.Context(), 1, &pdfSearchText{Text: &plainBlank}, nil); err != nil {
		t.Fatal(err)
	}
	if err := idx.record(t.Context(), 2, nil, slices.Values([]PlainBlock{{Text: "Structured page two 汉字"}})); err != nil {
		t.Fatal(err)
	}
	snap, summary, present, structured, bitsCount := idx.snapshotSummary(true)
	if !summary.complete || !summary.hasText || !summary.isPaged || present != 3 || structured != 1 || bitsCount != 2 {
		t.Fatalf("unexpected snapshot: %+v present=%d structured=%d bits=%d", summary, present, structured, bitsCount)
	}
	raw := encodeSearchIndex(snap, summary, bitsCount)
	wantSize := searchIndexHeaderSize + searchFilterBytes + 3 + 2*searchFilterBytes
	if len(raw) != wantSize {
		t.Fatalf("encoded size = %d, want %d", len(raw), wantSize)
	}
	decSummary, decSections, decPresent, decStructured, ok := decodeSearchIndex(idx.key, raw, true)
	if !ok || !decSummary.complete || !decSummary.hasText || !decSummary.isPaged ||
		decSummary.sectionCount != 3 || decPresent != 3 || decStructured != 1 {
		t.Fatalf("decode failed: ok=%v summary=%+v present=%d structured=%d", ok, decSummary, decPresent, decStructured)
	}
	if !decSummary.mayMatch([]rune("plain")) || !decSummary.mayMatch([]rune("汉字")) || decSummary.mayMatch([]rune("absent-xyz")) {
		t.Fatal("summary bloom filter mismatch after decode")
	}
	if !decSummary.hasPlain || decSummary.isStructured(0) || decSummary.isStructured(1) || !decSummary.isStructured(2) || decSummary.isStructured(-1) || decSummary.isStructured(3) {
		t.Fatalf("unexpected structuredPages bitset after decode: hasPlain=%v bits=%v", decSummary.hasPlain, decSummary.structuredPages)
	}
	if !decSections[0].plain || !decSections[0].hasText || !decSections[0].mayMatch([]rune("zero")) {
		t.Fatalf("bad section 0: %+v", decSections[0])
	}
	if !decSections[1].plain || decSections[1].hasText || decSections[1].mayMatch([]rune("a")) {
		t.Fatalf("bad blank section 1: %+v", decSections[1])
	}
	if decSections[2].plain || !decSections[2].hasText || !decSections[2].mayMatch([]rune("structured")) {
		t.Fatalf("bad section 2: %+v", decSections[2])
	}

	// 2. Blank image-only PDF omits all per-section filter bitsets.
	blankIdx := memo.get("blank.v7.0123456789abcdef0123456789abcdef", 4)
	for i := range 4 {
		empty := "  "
		if err := blankIdx.record(t.Context(), i, &pdfSearchText{Text: &empty}, nil); err != nil {
			t.Fatal(err)
		}
	}
	bSnap, bSummary, _, _, bBits := blankIdx.snapshotSummary(true)
	if !bSummary.complete || bSummary.hasText || bBits != 0 {
		t.Fatalf("unexpected blank summary: %+v bits=%d", bSummary, bBits)
	}
	bRaw := encodeSearchIndex(bSnap, bSummary, bBits)
	if len(bRaw) != searchIndexHeaderSize+searchFilterBytes+4 {
		t.Fatalf("blank index size = %d, want %d", len(bRaw), searchIndexHeaderSize+searchFilterBytes+4)
	}
	if s, _, _, _, ok := decodeSearchIndex(blankIdx.key, bRaw, false); !ok || !s.complete || s.hasText || s.mayMatch([]rune("e")) {
		t.Fatalf("blank decode failed: ok=%v summary=%+v", ok, s)
	}

	// 3. Corruption cases must all be rejected.
	withCRC := func(b []byte) []byte {
		cp := append([]byte(nil), b...)
		binary.LittleEndian.PutUint32(cp[12:16], searchIndexCRC(cp))
		return cp
	}
	badCases := map[string][]byte{
		"too short":        raw[:searchIndexHeaderSize+searchFilterBytes-1],
		"bad magic":        func() []byte { c := append([]byte(nil), raw...); c[0] = 'X'; return withCRC(c) }(),
		"bad version":      func() []byte { c := append([]byte(nil), raw...); c[4] = 99; return withCRC(c) }(),
		"unknown hflags":   func() []byte { c := append([]byte(nil), raw...); c[5] |= 0x80; return withCRC(c) }(),
		"nonzero reserved": func() []byte { c := append([]byte(nil), raw...); c[6] = 1; return withCRC(c) }(),
		"zero sections": func() []byte {
			c := append([]byte(nil), raw...)
			binary.LittleEndian.PutUint32(c[8:12], 0)
			return withCRC(c)
		}(),
		"oversized sections": func() []byte {
			c := append([]byte(nil), raw...)
			binary.LittleEndian.PutUint32(c[8:12], searchIndexSlots+1)
			return withCRC(c)
		}(),
		"crc mismatch header": func() []byte { c := append([]byte(nil), raw...); c[5] ^= 0x01; return c }(),
		"crc mismatch body":   func() []byte { c := append([]byte(nil), raw...); c[len(c)-1] ^= 0x01; return c }(),
		"truncated payload":   withCRC(raw[:len(raw)-1]),
		"trailing bytes":      withCRC(append(append([]byte(nil), raw...), 0x00)),
		"unknown sflags": func() []byte {
			c := append([]byte(nil), raw...)
			c[searchIndexHeaderSize+searchFilterBytes] |= 0x80
			return withCRC(c)
		}(),
		"missing section with complete": func() []byte {
			c := append([]byte(nil), bRaw...)
			c[searchIndexHeaderSize+searchFilterBytes] = 0
			return withCRC(c)
		}(),
		"absent with extra flag": func() []byte {
			c := append([]byte(nil), bRaw...)
			c[5] &^= searchIndexFlagComplete
			c[searchIndexHeaderSize+searchFilterBytes] = sectionFlagPlain
			return withCRC(c)
		}(),
		"hasText without hasBits": func() []byte {
			c := append([]byte(nil), bRaw...)
			c[5] |= searchIndexFlagHasText
			c[searchIndexHeaderSize+searchFilterBytes] = sectionFlagPresent | sectionFlagHasText
			return withCRC(c)
		}(),
		"header hasText mismatch": func() []byte {
			c := append([]byte(nil), raw...)
			c[5] &^= searchIndexFlagHasText
			return withCRC(c)
		}(),
		"zero present": func() []byte {
			c := append([]byte(nil), bRaw...)
			c[5] &^= searchIndexFlagComplete
			for i := range 4 {
				c[searchIndexHeaderSize+searchFilterBytes+i] = 0
			}
			return withCRC(c)
		}(),
	}
	for name, data := range badCases {
		if _, _, _, _, ok := decodeSearchIndex(idx.key, data, true); ok {
			t.Errorf("accepted corrupt index %q", name)
		}
	}
}

func TestSearchSummaryMemoBoundedLRUAndPurge(t *testing.T) {
	var memo searchSummaryMemo
	for i := range maxSearchSummaryBooks + 25 {
		key := bookCacheKey(fmt.Sprintf("book-%04d", i), "h", 0, time.Time{})
		memo.put(&bookSearchSummary{key: key, sectionCount: 1, complete: true})
		if i == 0 {
			// Touch entry 0 later? Here entry 0 will be evicted once > maxSearchSummaryBooks.
		}
	}
	if got := memo.len(); got != maxSearchSummaryBooks {
		t.Fatalf("summary memo len = %d, want %d", got, maxSearchSummaryBooks)
	}
	evictedKey := bookCacheKey("book-0000", "h", 0, time.Time{})
	if memo.get(evictedKey) != nil {
		t.Fatal("oldest summary entry was not evicted")
	}
	keptKey := bookCacheKey(fmt.Sprintf("book-%04d", maxSearchSummaryBooks+24), "h", 0, time.Time{})
	if memo.get(keptKey) == nil {
		t.Fatal("newest summary entry was missing")
	}
	// Unsafe ID containing dots/slashes still purges cleanly.
	unsafeKey := bookCacheKey("a.b/c", "h1", 0, time.Time{})
	memo.put(&bookSearchSummary{key: unsafeKey, sectionCount: 1, complete: true})
	memo.purge("a.b/c")
	if memo.get(unsafeKey) != nil {
		t.Fatal("purge failed for unsafe book ID")
	}
	memo.purge("")
	if memo.len() != 0 {
		t.Fatalf("purge all left %d entries", memo.len())
	}
}

func TestSearchIndexCorruptDiskFallbackAndHeal(t *testing.T) {
	cacheDir := t.TempDir()
	epubPath := buildTestMultiSectionEPUB(t, []string{
		"<p>Chapter one alpha text.</p>",
		"<p>Chapter two hidden-diamond-needle text.</p>",
	})
	book := &models.Book{ID: "corrupt-test", Format: "epub", ContentHash: "v1"}
	key, _ := BookCacheKeyForHash(book)

	file, err := os.Open(epubPath)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()

	// Prime a valid complete search-index.bin.
	e1 := NewEngine(cacheDir, 4<<20)
	if err := e1.SearchContent(t.Context(), book, file, "absent", func(ContentSearchEvent) error { return nil }); err != nil {
		t.Fatal(err)
	}
	e1.Close()

	indexPath := filepath.Join(cacheDir, key, searchIndexFilename)
	origBytes, err := os.ReadFile(indexPath)
	if err != nil {
		t.Fatalf("expected persisted search-index.bin: %v", err)
	}

	wrongCount := append([]byte(nil), origBytes...)
	// Valid CRC32, valid 1-section framing, but wrong sectionCount (1 != 2) and empty bits!
	wrongCount = wrongCount[:searchIndexHeaderSize+searchFilterBytes+1]
	wrongCount[5] = searchIndexFlagComplete
	binary.LittleEndian.PutUint32(wrongCount[8:12], 1)
	clear(wrongCount[searchIndexHeaderSize : searchIndexHeaderSize+searchFilterBytes])
	wrongCount[searchIndexHeaderSize+searchFilterBytes] = sectionFlagPresent
	binary.LittleEndian.PutUint32(wrongCount[12:16], searchIndexCRC(wrongCount))

	corruptions := []struct {
		name string
		data []byte
	}{
		{"bad-magic", append([]byte("NOPE"), origBytes[4:]...)},
		{"bad-version", func() []byte { b := append([]byte(nil), origBytes...); b[4] = 2; return b }()},
		{"crc-flip", func() []byte { b := append([]byte(nil), origBytes...); b[searchIndexHeaderSize+10] ^= 0xff; return b }()},
		{"truncated", origBytes[:searchIndexHeaderSize+100]},
		{"wrong-section-count", wrongCount},
	}

	for _, tc := range corruptions {
		t.Run(tc.name, func(t *testing.T) {
			if err := os.WriteFile(indexPath, tc.data, 0600); err != nil {
				t.Fatal(err)
			}
			// Simulate restart so in-memory caches are cold.
			restarted := NewEngine(cacheDir, 4<<20)
			defer restarted.Close()

			manifest, err := restarted.GetManifest(book, file)
			if err != nil {
				t.Fatal(err)
			}
			var hits []SearchMatchItem
			if err := restarted.SearchContentWithManifest(t.Context(), book, file, manifest, "hidden-diamond-needle", func(ev ContentSearchEvent) error {
				hits = append(hits, ev.Items...)
				return nil
			}); err != nil {
				t.Fatal(err)
			}
			if len(hits) != 1 || hits[0].Excerpt.Match != "hidden-diamond-needle" {
				t.Fatalf("corrupt index caused missed match: %+v", hits)
			}
			// Verify the on-disk file was healed back to a valid complete index.
			healed, err := os.ReadFile(indexPath)
			if err != nil {
				t.Fatal(err)
			}
			s, _, present, _, ok := decodeSearchIndex(key, healed, false)
			if !ok || !s.complete || s.sectionCount != 2 || present != 2 {
				t.Fatalf("corrupt index was not healed: ok=%v summary=%+v present=%d", ok, s, present)
			}
		})
	}
}

func TestSearchIndexPartialTruncationRestartAndUpgrade(t *testing.T) {
	cacheDir := t.TempDir()
	epubPath := buildTestMultiSectionEPUB(t, []string{
		"<p>First chapter has repeat once.</p>",
		"<p>Second chapter has repeat and repeat and repeat.</p>",
		"<p>Third chapter holds unique-tail-needle.</p>",
	})
	book := &models.Book{ID: "partial-trunc", Format: "epub", ContentHash: "v1"}
	key, _ := BookCacheKeyForHash(book)

	file, err := os.Open(epubPath)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()

	// Limit=2: section 0 completes (1 match), section 1 truncates at 2nd match, section 2 unvisited.
	e1 := NewEngine(cacheDir, 4<<20)
	var done ContentSearchEvent
	if err := e1.SearchContentLimited(t.Context(), book, file, "repeat", 2, func(ev ContentSearchEvent) error {
		if ev.Type == "done" {
			done = ev
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if done.Truncated == nil || !*done.Truncated {
		t.Fatalf("expected truncated search, got %+v", done)
	}
	if e1.searchSummaries.len() != 0 {
		t.Fatal("incomplete truncated search must not populate complete summary cache")
	}
	e1.Close()

	raw, err := os.ReadFile(filepath.Join(cacheDir, key, searchIndexFilename))
	if err != nil {
		t.Fatalf("expected partial search-index.bin: %v", err)
	}
	s, sections, present, _, ok := decodeSearchIndex(key, raw, true)
	if !ok || s.complete || present != 1 || sections[0] == nil || sections[1] != nil || sections[2] != nil {
		t.Fatalf("bad partial persisted index: ok=%v summary=%+v present=%d", ok, s, present)
	}

	// After restart, searching for text in unvisited section 2 MUST find it and upgrade to complete.
	e2 := NewEngine(cacheDir, 4<<20)
	var hits []SearchMatchItem
	if err := e2.SearchContent(t.Context(), book, file, "unique-tail-needle", func(ev ContentSearchEvent) error {
		hits = append(hits, ev.Items...)
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if len(hits) != 1 || !strings.HasPrefix(hits[0].CFI, "zr:v1:sec=2&") {
		t.Fatalf("missed match in section 2 after partial restart: %+v", hits)
	}
	if e2.searchSummaries.len() != 1 {
		t.Fatal("completed scan did not populate summary cache")
	}
	e2.Close()

	upgraded, err := os.ReadFile(filepath.Join(cacheDir, key, searchIndexFilename))
	if err != nil {
		t.Fatal(err)
	}
	s, _, present, _, ok = decodeSearchIndex(key, upgraded, false)
	if !ok || !s.complete || !s.hasText || present != 3 {
		t.Fatalf("index did not upgrade to complete: ok=%v summary=%+v present=%d", ok, s, present)
	}
}

func TestSearchIndexVersionInvalidationPurgeAndEviction(t *testing.T) {
	cacheDir := t.TempDir()
	epubV1 := buildTestMultiSectionEPUB(t, []string{"<p>Version one apple.</p>"})
	epubV2 := buildTestMultiSectionEPUB(t, []string{"<p>Version two banana.</p>"})

	// 1. Legacy no-hash book invalidates when file content/stat changes.
	legacyPath := filepath.Join(t.TempDir(), "legacy.epub")
	v1Bytes, err := os.ReadFile(epubV1)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(legacyPath, v1Bytes, 0600); err != nil {
		t.Fatal(err)
	}
	oldTime := time.Now().Add(-time.Minute).Truncate(time.Second)
	if err := os.Chtimes(legacyPath, oldTime, oldTime); err != nil {
		t.Fatal(err)
	}
	engine := NewEngine(cacheDir, 4<<20)
	defer engine.Close()

	legacyBook := &models.Book{ID: "legacy-book", Format: "epub"}
	f1, err := os.Open(legacyPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := engine.SearchContent(t.Context(), legacyBook, f1, "absent", func(ContentSearchEvent) error { return nil }); err != nil {
		t.Fatal(err)
	}
	f1.Close()

	v2Bytes, err := os.ReadFile(epubV2)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(legacyPath, v2Bytes, 0600); err != nil {
		t.Fatal(err)
	}
	newTime := oldTime.Add(10 * time.Second)
	if err := os.Chtimes(legacyPath, newTime, newTime); err != nil {
		t.Fatal(err)
	}
	f2, err := os.Open(legacyPath)
	if err != nil {
		t.Fatal(err)
	}
	defer f2.Close()
	var hits []SearchMatchItem
	if err := engine.SearchContent(t.Context(), legacyBook, f2, "banana", func(ev ContentSearchEvent) error {
		hits = append(hits, ev.Items...)
		return nil
	}); err != nil || len(hits) != 1 {
		t.Fatalf("stat change used stale index: hits=%+v err=%v", hits, err)
	}

	// 2. PurgeBooks clears disk and both in-memory caches.
	if err := engine.PurgeBooks([]string{legacyBook.ID}); err != nil {
		t.Fatal(err)
	}
	if engine.searchSummaries.len() != 0 || engine.searchIndexes.slots != 0 {
		t.Fatalf("PurgeBooks retained memory state: summaries=%d slots=%d", engine.searchSummaries.len(), engine.searchIndexes.slots)
	}
	matches, _ := filepath.Glob(filepath.Join(cacheDir, "legacy-book.*", searchIndexFilename))
	if len(matches) != 0 {
		t.Fatalf("PurgeBooks left search-index.bin on disk: %v", matches)
	}

	// 3. Tight cache budget evicts search-index.bin and restart falls back cleanly.
	tightDir := t.TempDir()
	tightEngine := NewEngine(tightDir, 12*1024)
	hashedBook := &models.Book{ID: "tight", Format: "epub", ContentHash: "h1"}
	tightKey, _ := BookCacheKeyForHash(hashedBook)
	if err := tightEngine.SearchContent(t.Context(), hashedBook, f2, "absent", func(ContentSearchEvent) error { return nil }); err != nil {
		t.Fatal(err)
	}
	tightEngine.Close()

	idxFile := filepath.Join(tightDir, tightKey, searchIndexFilename)
	if _, err := os.Stat(idxFile); err != nil {
		t.Fatalf("expected search-index.bin before eviction: %v", err)
	}
	old := time.Now().Add(-2 * time.Hour)
	if err := os.Chtimes(idxFile, old, old); err != nil {
		t.Fatal(err)
	}
	// Write a larger newer entry in another book to push total over 12 KiB and evict search-index.bin.
	otherKey := bookCacheKey("other", "h2", 0, time.Time{})
	dc := newDiskCache(tightDir, 12*1024)
	if err := dc.WriteBytes(otherKey, "manifest.json", bytes.Repeat([]byte("x"), 11*1024)); err != nil {
		t.Fatal(err)
	}
	dc.evictOnce()
	dc.Close()
	if _, err := os.Stat(idxFile); !os.IsNotExist(err) {
		t.Fatalf("expected search-index.bin to be evicted, err=%v", err)
	}

	restarted := NewEngine(tightDir, 12*1024)
	defer restarted.Close()
	hits = nil
	if err := restarted.SearchContent(t.Context(), hashedBook, f2, "banana", func(ev ContentSearchEvent) error {
		hits = append(hits, ev.Items...)
		return nil
	}); err != nil || len(hits) != 1 {
		t.Fatalf("post-eviction fallback missed hit: hits=%+v err=%v", hits, err)
	}
}

func TestBuildSectionFilterAndGramsMatchesReference(t *testing.T) {
	blocks := []PlainBlock{
		{Index: 0, Text: "   \t\n  "},
		{Index: 1, Text: "A"},
		{Index: 2, Text: "AB"},
		{Index: 3, Text: "A\x00B\x00C"},
		{Index: 4, Text: "Hello WORLD! Café naïve résumé 😀🚀🔥 中文全文搜索测试内容。"},
		{Index: 5, Text: strings.Repeat("Repeated paragraph with English prose and 中文全文搜索测试内容。", 12)},
	}

	// Reference Bloom filter built via original sectionFilter.add.
	refFilter := &sectionFilter{plain: false}
	for _, blk := range blocks {
		if err := refFilter.add(t.Context(), blk.Text); err != nil {
			t.Fatal(err)
		}
	}
	// Reference gram collector built via AddPlainBlocks.
	refCollector := newLibraryBookGramCollector()
	defer refCollector.Release()
	refCollector.AddPlainBlocks(blocks)

	// Fused single-pass buildSectionFilterAndGrams + MergeGrams.
	fusedFilter, fusedGrams, overflowed, err := buildSectionFilterAndGrams(
		t.Context(), blocks, true, defaultMaxGramsPerBook,
	)
	if err != nil {
		t.Fatalf("buildSectionFilterAndGrams: %v", err)
	}
	defer releaseGramSlice(fusedGrams)
	if overflowed {
		t.Fatal("unexpected overflow")
	}
	if fusedFilter.hasText != refFilter.hasText || fusedFilter.bits != refFilter.bits {
		t.Fatal("fused sectionFilter bits diverged from reference sectionFilter.add")
	}

	mergedCollector := newLibraryBookGramCollector()
	defer mergedCollector.Release()
	mergedCollector.MergeGrams(*fusedGrams)
	if mergedCollector.HasText() != refCollector.HasText() ||
		mergedCollector.GramCount() != refCollector.GramCount() {
		t.Fatalf("merged collector count=%d hasText=%v, want count=%d hasText=%v",
			mergedCollector.GramCount(), mergedCollector.HasText(),
			refCollector.GramCount(), refCollector.HasText())
	}
	for g := range refCollector.grams {
		if _, ok := mergedCollector.grams[g]; !ok {
			t.Fatalf("merged collector missing gram %#x", g)
		}
	}

	// Overflow cap must still keep sectionFilter exact while reporting gram overflow.
	overFilter, overGrams, overFlag, err := buildSectionFilterAndGrams(t.Context(), blocks, true, 5)
	if err != nil {
		t.Fatalf("overflow buildSectionFilterAndGrams: %v", err)
	}
	if !overFlag || overGrams != nil {
		t.Fatalf("expected overflow flag and nil slice, got over=%v sliceNil=%v", overFlag, overGrams == nil)
	}
	if overFilter.bits != refFilter.bits || !overFilter.hasText {
		t.Fatal("gram overflow must not truncate sectionFilter Bloom bits")
	}

	// Whitespace-only section leaves hasText=false and emits no grams.
	wsFilter, wsGrams, wsOver, err := buildSectionFilterAndGrams(
		t.Context(), []PlainBlock{{Index: 0, Text: " \t\r\n "}}, true, defaultMaxGramsPerBook,
	)
	if err != nil {
		t.Fatalf("whitespace buildSectionFilterAndGrams: %v", err)
	}
	defer releaseGramSlice(wsGrams)
	if wsFilter.hasText || wsOver || (wsGrams != nil && len(*wsGrams) != 0) {
		t.Fatalf("whitespace-only section produced text/grams: hasText=%v over=%v len=%d",
			wsFilter.hasText, wsOver, len(*wsGrams))
	}
}
