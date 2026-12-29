package handlers

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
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
	filesBefore = uploadWriteFilesTotal.Load()
	bytesBefore = uploadWriteBytesTotal.Load()
	dbWritesBefore := db.Stats().TxStats.Write

	// Scan 1 after restart MUST preserve 2-scan stability check.
	scan(importCounts{waiting: 3})
	// Scan 2 after restart MUST classify all unchanged files as duplicates with 0 upload writes & 0 bbolt writes.
	scan(importCounts{duplicates: 3})

	restartFiles := uploadWriteFilesTotal.Load() - filesBefore
	restartBytes := uploadWriteBytesTotal.Load() - bytesBefore
	dbWritesDelta := db.Stats().TxStats.Write - dbWritesBefore
	if restartFiles != 0 || restartBytes != 0 {
		t.Fatalf("restart wrote %d files / %d bytes to uploads/, want 0 / 0 (legacy would rewrite %d bytes)",
			restartFiles, restartBytes, expectedLibraryBytes)
	}
	if dbWritesDelta != 0 {
		t.Fatalf("unchanged restart performed %d bbolt writes, want 0", dbWritesDelta)
	}
	t.Logf("restart duplicate upload write volume: legacy=%d bytes (3 files/fsyncs) -> new=%d bytes (%d files, %d bbolt writes)",
		expectedLibraryBytes, restartBytes, restartFiles, dbWritesDelta)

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
	filesBefore := uploadWriteFilesTotal.Load()
	bytesBefore := uploadWriteBytesTotal.Load()
	dbWritesBefore := db.Stats().TxStats.Write
	scan(importCounts{waiting: 1})
	scan(importCounts{duplicates: 1})
	if uploadWriteFilesTotal.Load()-filesBefore != 0 || uploadWriteBytesTotal.Load()-bytesBefore != 0 {
		t.Fatalf("nested-root EPUB restart wrote to uploads/")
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
