package handlers

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"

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
