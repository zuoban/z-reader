package handlers

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"go.etcd.io/bbolt"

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

// buildImportTestEPUB creates a deterministic uncompressed (zip.Store) EPUB so
// equal-length markers yield identical byte sizes and non-empty rootPrefix
// exercises nested-root EPUB normalization (where contentHash != sourceHash).
func buildImportTestEPUB(t *testing.T, rootPrefix, marker string) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	addStored := func(name string, data []byte) {
		w, err := zw.CreateHeader(&zip.FileHeader{
			Name:   rootPrefix + name,
			Method: zip.Store,
		})
		if err != nil {
			t.Fatalf("create %s: %v", name, err)
		}
		if _, err := w.Write(data); err != nil {
			t.Fatalf("write %s: %v", name, err)
		}
	}
	addStored("mimetype", []byte("application/epub+zip"))
	addStored("META-INF/container.xml", []byte(`<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`))
	addStored("OEBPS/content.opf", []byte(`<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>Title `+marker+`</dc:title>
    <dc:creator>Author `+marker+`</dc:creator>
  </metadata>
  <manifest><item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/></manifest>
  <spine><itemref idref="ch1"/></spine>
</package>`))
	addStored("OEBPS/ch1.xhtml", []byte(`<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Body `+marker+`</p></body></html>`))
	if err := zw.Close(); err != nil {
		t.Fatalf("close zip: %v", err)
	}
	return buf.Bytes()
}

func sha256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func waitImportBooksProcessed(t *testing.T, h *BooksHandler, db *storage.DB, wantCount int) []models.Book {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		books, err := db.ListBooksPaginated(storage.PersonalLibrary, 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		preview, _, err := h.TaskBacklog()
		if err != nil {
			t.Fatal(err)
		}
		ready := len(books) == wantCount && preview == 0
		for _, book := range books {
			if book.ProcessingState == models.BookProcessingPending {
				ready = false
				break
			}
		}
		if ready {
			return books
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %d imported books to finish processing (backlog=%d): %+v", wantCount, preview, books)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestImportRestartSkipsUploadWrites(t *testing.T) {
	_, h, db, uploads, _ := newRenderTestRouter(t)
	importDir := t.TempDir()
	h.cfg.ImportDir = importDir
	h.cfg.MaxUploadBytes = 2 << 20

	files := map[string][]byte{
		"a.epub":        buildImportTestEPUB(t, "", "BOOK-0001"),
		"nested/b.epub": buildImportTestEPUB(t, "", "BOOK-0002"),
		"c.epub":        buildImportTestEPUB(t, "", "BOOK-0003"),
	}
	var expectedLibraryBytes int64
	for rel, data := range files {
		full := filepath.Join(importDir, rel)
		if err := os.MkdirAll(filepath.Dir(full), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, data, 0600); err != nil {
			t.Fatal(err)
		}
		expectedLibraryBytes += int64(len(data))
	}

	var prev map[string]importEntry
	scan := func(want importCounts) {
		t.Helper()
		next, got, err := h.scanImports(t.Context(), prev)
		if err != nil || got != want {
			t.Fatalf("scan = %+v, %v; want %+v", got, err, want)
		}
		prev = next
	}

	filesBefore := uploadWriteFilesTotal.Load()
	bytesBefore := uploadWriteBytesTotal.Load()
	clock := newImportTestClock(time.Now().Add(10 * time.Second))
	counters := &importTestCounters{}
	t.Cleanup(h.setImportTestHooks(importTestHooks{
		nowFn:        clock.Now,
		readBytes:    &counters.readBytes,
		hashBytes:    &counters.hashBytes,
		fastPathHits: &counters.fastPathHits,
	}))
	scan(importCounts{waiting: 3})
	scan(importCounts{added: 3})
	initialFiles := uploadWriteFilesTotal.Load() - filesBefore
	initialBytes := uploadWriteBytesTotal.Load() - bytesBefore
	if initialFiles != 3 || initialBytes != expectedLibraryBytes {
		t.Fatalf("initial upload writes = %d files / %d bytes, want 3 / %d", initialFiles, initialBytes, expectedLibraryBytes)
	}
	// Let background metadata processing finish before snapshotting bbolt writes and locking uploads/.
	waitImportBooksProcessed(t, h, db, 3)

	// Simulate server restart (prev = nil) with uploads/ made read-only so any
	// temp-file write attempt would immediately fail.
	if err := os.Chmod(uploads, 0500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(uploads, 0700) })

	prev = nil
	clock.Advance(10 * time.Minute)
	counters.reset()
	filesBefore = uploadWriteFilesTotal.Load()
	bytesBefore = uploadWriteBytesTotal.Load()
	dbWritesBefore := db.Stats().TxStats.Write

	// Scan 1 after restart MUST preserve 2-scan stability check.
	scan(importCounts{waiting: 3})
	// Scan 2 after restart MUST classify all unchanged files as duplicates with 0 upload writes, 0 reads & 0 bbolt writes.
	scan(importCounts{duplicates: 3})

	restartFiles := uploadWriteFilesTotal.Load() - filesBefore
	restartBytes := uploadWriteBytesTotal.Load() - bytesBefore
	restartReadBytes := counters.readBytes.Load()
	dbWritesDelta := db.Stats().TxStats.Write - dbWritesBefore
	if restartFiles != 0 || restartBytes != 0 {
		t.Fatalf("restart wrote %d files / %d bytes to uploads/, want 0 / 0 (legacy would rewrite %d bytes)",
			restartFiles, restartBytes, expectedLibraryBytes)
	}
	if runtime.GOOS != "windows" && restartReadBytes != 0 {
		t.Fatalf("unchanged restart read %d bytes from IMPORT_DIR, want 0", restartReadBytes)
	}
	if dbWritesDelta != 0 {
		t.Fatalf("unchanged restart performed %d bbolt writes, want 0", dbWritesDelta)
	}
	t.Logf("restart duplicate volume: legacy=%d B writes -> new=%d B reads, %d B writes (%d files, %d bbolt writes)",
		expectedLibraryBytes, restartReadBytes, restartBytes, restartFiles, dbWritesDelta)

	// Touching mtime on an unchanged file still writes 0 bytes to uploads/ on restart.
	touched := time.Now().Add(-2 * time.Hour).Truncate(time.Second)
	if err := os.Chtimes(filepath.Join(importDir, "a.epub"), touched, touched); err != nil {
		t.Fatal(err)
	}
	prev = nil
	filesBefore = uploadWriteFilesTotal.Load()
	bytesBefore = uploadWriteBytesTotal.Load()
	scan(importCounts{waiting: 3})
	scan(importCounts{duplicates: 3})
	if uploadWriteFilesTotal.Load()-filesBefore != 0 || uploadWriteBytesTotal.Load()-bytesBefore != 0 {
		t.Fatalf("mtime-only change triggered upload writes")
	}

	// Dropping a brand-new duplicate copy (no path record yet) also writes 0 bytes to uploads/.
	if err := os.WriteFile(filepath.Join(importDir, "copy-of-a.epub"), files["a.epub"], 0600); err != nil {
		t.Fatal(err)
	}
	filesBefore = uploadWriteFilesTotal.Load()
	bytesBefore = uploadWriteBytesTotal.Load()
	scan(importCounts{waiting: 1})
	scan(importCounts{duplicates: 1})
	if uploadWriteFilesTotal.Load()-filesBefore != 0 || uploadWriteBytesTotal.Load()-bytesBefore != 0 {
		t.Fatalf("new duplicate copy triggered upload writes")
	}
}

func TestImportReimportsAfterLibraryDeletion(t *testing.T) {
	_, h, db, _, _ := newRenderTestRouter(t)
	importDir := t.TempDir()
	h.cfg.ImportDir = importDir
	h.cfg.MaxUploadBytes = 2 << 20

	epub := buildImportTestEPUB(t, "", "DEL-REIMP")
	if err := os.WriteFile(filepath.Join(importDir, "book.epub"), epub, 0600); err != nil {
		t.Fatal(err)
	}

	var prev map[string]importEntry
	scan := func(want importCounts) {
		t.Helper()
		next, got, err := h.scanImports(t.Context(), prev)
		if err != nil || got != want {
			t.Fatalf("scan = %+v, %v; want %+v", got, err, want)
		}
		prev = next
	}

	scan(importCounts{waiting: 1})
	scan(importCounts{added: 1})

	books, err := db.ListBooksPaginated(storage.PersonalLibrary, 0, 0)
	if err != nil || len(books) != 1 {
		t.Fatalf("books after initial import = %+v, %v", books, err)
	}
	originalID := books[0].ID

	// Delete the book from library, then simulate restart.
	if _, err := db.DeleteBook(originalID, storage.PersonalLibrary); err != nil {
		t.Fatal(err)
	}
	prev = nil
	scan(importCounts{waiting: 1})
	scan(importCounts{added: 1})

	books, err = db.ListBooksPaginated(storage.PersonalLibrary, 0, 0)
	if err != nil || len(books) != 1 || books[0].ID == originalID {
		t.Fatalf("books after delete+reimport = %+v, %v", books, err)
	}

	// Subsequent restart deduplicates with 0 upload writes.
	prev = nil
	bytesBefore := uploadWriteBytesTotal.Load()
	scan(importCounts{waiting: 1})
	scan(importCounts{duplicates: 1})
	if uploadWriteBytesTotal.Load()-bytesBefore != 0 {
		t.Fatalf("restart after reimport wrote bytes to uploads/")
	}
}

func TestImportDetectsSameSizeSameMtimeReplacement(t *testing.T) {
	_, h, db, _, _ := newRenderTestRouter(t)
	importDir := t.TempDir()
	h.cfg.ImportDir = importDir
	h.cfg.MaxUploadBytes = 2 << 20

	epubA := buildImportTestEPUB(t, "", "CONTENT-AAAA")
	epubB := buildImportTestEPUB(t, "", "CONTENT-BBBB")
	if len(epubA) != len(epubB) || bytes.Equal(epubA, epubB) {
		t.Fatalf("expected equal-size distinct EPUBs, got len %d vs %d", len(epubA), len(epubB))
	}
	damaged := bytes.Repeat([]byte("X"), len(epubA))

	target := filepath.Join(importDir, "book.epub")
	fixedTime := time.Date(2026, 4, 1, 12, 0, 0, 0, time.UTC)

	writeFixed := func(data []byte) {
		t.Helper()
		if err := os.WriteFile(target, data, 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(target, fixedTime, fixedTime); err != nil {
			t.Fatal(err)
		}
		info, err := os.Stat(target)
		if err != nil || info.Size() != int64(len(epubA)) || !info.ModTime().Equal(fixedTime) {
			t.Fatalf("unexpected stat after writeFixed: %+v, %v", info, err)
		}
	}

	var prev map[string]importEntry
	scan := func(want importCounts) {
		t.Helper()
		next, got, err := h.scanImports(t.Context(), prev)
		if err != nil || got != want {
			t.Fatalf("scan = %+v, %v; want %+v", got, err, want)
		}
		prev = next
	}

	// 1. Import epubA.
	writeFixed(epubA)
	scan(importCounts{waiting: 1})
	scan(importCounts{added: 1})

	// 2. Replace with epubB of exact same name, exact same size, exact same mtime -> must import!
	writeFixed(epubB)
	prev = nil
	scan(importCounts{waiting: 1})
	scan(importCounts{added: 1})

	books, err := db.ListBooksPaginated(storage.PersonalLibrary, 0, 0)
	if err != nil || len(books) != 2 {
		t.Fatalf("expected 2 books after same-size/same-mtime valid replacement, got %d (%v)", len(books), err)
	}

	// 3. Replace with damaged bytes of exact same name, exact same size, exact same mtime -> must fail & clear stale record!
	writeFixed(damaged)
	prev = nil
	scan(importCounts{waiting: 1})
	scan(importCounts{failed: 1})

	rec, err := db.GetImportDedupRecord(importDir, "book.epub")
	if err != nil || rec != nil {
		t.Fatalf("expected stale dedup record cleared after damaged replacement, got %+v, %v", rec, err)
	}
}

func TestImportRejectsCrossFormatHashCollision(t *testing.T) {
	_, h, db, _, _ := newRenderTestRouter(t)
	importDir := t.TempDir()
	h.cfg.ImportDir = importDir
	h.cfg.MaxUploadBytes = 2 << 20

	epub := buildImportTestEPUB(t, "", "CROSS-FMT")
	if err := os.WriteFile(filepath.Join(importDir, "real.epub"), epub, 0600); err != nil {
		t.Fatal(err)
	}

	var prev map[string]importEntry
	scan := func(want importCounts) {
		t.Helper()
		next, got, err := h.scanImports(t.Context(), prev)
		if err != nil || got != want {
			t.Fatalf("scan = %+v, %v; want %+v", got, err, want)
		}
		prev = next
	}

	scan(importCounts{waiting: 1})
	scan(importCounts{added: 1})
	waitImportBooksProcessed(t, h, db, 1)

	// Same exact EPUB bytes renamed to .pdf must NOT be treated as a duplicate PDF!
	if err := os.WriteFile(filepath.Join(importDir, "spoof.pdf"), epub, 0600); err != nil {
		t.Fatal(err)
	}
	scan(importCounts{waiting: 1})
	scan(importCounts{failed: 1})
}

func TestImportNestedRootEPUBRestartSkipsUploadWrites(t *testing.T) {
	_, h, db, uploads, _ := newRenderTestRouter(t)
	importDir := t.TempDir()
	h.cfg.ImportDir = importDir
	h.cfg.MaxUploadBytes = 2 << 20

	nestedEPUB := buildImportTestEPUB(t, "nested-book.epub/", "NESTED-01")
	sourceHash := sha256Hex(nestedEPUB)
	if err := os.WriteFile(filepath.Join(importDir, "nested.epub"), nestedEPUB, 0600); err != nil {
		t.Fatal(err)
	}

	clock := newImportTestClock(time.Now().Add(10 * time.Second))
	counters := &importTestCounters{}
	t.Cleanup(h.setImportTestHooks(importTestHooks{
		nowFn:        clock.Now,
		readBytes:    &counters.readBytes,
		hashBytes:    &counters.hashBytes,
		fastPathHits: &counters.fastPathHits,
	}))

	var prev map[string]importEntry
	scan := func(want importCounts) {
		t.Helper()
		next, got, err := h.scanImports(t.Context(), prev)
		if err != nil || got != want {
			t.Fatalf("scan = %+v, %v; want %+v", got, err, want)
		}
		prev = next
	}

	scan(importCounts{waiting: 1})
	scan(importCounts{added: 1})

	books := waitImportBooksProcessed(t, h, db, 1)
	if books[0].ContentHash == "" || books[0].ContentHash == sourceHash {
		t.Fatalf("expected nested-root EPUB normalization to yield contentHash != sourceHash (%q)", sourceHash)
	}

	rec, err := db.GetImportDedupRecord(importDir, "nested.epub")
	if err != nil || rec == nil || rec.SourceHash != sourceHash || rec.ContentHash != books[0].ContentHash {
		t.Fatalf("persisted nested EPUB record = %+v, %v", rec, err)
	}

	// Lock uploads/ read-only and simulate restart.
	if err := os.Chmod(uploads, 0500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(uploads, 0700) })

	prev = nil
	clock.Advance(10 * time.Minute)
	counters.reset()
	filesBefore := uploadWriteFilesTotal.Load()
	bytesBefore := uploadWriteBytesTotal.Load()
	dbWritesBefore := db.Stats().TxStats.Write
	scan(importCounts{waiting: 1})
	scan(importCounts{duplicates: 1})
	if uploadWriteFilesTotal.Load()-filesBefore != 0 || uploadWriteBytesTotal.Load()-bytesBefore != 0 {
		t.Fatalf("nested-root EPUB restart wrote to uploads/")
	}
	if runtime.GOOS != "windows" && counters.readBytes.Load() != 0 {
		t.Fatalf("nested-root EPUB unchanged restart read %d bytes, want 0", counters.readBytes.Load())
	}
	if db.Stats().TxStats.Write-dbWritesBefore != 0 {
		t.Fatalf("nested-root EPUB unchanged restart performed bbolt writes")
	}

	// A second copy of the same nested-root EPUB (no path record yet) also skips
	// upload copy/fsync and ZIP re-normalization via persisted sourceHash->contentHash mapping!
	if err := os.WriteFile(filepath.Join(importDir, "nested-copy.epub"), nestedEPUB, 0600); err != nil {
		t.Fatal(err)
	}
	filesBefore = uploadWriteFilesTotal.Load()
	bytesBefore = uploadWriteBytesTotal.Load()
	scan(importCounts{waiting: 1})
	scan(importCounts{duplicates: 1})
	if uploadWriteFilesTotal.Load()-filesBefore != 0 || uploadWriteBytesTotal.Load()-bytesBefore != 0 {
		t.Fatalf("nested-root EPUB copy wrote to uploads/")
	}

	// Restore uploads/, delete book from library, and confirm re-import still works.
	if err := os.Chmod(uploads, 0700); err != nil {
		t.Fatal(err)
	}
	if _, err := db.DeleteBook(books[0].ID, storage.PersonalLibrary); err != nil {
		t.Fatal(err)
	}
	prev = nil
	scan(importCounts{waiting: 2})
	scan(importCounts{added: 1, duplicates: 1})
}

func TestImportModifiedFileWaitsThenImports(t *testing.T) {
	_, h, db, _, _ := newRenderTestRouter(t)
	importDir := t.TempDir()
	h.cfg.ImportDir = importDir
	h.cfg.MaxUploadBytes = 2 << 20

	epubA := buildImportTestEPUB(t, "", "VER-1")
	epubB := buildImportTestEPUB(t, "", "VER-2-LONGER")
	target := filepath.Join(importDir, "evolving.epub")

	var prev map[string]importEntry
	scan := func(want importCounts) {
		t.Helper()
		next, got, err := h.scanImports(t.Context(), prev)
		if err != nil || got != want {
			t.Fatalf("scan = %+v, %v; want %+v", got, err, want)
		}
		prev = next
	}

	if err := os.WriteFile(target, epubA, 0600); err != nil {
		t.Fatal(err)
	}
	scan(importCounts{waiting: 1})
	scan(importCounts{added: 1})

	// Modify file normally without restart: stability check waits one scan, then imports new version.
	if err := os.WriteFile(target, epubB, 0600); err != nil {
		t.Fatal(err)
	}
	scan(importCounts{waiting: 1})
	scan(importCounts{added: 1})

	books, err := db.ListBooksPaginated(storage.PersonalLibrary, 0, 0)
	if err != nil || len(books) != 2 {
		t.Fatalf("expected 2 books after modification import, got %d (%v)", len(books), err)
	}
}

type importTestClock struct {
	mu  sync.Mutex
	now time.Time
}

func newImportTestClock(start time.Time) *importTestClock {
	return &importTestClock{now: start}
}

func (c *importTestClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *importTestClock) Advance(d time.Duration) time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = c.now.Add(d)
	return c.now
}

func (c *importTestClock) Set(t time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = t
}

type importTestCounters struct {
	readBytes    atomic.Int64
	hashBytes    atomic.Int64
	fastPathHits atomic.Int64
}

func (c *importTestCounters) reset() {
	c.readBytes.Store(0)
	c.hashBytes.Store(0)
	c.fastPathHits.Store(0)
}

// buildPaddedImportTestEPUB creates a deterministic uncompressed EPUB with
// predictable size so same-length markers produce byte-identical file sizes.
func buildPaddedImportTestEPUB(t *testing.T, rootPrefix, marker string, padBytes int) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	addStored := func(name string, data []byte) {
		w, err := zw.CreateHeader(&zip.FileHeader{
			Name:   rootPrefix + name,
			Method: zip.Store,
		})
		if err != nil {
			t.Fatalf("create %s: %v", name, err)
		}
		if _, err := w.Write(data); err != nil {
			t.Fatalf("write %s: %v", name, err)
		}
	}
	padding := strings.Repeat("a", padBytes)
	addStored("mimetype", []byte("application/epub+zip"))
	addStored("META-INF/container.xml", []byte(`<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`))
	addStored("OEBPS/content.opf", []byte(`<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>Title `+marker+`</dc:title>
    <dc:creator>Author `+marker+`</dc:creator>
  </metadata>
  <manifest><item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/></manifest>
  <spine><itemref idref="ch1"/></spine>
</package>`))
	addStored("OEBPS/ch1.xhtml", []byte(`<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Body `+marker+` `+padding+`</p></body></html>`))
	if err := zw.Close(); err != nil {
		t.Fatalf("close zip: %v", err)
	}
	return buf.Bytes()
}

type stubImportFileInfo struct {
	name    string
	size    int64
	modTime time.Time
	sys     any
}

func (s stubImportFileInfo) Name() string       { return s.name }
func (s stubImportFileInfo) Size() int64        { return s.size }
func (s stubImportFileInfo) Mode() fs.FileMode  { return 0600 }
func (s stubImportFileInfo) ModTime() time.Time { return s.modTime }
func (s stubImportFileInfo) IsDir() bool        { return false }
func (s stubImportFileInfo) Sys() any           { return s.sys }

func TestInspectImportFileIdentity(t *testing.T) {
	if id := inspectImportFileIdentity(nil); id.Strong || id.Inode != 0 || id.CtimeUnixNano != 0 {
		t.Fatalf("nil FileInfo identity = %+v, want weak zero value", id)
	}
	stub := stubImportFileInfo{name: "stub.epub", size: 123, modTime: time.Now(), sys: nil}
	if id := inspectImportFileIdentity(stub); id.Strong || id.Inode != 0 || id.CtimeUnixNano != 0 {
		t.Fatalf("non-Stat_t FileInfo identity = %+v, want weak zero value", id)
	}

	path := filepath.Join(t.TempDir(), "real.epub")
	if err := os.WriteFile(path, []byte("payload"), 0600); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	id := inspectImportFileIdentity(info)
	if runtime.GOOS == "windows" {
		if id.Strong {
			t.Fatalf("non-unix identity should not be strong: %+v", id)
		}
		return
	}
	if !id.Strong || id.Inode == 0 || id.CtimeUnixNano <= 0 {
		t.Fatalf("unix file identity = %+v, want Strong=true with non-zero Inode and CtimeUnixNano", id)
	}
}

func TestImportRestartZeroReadFastPath(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("strong unix identity fast path requires unix")
	}
	_, h, db, uploads, _ := newRenderTestRouter(t)
	importDir := t.TempDir()
	h.cfg.ImportDir = importDir
	h.cfg.MaxUploadBytes = 4 << 20

	var totalFileBytes int64
	for i := 1; i <= 5; i++ {
		data := buildPaddedImportTestEPUB(t, "", fmt.Sprintf("FAST-%04d", i), 16*1024)
		totalFileBytes += int64(len(data))
		rel := fmt.Sprintf("book-%02d.epub", i)
		if err := os.WriteFile(filepath.Join(importDir, rel), data, 0600); err != nil {
			t.Fatal(err)
		}
	}

	clock := newImportTestClock(time.Now().Add(10 * time.Second))
	counters := &importTestCounters{}
	t.Cleanup(h.setImportTestHooks(importTestHooks{
		nowFn:        clock.Now,
		readBytes:    &counters.readBytes,
		hashBytes:    &counters.hashBytes,
		fastPathHits: &counters.fastPathHits,
	}))

	var prev map[string]importEntry
	scan := func(want importCounts) {
		t.Helper()
		next, got, err := h.scanImports(t.Context(), prev)
		if err != nil || got != want {
			t.Fatalf("scan = %+v, %v; want %+v", got, err, want)
		}
		prev = next
	}

	// Cold initial import reads every file (hash + ingest).
	uploadBefore := uploadWriteBytesTotal.Load()
	scan(importCounts{waiting: 5})
	if counters.readBytes.Load() != 0 {
		t.Fatalf("stability scan 1 read %d bytes, want 0", counters.readBytes.Load())
	}
	scan(importCounts{added: 5})
	coldReadBytes := counters.readBytes.Load()
	coldHashBytes := counters.hashBytes.Load()
	coldUploadBytes := uploadWriteBytesTotal.Load() - uploadBefore
	if coldHashBytes != totalFileBytes {
		t.Fatalf("cold hash bytes = %d, want %d", coldHashBytes, totalFileBytes)
	}
	if coldReadBytes < totalFileBytes*2 {
		t.Fatalf("cold read bytes = %d, want >= %d", coldReadBytes, totalFileBytes*2)
	}
	if counters.fastPathHits.Load() != 0 {
		t.Fatalf("cold fastPathHits = %d, want 0", counters.fastPathHits.Load())
	}

	for i := 1; i <= 5; i++ {
		rel := fmt.Sprintf("book-%02d.epub", i)
		rec, err := db.GetImportDedupRecord(importDir, rel)
		if err != nil || rec == nil {
			t.Fatalf("record for %s = %+v, %v", rel, rec, err)
		}
		if !rec.IdentityStrong || rec.Inode == 0 || rec.CtimeUnixNano <= 0 ||
			rec.VerifiedAtUnixNano != clock.Now().UnixNano() {
			t.Fatalf("record %s missing strong identity/verification: %+v", rel, rec)
		}
	}

	waitImportBooksProcessed(t, h, db, 5)
	if err := os.Chmod(uploads, 0500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(uploads, 0700) })

	// Simulated server restart: 0 bytes read, 0 bytes hashed, 0 upload writes, 0 bbolt writes.
	prev = nil
	clock.Advance(time.Hour)
	counters.reset()
	uploadBefore = uploadWriteBytesTotal.Load()
	dbWritesBefore := db.Stats().TxStats.Write
	scan(importCounts{waiting: 5})
	scan(importCounts{duplicates: 5})

	restartReadBytes := counters.readBytes.Load()
	restartHashBytes := counters.hashBytes.Load()
	restartFastHits := counters.fastPathHits.Load()
	restartUploadBytes := uploadWriteBytesTotal.Load() - uploadBefore
	dbWritesDelta := db.Stats().TxStats.Write - dbWritesBefore

	if restartReadBytes != 0 || restartHashBytes != 0 || restartFastHits != 5 {
		t.Fatalf("restart fast path read=%d B, hash=%d B, hits=%d; want 0 B, 0 B, 5",
			restartReadBytes, restartHashBytes, restartFastHits)
	}
	if restartUploadBytes != 0 || dbWritesDelta != 0 {
		t.Fatalf("restart uploadBytes=%d, dbWrites=%d; want 0, 0", restartUploadBytes, dbWritesDelta)
	}
	t.Logf("unchanged restart comparison (5 files, %d B total): cold read=%d B (hash=%d B, upload=%d B) -> restart read=%d B (hash=%d B, fastPathHits=%d, upload=%d B, dbWrites=%d)",
		totalFileBytes, coldReadBytes, coldHashBytes, coldUploadBytes,
		restartReadBytes, restartHashBytes, restartFastHits, restartUploadBytes, dbWritesDelta)
}

func TestImportMixedScenarioRestartMeasuredReadBytes(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("strong unix identity fast path requires unix")
	}
	_, h, db, _, _ := newRenderTestRouter(t)
	importDir := t.TempDir()
	h.cfg.ImportDir = importDir
	h.cfg.MaxUploadBytes = 4 << 20

	const padBytes = 16 * 1024
	fixedTime := time.Now().Add(-10 * time.Minute).Truncate(time.Second)

	writeFileWithMtime := func(rel string, data []byte, mtime *time.Time) fs.FileInfo {
		t.Helper()
		full := filepath.Join(importDir, rel)
		if err := os.WriteFile(full, data, 0600); err != nil {
			t.Fatal(err)
		}
		if mtime != nil {
			if err := os.Chtimes(full, *mtime, *mtime); err != nil {
				t.Fatal(err)
			}
		}
		info, err := os.Stat(full)
		if err != nil {
			t.Fatal(err)
		}
		return info
	}

	var unchanged20Bytes int64
	for i := 1; i <= 20; i++ {
		data := buildPaddedImportTestEPUB(t, "", fmt.Sprintf("KEEP-%04d-V1", i), padBytes)
		unchanged20Bytes += int64(len(data))
		writeFileWithMtime(fmt.Sprintf("unchanged-%02d.epub", i), data, nil)
	}

	atomicOrig := make([]fs.FileInfo, 2)
	for i := 0; i < 2; i++ {
		data := buildPaddedImportTestEPUB(t, "", fmt.Sprintf("ATOM-%04d-V1", i+1), padBytes)
		atomicOrig[i] = writeFileWithMtime(fmt.Sprintf("atomic-%02d.epub", i+1), data, &fixedTime)
	}

	inplaceOrigData := buildPaddedImportTestEPUB(t, "", "INPL-0001-V1", padBytes)
	inplaceOrigInfo := writeFileWithMtime("inplace-01.epub", inplaceOrigData, &fixedTime)
	inplaceOrigID := inspectImportFileIdentity(inplaceOrigInfo)

	deletedData := buildPaddedImportTestEPUB(t, "", "DELE-0001-V1", padBytes)
	deletedHash := sha256Hex(deletedData)
	writeFileWithMtime("deleted-01.epub", deletedData, nil)

	clock := newImportTestClock(time.Now().Add(10 * time.Second))
	counters := &importTestCounters{}
	t.Cleanup(h.setImportTestHooks(importTestHooks{
		nowFn:        clock.Now,
		readBytes:    &counters.readBytes,
		hashBytes:    &counters.hashBytes,
		fastPathHits: &counters.fastPathHits,
	}))

	var prev map[string]importEntry
	scan := func(want importCounts) {
		t.Helper()
		next, got, err := h.scanImports(t.Context(), prev)
		if err != nil || got != want {
			t.Fatalf("scan = %+v, %v; want %+v", got, err, want)
		}
		prev = next
	}

	// Cold initial import of 24 books.
	scan(importCounts{waiting: 24})
	scan(importCounts{added: 24})
	coldReadBytes := counters.readBytes.Load()
	coldHashBytes := counters.hashBytes.Load()
	waitImportBooksProcessed(t, h, db, 24)

	// Ensure real kernel ctime tick advances before in-place overwrite.
	time.Sleep(15 * time.Millisecond)

	var active5Bytes int64
	expectedNewHashes := make([]string, 0, 5)

	// 1. 2 atomic rename replacements with identical size & identical mtime.
	for i := 0; i < 2; i++ {
		rel := fmt.Sprintf("atomic-%02d.epub", i+1)
		newData := buildPaddedImportTestEPUB(t, "", fmt.Sprintf("ATOM-%04d-V2", i+1), padBytes)
		if int64(len(newData)) != atomicOrig[i].Size() {
			t.Fatalf("atomic %s size changed: %d vs %d", rel, len(newData), atomicOrig[i].Size())
		}
		tmpPath := filepath.Join(importDir, fmt.Sprintf(".%s.tmp", rel))
		dstPath := filepath.Join(importDir, rel)
		if err := os.WriteFile(tmpPath, newData, 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(tmpPath, fixedTime, fixedTime); err != nil {
			t.Fatal(err)
		}
		if err := os.Rename(tmpPath, dstPath); err != nil {
			t.Fatal(err)
		}
		afterInfo, err := os.Stat(dstPath)
		if err != nil {
			t.Fatal(err)
		}
		if afterInfo.Size() != atomicOrig[i].Size() || !afterInfo.ModTime().Equal(fixedTime) {
			t.Fatalf("atomic %s stat mismatch: %+v", rel, afterInfo)
		}
		if inspectImportFileIdentity(afterInfo).Inode == inspectImportFileIdentity(atomicOrig[i]).Inode {
			t.Fatalf("expected atomic rename on %s to allocate a new inode", rel)
		}
		active5Bytes += int64(len(newData))
		expectedNewHashes = append(expectedNewHashes, sha256Hex(newData))
	}

	// 2. 1 in-place overwrite + Chtimes forged mtime (same inode, same size, same mtime, new ctime).
	inplaceNewData := buildPaddedImportTestEPUB(t, "", "INPL-0001-V2", padBytes)
	if len(inplaceNewData) != len(inplaceOrigData) {
		t.Fatalf("inplace size changed: %d vs %d", len(inplaceNewData), len(inplaceOrigData))
	}
	inplaceAfterInfo := writeFileWithMtime("inplace-01.epub", inplaceNewData, &fixedTime)
	inplaceAfterID := inspectImportFileIdentity(inplaceAfterInfo)
	if inplaceAfterInfo.Size() != inplaceOrigInfo.Size() || !inplaceAfterInfo.ModTime().Equal(fixedTime) {
		t.Fatalf("inplace stat mismatch: %+v", inplaceAfterInfo)
	}
	if inplaceAfterID.Inode != inplaceOrigID.Inode {
		t.Fatalf("expected in-place overwrite to preserve inode (%d -> %d)", inplaceOrigID.Inode, inplaceAfterID.Inode)
	}
	if inplaceAfterID.CtimeUnixNano == inplaceOrigID.CtimeUnixNano {
		t.Fatalf("expected in-place overwrite to advance ctime (%d)", inplaceOrigID.CtimeUnixNano)
	}
	active5Bytes += int64(len(inplaceNewData))
	expectedNewHashes = append(expectedNewHashes, sha256Hex(inplaceNewData))

	// 3. 1 deleted target book in library (file on disk untouched).
	deletedBook, err := db.FindBookByContentHash(storage.PersonalLibrary, deletedHash)
	if err != nil || deletedBook == nil {
		t.Fatalf("lookup deleted target book = %+v, %v", deletedBook, err)
	}
	if _, err := db.DeleteBook(deletedBook.ID, storage.PersonalLibrary); err != nil {
		t.Fatal(err)
	}
	active5Bytes += int64(len(deletedData))
	expectedNewHashes = append(expectedNewHashes, deletedHash)

	// 4. 1 brand-new book dropped into IMPORT_DIR.
	brandNewData := buildPaddedImportTestEPUB(t, "", "NEWB-0001-V1", padBytes)
	writeFileWithMtime("added-01.epub", brandNewData, nil)
	active5Bytes += int64(len(brandNewData))
	expectedNewHashes = append(expectedNewHashes, sha256Hex(brandNewData))

	// Simulated restart with 20 unchanged + 5 active (2 atomic + 1 inplace + 1 deleted + 1 new).
	prev = nil
	clock.Advance(time.Hour)
	counters.reset()
	uploadBefore := uploadWriteBytesTotal.Load()

	scan(importCounts{waiting: 25})
	if counters.readBytes.Load() != 0 {
		t.Fatalf("restart scan 1 read %d bytes, want 0", counters.readBytes.Load())
	}
	scan(importCounts{added: 5, duplicates: 20})

	restartReadBytes := counters.readBytes.Load()
	restartHashBytes := counters.hashBytes.Load()
	restartFastHits := counters.fastPathHits.Load()
	restartUploadBytes := uploadWriteBytesTotal.Load() - uploadBefore

	if restartFastHits != 20 {
		t.Fatalf("mixed restart fastPathHits = %d, want 20", restartFastHits)
	}
	if restartHashBytes != active5Bytes {
		t.Fatalf("mixed restart hashBytes = %d, want %d (20 unchanged books = %d B must read 0 B)",
			restartHashBytes, active5Bytes, unchanged20Bytes)
	}
	if restartUploadBytes != active5Bytes {
		t.Fatalf("mixed restart uploadBytes = %d, want %d", restartUploadBytes, active5Bytes)
	}
	if restartReadBytes >= coldReadBytes {
		t.Fatalf("mixed restart readBytes (%d) did not shrink below cold readBytes (%d)",
			restartReadBytes, coldReadBytes)
	}

	// Confirm every active file was genuinely imported into the library.
	for _, hHex := range expectedNewHashes {
		book, err := db.FindBookByContentHash(storage.PersonalLibrary, hHex)
		if err != nil || book == nil {
			t.Fatalf("expected active book hash %s in library, got %+v, %v", hHex, book, err)
		}
	}
	books, err := db.ListBooksPaginated(storage.PersonalLibrary, 0, 0)
	if err != nil || len(books) != 28 {
		t.Fatalf("library book count after mixed restart = %d (%v), want 28", len(books), err)
	}
	waitImportBooksProcessed(t, h, db, 28)

	// Next restart with all 25 files settled reads 0 B total.
	prev = nil
	clock.Advance(10 * time.Minute)
	counters.reset()
	uploadBefore = uploadWriteBytesTotal.Load()
	dbWritesBefore := db.Stats().TxStats.Write
	scan(importCounts{waiting: 25})
	scan(importCounts{duplicates: 25})
	settledReadBytes := counters.readBytes.Load()
	if settledReadBytes != 0 || counters.hashBytes.Load() != 0 || counters.fastPathHits.Load() != 25 ||
		uploadWriteBytesTotal.Load()-uploadBefore != 0 || db.Stats().TxStats.Write-dbWritesBefore != 0 {
		t.Fatalf("settled restart read=%d B, hash=%d B, hits=%d, uploads=%d, dbWrites=%d; want 0, 0, 25, 0, 0",
			settledReadBytes, counters.hashBytes.Load(), counters.fastPathHits.Load(),
			uploadWriteBytesTotal.Load()-uploadBefore, db.Stats().TxStats.Write-dbWritesBefore)
	}

	fullHashBaseline := unchanged20Bytes + active5Bytes
	t.Logf("mixed restart measured bytes (20 unchanged [%d B] + 2 atomic + 1 inplace + 1 deleted + 1 new [%d B]): cold(24)=%d B read (%d B hash); restart(25)=%d B read (%d B hash vs %d B full-hash baseline, saved %d B = %.1f%% hash reads, fastPathHits=%d); next settled restart(25)=%d B read",
		unchanged20Bytes, active5Bytes, coldReadBytes, coldHashBytes,
		restartReadBytes, restartHashBytes, fullHashBaseline, unchanged20Bytes,
		float64(unchanged20Bytes)*100/float64(fullHashBaseline), restartFastHits, settledReadBytes)
}

func TestImportSameSizeSameMtimeAtomicAndInPlace(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("strong unix identity requires unix")
	}
	_, h, db, _, _ := newRenderTestRouter(t)
	importDir := t.TempDir()
	h.cfg.ImportDir = importDir
	h.cfg.MaxUploadBytes = 4 << 20

	epubV1 := buildPaddedImportTestEPUB(t, "", "SAME-SIZE-V1", 8*1024)
	epubV2 := buildPaddedImportTestEPUB(t, "", "SAME-SIZE-V2", 8*1024)
	epubV3 := buildPaddedImportTestEPUB(t, "", "SAME-SIZE-V3", 8*1024)
	epubV4 := buildPaddedImportTestEPUB(t, "", "SAME-SIZE-V4", 8*1024)
	if len(epubV1) != len(epubV2) || len(epubV2) != len(epubV3) || len(epubV3) != len(epubV4) {
		t.Fatalf("expected equal-size EPUB variants")
	}

	target := filepath.Join(importDir, "book.epub")
	fixedTime := time.Date(2026, 4, 1, 12, 0, 0, 0, time.UTC)

	writeInPlace := func(data []byte) fs.FileInfo {
		t.Helper()
		if err := os.WriteFile(target, data, 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(target, fixedTime, fixedTime); err != nil {
			t.Fatal(err)
		}
		info, err := os.Stat(target)
		if err != nil {
			t.Fatal(err)
		}
		return info
	}

	writeAtomic := func(data []byte) fs.FileInfo {
		t.Helper()
		tmp := filepath.Join(importDir, ".book.epub.tmp")
		if err := os.WriteFile(tmp, data, 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(tmp, fixedTime, fixedTime); err != nil {
			t.Fatal(err)
		}
		if err := os.Rename(tmp, target); err != nil {
			t.Fatal(err)
		}
		info, err := os.Stat(target)
		if err != nil {
			t.Fatal(err)
		}
		return info
	}

	clock := newImportTestClock(time.Now().Add(10 * time.Second))
	counters := &importTestCounters{}
	t.Cleanup(h.setImportTestHooks(importTestHooks{
		nowFn:        clock.Now,
		readBytes:    &counters.readBytes,
		hashBytes:    &counters.hashBytes,
		fastPathHits: &counters.fastPathHits,
	}))

	var prev map[string]importEntry
	scan := func(want importCounts) {
		t.Helper()
		next, got, err := h.scanImports(t.Context(), prev)
		if err != nil || got != want {
			t.Fatalf("scan = %+v, %v; want %+v", got, err, want)
		}
		prev = next
	}

	// 1. Initial import of V1 (fast-path-eligible).
	v1Info := writeInPlace(epubV1)
	v1ID := inspectImportFileIdentity(v1Info)
	scan(importCounts{waiting: 1})
	scan(importCounts{added: 1})

	// Sanity check: unchanged restart hits 0-byte fast path.
	prev = nil
	clock.Advance(time.Minute)
	counters.reset()
	scan(importCounts{waiting: 1})
	scan(importCounts{duplicates: 1})
	if counters.readBytes.Load() != 0 || counters.fastPathHits.Load() != 1 {
		t.Fatalf("expected fast path before mutation, got read=%d hits=%d",
			counters.readBytes.Load(), counters.fastPathHits.Load())
	}

	// 2. Atomic rename replacement with V2 (same size, same mtime, new inode+ctime) across restart.
	time.Sleep(15 * time.Millisecond)
	v2Info := writeAtomic(epubV2)
	v2ID := inspectImportFileIdentity(v2Info)
	if v2Info.Size() != v1Info.Size() || !v2Info.ModTime().Equal(fixedTime) || v2ID.Inode == v1ID.Inode {
		t.Fatalf("atomic replacement precondition failed: v1=%+v v2=%+v", v1ID, v2ID)
	}
	prev = nil
	clock.Advance(time.Minute)
	counters.reset()
	scan(importCounts{waiting: 1})
	scan(importCounts{added: 1})
	if counters.fastPathHits.Load() != 0 || counters.hashBytes.Load() != int64(len(epubV2)) {
		t.Fatalf("atomic replacement fastPathHits=%d hashBytes=%d", counters.fastPathHits.Load(), counters.hashBytes.Load())
	}

	// 3. In-place overwrite + Chtimes with V3 (same inode, same size, same mtime, new ctime) across restart.
	time.Sleep(15 * time.Millisecond)
	v3Info := writeInPlace(epubV3)
	v3ID := inspectImportFileIdentity(v3Info)
	if v3Info.Size() != v2Info.Size() || !v3Info.ModTime().Equal(fixedTime) ||
		v3ID.Inode != v2ID.Inode || v3ID.CtimeUnixNano == v2ID.CtimeUnixNano {
		t.Fatalf("in-place replacement precondition failed: v2=%+v v3=%+v", v2ID, v3ID)
	}
	prev = nil
	clock.Advance(time.Minute)
	counters.reset()
	scan(importCounts{waiting: 1})
	scan(importCounts{added: 1})
	if counters.fastPathHits.Load() != 0 || counters.hashBytes.Load() != int64(len(epubV3)) {
		t.Fatalf("in-place replacement fastPathHits=%d hashBytes=%d", counters.fastPathHits.Load(), counters.hashBytes.Load())
	}

	// 4. In-place overwrite + Chtimes with V4 WITHOUT restart (steady-state watcher detects ctime change).
	time.Sleep(15 * time.Millisecond)
	v4Info := writeInPlace(epubV4)
	v4ID := inspectImportFileIdentity(v4Info)
	if v4ID.Inode != v3ID.Inode || v4ID.CtimeUnixNano == v3ID.CtimeUnixNano {
		t.Fatalf("steady-state in-place precondition failed: v3=%+v v4=%+v", v3ID, v4ID)
	}
	clock.Advance(time.Minute)
	scan(importCounts{waiting: 1})
	scan(importCounts{added: 1})

	books, err := db.ListBooksPaginated(storage.PersonalLibrary, 0, 0)
	if err != nil || len(books) != 4 {
		t.Fatalf("expected 4 distinct imported books, got %d (%v)", len(books), err)
	}
}

func TestImportWeakMetadataMountAlwaysHashes(t *testing.T) {
	_, h, db, _, _ := newRenderTestRouter(t)
	importDir := t.TempDir()
	h.cfg.ImportDir = importDir
	h.cfg.MaxUploadBytes = 4 << 20

	epubA := buildPaddedImportTestEPUB(t, "", "WEAK-MOUNT-A", 8*1024)
	epubB := buildPaddedImportTestEPUB(t, "", "WEAK-MOUNT-B", 8*1024)
	target := filepath.Join(importDir, "smb-book.epub")
	fixedTime := time.Date(2026, 4, 1, 12, 0, 0, 0, time.UTC)

	writeFixed := func(data []byte) {
		t.Helper()
		if err := os.WriteFile(target, data, 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(target, fixedTime, fixedTime); err != nil {
			t.Fatal(err)
		}
	}
	writeFixed(epubA)

	clock := newImportTestClock(time.Now().Add(10 * time.Second))
	counters := &importTestCounters{}
	// Simulate weak SMB/FAT mount with no reliable inode or ctime.
	t.Cleanup(h.setImportTestHooks(importTestHooks{
		nowFn: clock.Now,
		identityFn: func(fs.FileInfo) importFileIdentity {
			return importFileIdentity{Strong: false}
		},
		readBytes:    &counters.readBytes,
		hashBytes:    &counters.hashBytes,
		fastPathHits: &counters.fastPathHits,
	}))

	var prev map[string]importEntry
	scan := func(want importCounts) {
		t.Helper()
		next, got, err := h.scanImports(t.Context(), prev)
		if err != nil || got != want {
			t.Fatalf("scan = %+v, %v; want %+v", got, err, want)
		}
		prev = next
	}

	scan(importCounts{waiting: 1})
	scan(importCounts{added: 1})
	waitImportBooksProcessed(t, h, db, 1)

	rec, err := db.GetImportDedupRecord(importDir, "smb-book.epub")
	if err != nil || rec == nil || rec.IdentityStrong {
		t.Fatalf("weak mount record = %+v, %v; want IdentityStrong=false", rec, err)
	}

	// Restart with unchanged file MUST still hash (never skip on weak mount),
	// yet avoid upload writes and redundant bbolt writes within verifyInterval.
	prev = nil
	clock.Advance(time.Hour)
	counters.reset()
	uploadBefore := uploadWriteBytesTotal.Load()
	dbWritesBefore := db.Stats().TxStats.Write
	scan(importCounts{waiting: 1})
	scan(importCounts{duplicates: 1})
	if counters.fastPathHits.Load() != 0 {
		t.Fatalf("weak mount used fast path (%d hits), must never skip hash", counters.fastPathHits.Load())
	}
	if counters.hashBytes.Load() != int64(len(epubA)) || counters.readBytes.Load() != int64(len(epubA)) {
		t.Fatalf("weak mount read=%d hash=%d, want %d", counters.readBytes.Load(), counters.hashBytes.Load(), len(epubA))
	}
	if uploadWriteBytesTotal.Load()-uploadBefore != 0 || db.Stats().TxStats.Write-dbWritesBefore != 0 {
		t.Fatalf("weak mount unchanged restart wrote uploads=%d dbWrites=%d, want 0, 0",
			uploadWriteBytesTotal.Load()-uploadBefore, db.Stats().TxStats.Write-dbWritesBefore)
	}

	// Replacing with same size + same mtime on weak mount is safely caught by full hashing.
	writeFixed(epubB)
	prev = nil
	clock.Advance(time.Hour)
	counters.reset()
	scan(importCounts{waiting: 1})
	scan(importCounts{added: 1})

	books, err := db.ListBooksPaginated(storage.PersonalLibrary, 0, 0)
	if err != nil || len(books) != 2 {
		t.Fatalf("expected 2 books after weak-mount replacement, got %d (%v)", len(books), err)
	}
}

func TestImportDeletedTargetBookFallsBackAndReimports(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("strong unix identity fast path requires unix")
	}
	_, h, db, _, _ := newRenderTestRouter(t)
	importDir := t.TempDir()
	h.cfg.ImportDir = importDir
	h.cfg.MaxUploadBytes = 4 << 20

	epub := buildPaddedImportTestEPUB(t, "", "DEL-TARGET-1", 8*1024)
	if err := os.WriteFile(filepath.Join(importDir, "book.epub"), epub, 0600); err != nil {
		t.Fatal(err)
	}

	clock := newImportTestClock(time.Now().Add(10 * time.Second))
	counters := &importTestCounters{}
	t.Cleanup(h.setImportTestHooks(importTestHooks{
		nowFn:        clock.Now,
		readBytes:    &counters.readBytes,
		hashBytes:    &counters.hashBytes,
		fastPathHits: &counters.fastPathHits,
	}))

	var prev map[string]importEntry
	scan := func(want importCounts) {
		t.Helper()
		next, got, err := h.scanImports(t.Context(), prev)
		if err != nil || got != want {
			t.Fatalf("scan = %+v, %v; want %+v", got, err, want)
		}
		prev = next
	}

	scan(importCounts{waiting: 1})
	scan(importCounts{added: 1})
	books := waitImportBooksProcessed(t, h, db, 1)
	originalID := books[0].ID

	// Verify fast path works while target book exists.
	prev = nil
	clock.Advance(10 * time.Minute)
	counters.reset()
	scan(importCounts{waiting: 1})
	scan(importCounts{duplicates: 1})
	if counters.readBytes.Load() != 0 || counters.fastPathHits.Load() != 1 {
		t.Fatalf("pre-delete fast path read=%d hits=%d, want 0, 1",
			counters.readBytes.Load(), counters.fastPathHits.Load())
	}

	// Delete target book from library -> restart must fall back and re-import.
	if _, err := db.DeleteBook(originalID, storage.PersonalLibrary); err != nil {
		t.Fatal(err)
	}
	prev = nil
	reimportTime := clock.Advance(time.Hour)
	counters.reset()
	scan(importCounts{waiting: 1})
	scan(importCounts{added: 1})
	if counters.fastPathHits.Load() != 0 || counters.hashBytes.Load() != int64(len(epub)) {
		t.Fatalf("post-delete reimport hits=%d hashBytes=%d, want 0, %d",
			counters.fastPathHits.Load(), counters.hashBytes.Load(), len(epub))
	}

	books, err := db.ListBooksPaginated(storage.PersonalLibrary, 0, 0)
	if err != nil || len(books) != 1 || books[0].ID == originalID {
		t.Fatalf("books after delete+reimport = %+v, %v", books, err)
	}
	rec, err := db.GetImportDedupRecord(importDir, "book.epub")
	if err != nil || rec == nil || rec.VerifiedAtUnixNano != reimportTime.UnixNano() {
		t.Fatalf("record VerifiedAt after reimport = %+v, want %d", rec, reimportTime.UnixNano())
	}

	// Subsequent restart returns to 0-byte fast path.
	prev = nil
	clock.Advance(10 * time.Minute)
	counters.reset()
	scan(importCounts{waiting: 1})
	scan(importCounts{duplicates: 1})
	if counters.readBytes.Load() != 0 || counters.fastPathHits.Load() != 1 {
		t.Fatalf("post-reimport fast path read=%d hits=%d, want 0, 1",
			counters.readBytes.Load(), counters.fastPathHits.Load())
	}
}

func TestImportPeriodicVerificationExpiry(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("strong unix identity fast path requires unix")
	}
	_, h, db, _, _ := newRenderTestRouter(t)
	importDir := t.TempDir()
	h.cfg.ImportDir = importDir
	h.cfg.MaxUploadBytes = 4 << 20

	stableData := buildPaddedImportTestEPUB(t, "", "PERIOD-STAB1", 8*1024)
	tamperV1 := buildPaddedImportTestEPUB(t, "", "PERIOD-TAMP1", 8*1024)
	tamperV2 := buildPaddedImportTestEPUB(t, "", "PERIOD-TAMP2", 8*1024)
	bitrotV1 := buildPaddedImportTestEPUB(t, "", "PERIOD-ROTV1", 8*1024)
	bitrotCorrupt := bytes.Repeat([]byte("Z"), len(bitrotV1))
	fixedTime := time.Date(2026, 4, 1, 12, 0, 0, 0, time.UTC)

	writeFixed := func(rel string, data []byte) fs.FileInfo {
		t.Helper()
		full := filepath.Join(importDir, rel)
		if err := os.WriteFile(full, data, 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(full, fixedTime, fixedTime); err != nil {
			t.Fatal(err)
		}
		info, err := os.Stat(full)
		if err != nil {
			t.Fatal(err)
		}
		return info
	}

	writeFixed("stable.epub", stableData)
	tamperOrigID := inspectImportFileIdentity(writeFixed("tamper.epub", tamperV1))
	bitrotOrigID := inspectImportFileIdentity(writeFixed("bitrot.epub", bitrotV1))

	clock := newImportTestClock(time.Now().Add(10 * time.Second))
	counters := &importTestCounters{}
	var freezeTamperedIdentity atomic.Bool
	t.Cleanup(h.setImportTestHooks(importTestHooks{
		nowFn:          clock.Now,
		verifyInterval: defaultImportVerifyInterval,
		identityFn: func(info fs.FileInfo) importFileIdentity {
			if freezeTamperedIdentity.Load() && info != nil {
				switch info.Name() {
				case "tamper.epub":
					return tamperOrigID
				case "bitrot.epub":
					return bitrotOrigID
				}
			}
			return inspectImportFileIdentity(info)
		},
		readBytes:    &counters.readBytes,
		hashBytes:    &counters.hashBytes,
		fastPathHits: &counters.fastPathHits,
	}))

	var prev map[string]importEntry
	scan := func(want importCounts) {
		t.Helper()
		next, got, err := h.scanImports(t.Context(), prev)
		if err != nil || got != want {
			t.Fatalf("scan = %+v, %v; want %+v", got, err, want)
		}
		prev = next
	}

	scan(importCounts{waiting: 3})
	scan(importCounts{added: 3})
	waitImportBooksProcessed(t, h, db, 3)

	// Just before 24h expiry: all 3 hit 0-byte fast path.
	prev = nil
	clock.Advance(23*time.Hour + 59*time.Minute)
	counters.reset()
	scan(importCounts{waiting: 3})
	scan(importCounts{duplicates: 3})
	if counters.readBytes.Load() != 0 || counters.fastPathHits.Load() != 3 {
		t.Fatalf("before 24h expiry read=%d hits=%d, want 0, 3",
			counters.readBytes.Load(), counters.fastPathHits.Load())
	}

	// Simulate silent storage modification / bitrot where metadata + inode/ctime appear unchanged.
	freezeTamperedIdentity.Store(true)
	writeFixed("tamper.epub", tamperV2)
	writeFixed("bitrot.epub", bitrotCorrupt)

	// Advance past 24h verification interval: forces full SHA-256 on all 3 files.
	prev = nil
	refreshedAt := clock.Advance(2 * time.Minute)
	counters.reset()
	scan(importCounts{waiting: 3})
	scan(importCounts{added: 1, duplicates: 1, failed: 1})

	expectedHashBytes := int64(len(stableData) + len(tamperV2) + len(bitrotCorrupt))
	if counters.fastPathHits.Load() != 0 || counters.hashBytes.Load() != expectedHashBytes {
		t.Fatalf("after 24h expiry hits=%d hashBytes=%d, want 0, %d",
			counters.fastPathHits.Load(), counters.hashBytes.Load(), expectedHashBytes)
	}

	// Unchanged stable.epub refreshed VerifiedAtUnixNano.
	stableRec, err := db.GetImportDedupRecord(importDir, "stable.epub")
	if err != nil || stableRec == nil || stableRec.VerifiedAtUnixNano != refreshedAt.UnixNano() {
		t.Fatalf("stable.epub record after periodic refresh = %+v, want VerifiedAt=%d",
			stableRec, refreshedAt.UnixNano())
	}
	// Silently modified tamper.epub was re-imported with new content.
	tamperBook, err := db.FindBookByContentHash(storage.PersonalLibrary, sha256Hex(tamperV2))
	if err != nil || tamperBook == nil {
		t.Fatalf("expected silently modified tamper.epub to be imported, got %+v, %v", tamperBook, err)
	}
	// Silently corrupted bitrot.epub failed and cleared its stale dedup record.
	bitrotRec, err := db.GetImportDedupRecord(importDir, "bitrot.epub")
	if err != nil || bitrotRec != nil {
		t.Fatalf("expected bitrot.epub stale record cleared, got %+v, %v", bitrotRec, err)
	}

	// Subsequent restart within the fresh 24h window uses 0-byte fast path for stable & tamper.
	if err := os.Remove(filepath.Join(importDir, "bitrot.epub")); err != nil {
		t.Fatal(err)
	}
	prev = nil
	clock.Advance(time.Hour)
	counters.reset()
	scan(importCounts{waiting: 2})
	scan(importCounts{duplicates: 2})
	if counters.readBytes.Load() != 0 || counters.fastPathHits.Load() != 2 {
		t.Fatalf("post-refresh fast path read=%d hits=%d, want 0, 2",
			counters.readBytes.Load(), counters.fastPathHits.Load())
	}
}

func TestImportLegacyDedupRecordFallbackAndUpgrade(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("strong unix identity fast path requires unix")
	}
	_, h, db, uploads, _ := newRenderTestRouter(t)
	importDir := t.TempDir()
	h.cfg.ImportDir = importDir
	h.cfg.MaxUploadBytes = 4 << 20

	epub := buildPaddedImportTestEPUB(t, "", "LEGACY-REC-1", 8*1024)
	sourceHash := sha256Hex(epub)
	target := filepath.Join(importDir, "legacy.epub")
	if err := os.WriteFile(target, epub, 0600); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(target)
	if err != nil {
		t.Fatal(err)
	}

	clock := newImportTestClock(time.Now().Add(10 * time.Second))
	counters := &importTestCounters{}
	t.Cleanup(h.setImportTestHooks(importTestHooks{
		nowFn:        clock.Now,
		readBytes:    &counters.readBytes,
		hashBytes:    &counters.hashBytes,
		fastPathHits: &counters.fastPathHits,
	}))

	var prev map[string]importEntry
	scan := func(want importCounts) {
		t.Helper()
		next, got, err := h.scanImports(t.Context(), prev)
		if err != nil || got != want {
			t.Fatalf("scan = %+v, %v; want %+v", got, err, want)
		}
		prev = next
	}

	scan(importCounts{waiting: 1})
	scan(importCounts{added: 1})
	waitImportBooksProcessed(t, h, db, 1)

	// Downgrade the persisted record to the legacy 5-field JSON shape (no identity/verified_at).
	legacyRec := storage.ImportDedupRecord{
		Format:          "epub",
		Size:            info.Size(),
		ModTimeUnixNano: info.ModTime().UnixNano(),
		SourceHash:      sourceHash,
		ContentHash:     sourceHash,
	}
	if err := db.PutImportDedupRecord(importDir, "legacy.epub", legacyRec); err != nil {
		t.Fatal(err)
	}
	// Verify stored JSON matches legacy format without new identity fields.
	if err := db.View(func(tx *bbolt.Tx) error {
		b := tx.Bucket(storage.ImportDedupBucket)
		if b == nil {
			return errors.New("missing ImportDedupBucket")
		}
		foundLegacy := false
		if err := b.ForEach(func(k, v []byte) error {
			if strings.HasSuffix(string(k), "legacy.epub") {
				foundLegacy = true
				if strings.Contains(string(v), "identity_strong") || strings.Contains(string(v), "verified_at_unix_nano") {
					return fmt.Errorf("expected legacy JSON without new fields, got %s", v)
				}
			}
			return nil
		}); err != nil {
			return err
		}
		if !foundLegacy {
			return errors.New("legacy record not found in ImportDedupBucket")
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}

	if err := os.Chmod(uploads, 0500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(uploads, 0700) })

	// First restart after upgrade: legacy record MUST fall back to full SHA-256 once,
	// write 0 bytes to uploads/, and upgrade the persisted record to strong identity.
	prev = nil
	upgradedAt := clock.Advance(time.Minute)
	counters.reset()
	uploadBefore := uploadWriteBytesTotal.Load()
	scan(importCounts{waiting: 1})
	scan(importCounts{duplicates: 1})
	if counters.fastPathHits.Load() != 0 || counters.hashBytes.Load() != int64(len(epub)) ||
		counters.readBytes.Load() != int64(len(epub)) {
		t.Fatalf("legacy fallback hits=%d hash=%d read=%d, want 0, %d, %d",
			counters.fastPathHits.Load(), counters.hashBytes.Load(), counters.readBytes.Load(), len(epub), len(epub))
	}
	if uploadWriteBytesTotal.Load()-uploadBefore != 0 {
		t.Fatalf("legacy fallback wrote to uploads/")
	}

	rec, err := db.GetImportDedupRecord(importDir, "legacy.epub")
	if err != nil || rec == nil || !rec.IdentityStrong || rec.Inode == 0 ||
		rec.CtimeUnixNano <= 0 || rec.VerifiedAtUnixNano != upgradedAt.UnixNano() {
		t.Fatalf("upgraded legacy record = %+v, %v", rec, err)
	}

	// Second restart uses the upgraded strong identity for 0-byte fast path.
	prev = nil
	clock.Advance(time.Hour)
	counters.reset()
	dbWritesBefore := db.Stats().TxStats.Write
	scan(importCounts{waiting: 1})
	scan(importCounts{duplicates: 1})
	if counters.readBytes.Load() != 0 || counters.hashBytes.Load() != 0 ||
		counters.fastPathHits.Load() != 1 || db.Stats().TxStats.Write-dbWritesBefore != 0 {
		t.Fatalf("post-upgrade fast path read=%d hash=%d hits=%d dbWrites=%d; want 0, 0, 1, 0",
			counters.readBytes.Load(), counters.hashBytes.Load(), counters.fastPathHits.Load(),
			db.Stats().TxStats.Write-dbWritesBefore)
	}
}

func TestImportCoarseTimestampBoundaryFallbackAndGraduation(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("strong unix identity fast path requires unix")
	}
	_, h, db, _, _ := newRenderTestRouter(t)
	importDir := t.TempDir()
	h.cfg.ImportDir = importDir
	h.cfg.MaxUploadBytes = 4 << 20

	epub := buildPaddedImportTestEPUB(t, "", "COARSE-WIN-1", 8*1024)
	target := filepath.Join(importDir, "recent.epub")
	if err := os.WriteFile(target, epub, 0600); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(target)
	if err != nil {
		t.Fatal(err)
	}
	fileTime := info.ModTime()
	if id := inspectImportFileIdentity(info); id.CtimeUnixNano > fileTime.UnixNano() {
		fileTime = time.Unix(0, id.CtimeUnixNano)
	}

	// Import inside the 2s coarse-timestamp window (T + 500ms).
	clock := newImportTestClock(fileTime.Add(500 * time.Millisecond))
	counters := &importTestCounters{}
	t.Cleanup(h.setImportTestHooks(importTestHooks{
		nowFn:        clock.Now,
		readBytes:    &counters.readBytes,
		hashBytes:    &counters.hashBytes,
		fastPathHits: &counters.fastPathHits,
	}))

	var prev map[string]importEntry
	scan := func(want importCounts) {
		t.Helper()
		next, got, err := h.scanImports(t.Context(), prev)
		if err != nil || got != want {
			t.Fatalf("scan = %+v, %v; want %+v", got, err, want)
		}
		prev = next
	}

	scan(importCounts{waiting: 1})
	scan(importCounts{added: 1})
	waitImportBooksProcessed(t, h, db, 1)

	// Restart 1 still inside 2s boundary (T + 1s): MUST hash, no redundant bbolt write.
	prev = nil
	clock.Set(fileTime.Add(time.Second))
	counters.reset()
	dbWritesBefore := db.Stats().TxStats.Write
	scan(importCounts{waiting: 1})
	scan(importCounts{duplicates: 1})
	if counters.fastPathHits.Load() != 0 || counters.hashBytes.Load() != int64(len(epub)) {
		t.Fatalf("within 2s window hits=%d hash=%d, want 0, %d",
			counters.fastPathHits.Load(), counters.hashBytes.Load(), len(epub))
	}
	if db.Stats().TxStats.Write-dbWritesBefore != 0 {
		t.Fatalf("within 2s window performed %d redundant bbolt writes, want 0",
			db.Stats().TxStats.Write-dbWritesBefore)
	}

	// Restart 2 outside 2s boundary (T + 10s): VerifiedAt was inside 2s window, so MUST hash once
	// to close the racy window and graduate VerifiedAt to T + 10s.
	prev = nil
	graduatedAt := fileTime.Add(10 * time.Second)
	clock.Set(graduatedAt)
	counters.reset()
	scan(importCounts{waiting: 1})
	scan(importCounts{duplicates: 1})
	if counters.fastPathHits.Load() != 0 || counters.hashBytes.Load() != int64(len(epub)) {
		t.Fatalf("racy-window graduation scan hits=%d hash=%d, want 0, %d",
			counters.fastPathHits.Load(), counters.hashBytes.Load(), len(epub))
	}
	rec, err := db.GetImportDedupRecord(importDir, "recent.epub")
	if err != nil || rec == nil || rec.VerifiedAtUnixNano != graduatedAt.UnixNano() {
		t.Fatalf("graduated record = %+v, want VerifiedAt=%d", rec, graduatedAt.UnixNano())
	}

	// Restart 3 at T + 20s: now cleanly outside 2s boundary -> 0-byte fast path.
	prev = nil
	clock.Set(fileTime.Add(20 * time.Second))
	counters.reset()
	dbWritesBefore = db.Stats().TxStats.Write
	scan(importCounts{waiting: 1})
	scan(importCounts{duplicates: 1})
	if counters.readBytes.Load() != 0 || counters.fastPathHits.Load() != 1 ||
		db.Stats().TxStats.Write-dbWritesBefore != 0 {
		t.Fatalf("post-graduation fast path read=%d hits=%d dbWrites=%d; want 0, 1, 0",
			counters.readBytes.Load(), counters.fastPathHits.Load(), db.Stats().TxStats.Write-dbWritesBefore)
	}

	// Clock jump backward before VerifiedAt: safely rejects fast path and hashes.
	prev = nil
	clock.Set(fileTime.Add(5 * time.Second))
	counters.reset()
	scan(importCounts{waiting: 1})
	scan(importCounts{duplicates: 1})
	if counters.fastPathHits.Load() != 0 || counters.hashBytes.Load() != int64(len(epub)) {
		t.Fatalf("backward clock jump hits=%d hash=%d, want 0, %d",
			counters.fastPathHits.Load(), counters.hashBytes.Load(), len(epub))
	}
}
