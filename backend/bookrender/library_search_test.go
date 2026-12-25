package bookrender

import (
	"context"
	"errors"
	"os"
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
