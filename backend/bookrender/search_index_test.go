package bookrender

import (
	"context"
	"errors"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"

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
	if engine.searchIndexes.slots != 0 {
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
