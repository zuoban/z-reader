package handlers

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"

	"z-reader/backend/config"
	"z-reader/backend/models"
	"z-reader/backend/storage"
)

func TestLibrarySearchKeepsOtherBooksAndReaderLocations(t *testing.T) {
	r, h, db, uploadDir, _ := newRenderTestRouter(t)
	r.GET("/api/books/content-search", h.SearchLibraryContent)
	add := func(name string, data []byte) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(uploadDir, name), data, 0600); err != nil {
			t.Fatal(err)
		}
		if err := db.CreateBook(&models.Book{
			ID: name, Filename: name, UserID: storage.PersonalLibrary, Title: "藏书 " + name,
			Size: int64(len(data)), ContentHash: hashBytes(data),
		}); err != nil {
			t.Fatal(err)
		}
	}
	add("a.epub", []byte("broken archive"))
	pdf := buildRenderHandlerTestPDF(t)
	text := []byte("PDF Handler Test Text")
	add("b.pdf", bytes.Replace(pdf, text, bytes.Repeat([]byte(" "), len(text)), 1))
	add("c.epub", buildRenderHandlerTestEPUB(t))
	add("d.pdf", pdf)

	// Initialize PDFium before timing individual searches. The race detector can
	// take longer to compile the WASM module than one book's search deadline.
	manifest := httptest.NewRecorder()
	r.ServeHTTP(manifest, httptest.NewRequest(http.MethodGet, "/api/books/d.pdf/manifest", nil))
	if manifest.Code != http.StatusOK {
		t.Fatalf("open PDF: %s", manifest.Body.String())
	}

	search := func(cursor string, limit string) librarySearchPage {
		t.Helper()
		params := url.Values{"q": {"e"}, "cursor": {cursor}, "limit": {limit}}
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/books/content-search?"+params.Encode(), nil))
		if rec.Code != http.StatusOK || rec.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("search status %d, headers %v: %s", rec.Code, rec.Header(), rec.Body.String())
		}
		var page librarySearchPage
		if err := json.Unmarshal(rec.Body.Bytes(), &page); err != nil {
			t.Fatal(err)
		}
		return page
	}
	// A batch may expire before the first hit.
	var scanned, failed, empty int
	cursor := ""
	for {
		page := search(cursor, "1")
		scanned += page.Scanned
		failed += page.Failed
		empty += page.NoText
		if page.NextCursor <= cursor {
			t.Fatalf("search did not advance to the next book: %+v", page)
		}
		cursor = page.NextCursor
		if len(page.Books) == 0 {
			continue
		}
		if len(page.Books) != 1 || page.Books[0].BookID != "c.epub" ||
			!page.Books[0].Truncated || len(page.Books[0].Items) != librarySearchMatchLimit ||
			page.Books[0].Title != "藏书 c.epub" {
			t.Fatalf("unexpected first matches: %+v", page)
		}
		first := page.Books[0].Items[0]
		if !strings.HasPrefix(first.CFI, "zr:v1:sec=0&blk=") || !strings.Contains(first.CFI, "&src=1&") ||
			first.SectionLabel == "" || first.Progress <= 0 || first.Progress > 1 || first.Excerpt.Match != "e" {
			t.Fatalf("bad reflow match: %+v", first)
		}
		break
	}
	if scanned != 3 || failed != 1 || empty != 1 {
		t.Fatalf("scanned=%d failed=%d no text=%d", scanned, failed, empty)
	}
	page := search(cursor, "1")
	if page.NextCursor != "" || page.Scanned != 1 || len(page.Books) != 1 ||
		page.Books[0].BookID != "d.pdf" || page.Books[0].Truncated ||
		!strings.HasPrefix(page.Books[0].Items[0].CFI, "zr:v1:page=0&blk=") {
		t.Fatalf("bad PDF continuation: %+v", page)
	}
	// Warm scans must still detect image-only PDFs and include both matching books.
	page = search("", "8")
	if len(page.Books) != 2 || page.NoText != 1 || page.Failed != 1 || page.NextCursor != "" {
		t.Fatalf("bad warm book coverage: %+v", page)
	}
}

func TestLibrarySearchRejectsInvalidOrInterruptedRequests(t *testing.T) {
	r, h, _, _, _ := newRenderTestRouter(t)
	r.GET("/api/books/content-search", h.SearchLibraryContent)
	for _, params := range []string{"q=+", "q=%00", "q=x&limit=0", "q=x&limit=9", "q=x&cursor=%00"} {
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/books/content-search?"+params, nil))
		if rec.Code != http.StatusBadRequest {
			t.Errorf("accepted %s (status %d)", params, rec.Code)
		}
	}
	for range cap(h.contentSearchSem) {
		h.contentSearchSem <- struct{}{}
	}
	req := httptest.NewRequest(http.MethodGet, "/api/books/content-search?q=x", nil)
	busy := httptest.NewRecorder()
	r.ServeHTTP(busy, req)
	if busy.Code != http.StatusTooManyRequests {
		t.Fatalf("expected bounded admission, got %d", busy.Code)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req.WithContext(ctx))
	if rec.Body.Len() != 0 {
		t.Fatalf("wrote a response after cancellation: %s", rec.Body.String())
	}
}

func buildHandlerTestEPUBWithText(t *testing.T, title, body string) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	add := func(name, content string) {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write([]byte(content)); err != nil {
			t.Fatal(err)
		}
	}
	add("mimetype", "application/epub+zip")
	add("META-INF/container.xml", `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`)
	add("OEBPS/content.opf", fmt.Sprintf(`<?xml version="1.0" encoding="utf-8"?><package xmlns="http://www.idpf.org/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>%s</dc:title></metadata><manifest><item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="ch1"/></spine></package>`, title))
	add("OEBPS/ch1.xhtml", fmt.Sprintf(`<html xmlns="http://www.w3.org/1999/xhtml"><body><p>%s</p></body></html>`, body))
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestLibrarySearchRestartAndOver64Books(t *testing.T) {
	gin.SetMode(gin.TestMode)
	tmp := t.TempDir()
	uploadDir := filepath.Join(tmp, "uploads")
	cacheDir := filepath.Join(tmp, "render-cache")
	if err := os.MkdirAll(uploadDir, 0755); err != nil {
		t.Fatal(err)
	}
	db, err := storage.Open(filepath.Join(tmp, "data.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })

	addBook := func(id string, data []byte) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(uploadDir, id), data, 0600); err != nil {
			t.Fatal(err)
		}
		if err := db.CreateBook(&models.Book{
			ID: id, Filename: id, UserID: storage.PersonalLibrary, Title: "Book " + id,
			Size: int64(len(data)), ContentHash: hashBytes(data),
		}); err != nil {
			t.Fatal(err)
		}
	}

	// Broken archive + image-only PDF + text PDF + 70 EPUBs (> 64 books).
	addBook("00-broken.epub", []byte("not a zip"))
	pdf := buildRenderHandlerTestPDF(t)
	pdfText := []byte("PDF Handler Test Text")
	addBook("01-notext.pdf", bytes.Replace(pdf, pdfText, bytes.Repeat([]byte(" "), len(pdfText)), 1))
	addBook("02-match.pdf", pdf)
	const extraEPUBs = 70
	for i := range extraEPUBs {
		body := fmt.Sprintf("Common catalog prose number %d.", i)
		if i == extraEPUBs-1 {
			body += " Special restart-tail-phrase."
		}
		id := fmt.Sprintf("ep-%03d.epub", i)
		addBook(id, buildHandlerTestEPUBWithText(t, id, body))
	}
	const totalBooks = 3 + extraEPUBs

	newRouter := func() (*gin.Engine, *BooksHandler) {
		cfg := &config.Config{
			UploadDir:           uploadDir,
			RenderCacheDir:      cacheDir,
			RenderCacheMaxBytes: 64 << 20,
		}
		h := NewBooksHandler(cfg, db)
		r := gin.New()
		r.GET("/api/books/content-search", h.SearchLibraryContent)
		r.GET("/api/books/:id/manifest", h.GetManifest)
		r.DELETE("/api/books/:id", h.Delete)
		return r, h
	}

	runAllPages := func(r *gin.Engine, query string) (books []libraryBookMatches, scanned, failed, noText int) {
		t.Helper()
		cursor := ""
		for {
			params := url.Values{"q": {query}, "cursor": {cursor}, "limit": {"8"}}
			rec := httptest.NewRecorder()
			r.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/books/content-search?"+params.Encode(), nil))
			if rec.Code != http.StatusOK {
				t.Fatalf("search %q cursor %q status %d: %s", query, cursor, rec.Code, rec.Body.String())
			}
			var page librarySearchPage
			if err := json.Unmarshal(rec.Body.Bytes(), &page); err != nil {
				t.Fatal(err)
			}
			books = append(books, page.Books...)
			scanned += page.Scanned
			failed += page.Failed
			noText += page.NoText
			if page.NextCursor == "" {
				break
			}
			if page.NextCursor <= cursor {
				t.Fatalf("cursor did not advance: prev=%q next=%q", cursor, page.NextCursor)
			}
			cursor = page.NextCursor
		}
		return books, scanned, failed, noText
	}

	// 1. Prime index before restart.
	r1, h1 := newRouter()
	// Warm PDFium WASM before timed library search under -race.
	warmRec := httptest.NewRecorder()
	r1.ServeHTTP(warmRec, httptest.NewRequest(http.MethodGet, "/api/books/02-match.pdf/manifest", nil))
	if warmRec.Code != http.StatusOK {
		t.Fatalf("warm PDF manifest: %d %s", warmRec.Code, warmRec.Body.String())
	}

	books, scanned, failed, noText := runAllPages(r1, "absent-library-query")
	if len(books) != 0 || scanned != totalBooks || failed != 1 || noText != 1 {
		t.Fatalf("cold miss: books=%d scanned=%d failed=%d noText=%d", len(books), scanned, failed, noText)
	}
	closeCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	if err := h1.Close(closeCtx); err != nil {
		t.Fatal(err)
	}
	cancel()

	// Verify search-index.bin files were persisted for all valid books (70 EPUBs + 2 PDFs).
	persisted, err := filepath.Glob(filepath.Join(cacheDir, "*", "search-index.bin"))
	if err != nil || len(persisted) != totalBooks-1 {
		t.Fatalf("persisted search-index.bin count = %d, want %d (err=%v)", len(persisted), totalBooks-1, err)
	}

	// 2. Restart with a brand new BooksHandler sharing db, uploads, and render-cache.
	r2, h2 := newRouter()
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := h2.Close(ctx); err != nil {
			t.Errorf("close h2: %v", err)
		}
	})

	books, scanned, failed, noText = runAllPages(r2, "post-restart-miss-query")
	if len(books) != 0 || scanned != totalBooks || failed != 1 || noText != 1 {
		t.Fatalf("post-restart miss: books=%d scanned=%d failed=%d noText=%d", len(books), scanned, failed, noText)
	}

	books, scanned, failed, noText = runAllPages(r2, "restart-tail-phrase")
	if scanned != totalBooks || failed != 1 || noText != 1 || len(books) != 1 ||
		books[0].BookID != "ep-069.epub" || len(books[0].Items) != 1 ||
		books[0].Items[0].Excerpt.Match != "restart-tail-phrase" {
		t.Fatalf("post-restart EPUB hit: books=%+v scanned=%d failed=%d noText=%d", books, scanned, failed, noText)
	}

	books, scanned, failed, noText = runAllPages(r2, "PDF Handler Test Text")
	if scanned != totalBooks || failed != 1 || noText != 1 || len(books) != 1 ||
		books[0].BookID != "02-match.pdf" || !strings.HasPrefix(books[0].Items[0].CFI, "zr:v1:page=0&") {
		t.Fatalf("post-restart PDF hit: books=%+v scanned=%d failed=%d noText=%d", books, scanned, failed, noText)
	}

	// 3. Deleting a book purges its search-index.bin and removes it from future search results.
	delRec := httptest.NewRecorder()
	r2.ServeHTTP(delRec, httptest.NewRequest(http.MethodDelete, "/api/books/ep-069.epub", nil))
	if delRec.Code != http.StatusOK {
		t.Fatalf("delete status=%d body=%s", delRec.Code, delRec.Body.String())
	}
	leftover, _ := filepath.Glob(filepath.Join(cacheDir, "ep-069*", "search-index.bin"))
	if len(leftover) != 0 {
		t.Fatalf("deleted book left search-index.bin behind: %v", leftover)
	}
	books, scanned, failed, noText = runAllPages(r2, "restart-tail-phrase")
	if len(books) != 0 || scanned != totalBooks-1 || failed != 1 || noText != 1 {
		t.Fatalf("deleted book still matched: books=%+v scanned=%d failed=%d noText=%d", books, scanned, failed, noText)
	}
}
