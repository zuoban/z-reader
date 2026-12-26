package handlers

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"z-reader/backend/models"
	"z-reader/backend/storage"
)

func TestImportScans(t *testing.T) {
	_, h, _, uploads, _ := newRenderTestRouter(t)
	dir := filepath.Dir(uploads)
	h.cfg.ImportDir = dir
	h.cfg.MaxUploadBytes = 1 << 20
	epub := buildRenderHandlerTestEPUB(t)
	write := func(name string, data []byte) {
		t.Helper()
		path := filepath.Join(dir, name)
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	write("shelf/book.EPUB", epub)
	write("copy.epub", epub)
	write("damaged.epub", []byte("damaged"))
	write("large.pdf", make([]byte, h.cfg.MaxUploadBytes+1))
	write("temp.epub.part", epub)
	write(".hidden.epub", epub)
	write(".trash/test.epub", epub)
	write("uploads/private.epub", epub)
	if err := os.Symlink(filepath.Join(dir, "copy.epub"), filepath.Join(dir, "link.epub")); err != nil {
		t.Fatal(err)
	}

	var prev map[string]importEntry
	check := func(want importCounts) {
		t.Helper()
		next, got, err := h.scanImports(t.Context(), prev)
		if err != nil || got != want {
			t.Fatalf("scan = %+v, %v, want %+v", got, err, want)
		}
		prev = next
	}
	check(importCounts{waiting: 3, failed: 1})
	write("shelf/book.EPUB", epub[:10])
	check(importCounts{added: 1, waiting: 1, failed: 2})
	write("shelf/book.EPUB", epub)
	check(importCounts{waiting: 1, failed: 2})
	check(importCounts{duplicates: 1, failed: 2})
	check(importCounts{failed: 2})
	write("damaged.epub", epub)
	check(importCounts{waiting: 1, failed: 1})
	check(importCounts{duplicates: 1, failed: 1})
	prev = nil
	check(importCounts{waiting: 3, failed: 1})
	check(importCounts{duplicates: 3, failed: 1})
	data, err := os.ReadFile(filepath.Join(dir, "shelf/book.EPUB"))
	if err != nil || !bytes.Equal(data, epub) {
		t.Fatal("source changed", err)
	}

	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, _, err := h.scanImports(ctx, prev); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled scan: %v", err)
	}
	h.cfg.ImportDir = filepath.Join(dir, "unmounted")
	if _, _, err := h.scanImports(t.Context(), prev); err == nil {
		t.Fatal("missing source accepted")
	}
}

func TestImportDiscardsChangedSource(t *testing.T) {
	_, h, db, uploads, _ := newRenderTestRouter(t)
	data := buildRenderHandlerTestEPUB(t)
	name := filepath.Join(t.TempDir(), "incoming.epub")
	if err := os.WriteFile(name, data, 0600); err != nil {
		t.Fatal(err)
	}
	file, err := os.Open(name)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	_, err = h.ingestBook(t.Context(), file, "incoming.epub", int64(len(data)),
		"epub", ".epub", func() bool { return false })
	if !errors.Is(err, errWriteBook) {
		t.Fatalf("changed source: %v", err)
	}
	if files, err := os.ReadDir(uploads); err != nil || len(files) != 0 {
		t.Fatalf("left temporary copies: %d, %v", len(files), err)
	}
	if summary, err := db.GetBookLibrarySummary(storage.PersonalLibrary); err != nil || summary.Total != 0 {
		t.Fatalf("published changed book: %d, %v", summary.Total, err)
	}
}

func TestImportWorker(t *testing.T) {
	_, h, db, _, _ := newRenderTestRouter(t)
	h.cfg.ImportDir = t.TempDir()
	h.cfg.ImportIntervalSeconds = 1
	name := filepath.Join(h.cfg.ImportDir, "new.epub")
	if err := os.WriteFile(name, buildRenderHandlerTestEPUB(t), 0600); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	done := make(chan struct{})
	go func() {
		defer close(done)
		h.WatchImports(ctx)
	}()
	for {
		select {
		case <-done:
			t.Fatal("worker stopped before import")
		case <-time.After(50 * time.Millisecond):
			books, err := db.ListBooksPaginated(storage.PersonalLibrary, 1, 2)
			if err != nil {
				t.Fatal(err)
			}
			if len(books) == 0 {
				continue
			}
			if len(books) > 1 {
				t.Fatal("duplicate import")
			}
			switch books[0].ProcessingState {
			case models.BookProcessingFailed:
				t.Fatal("imported book processing failed")
			case models.BookProcessingReady:
				cancel()
				select {
				case <-done:
					return
				case <-time.After(time.Second):
					t.Fatal("worker did not stop")
				}
			}
		}
	}
}
