package handlers

import (
	"archive/zip"
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"

	"z-reader/backend/bookrender"
	"z-reader/backend/config"
	"z-reader/backend/models"
	"z-reader/backend/storage"
)

func buildRenderHandlerTestPNG(t *testing.T) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 2, 2))
	img.Set(0, 0, color.RGBA{R: 10, G: 20, B: 30, A: 255})
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatalf("encode png: %v", err)
	}
	return buf.Bytes()
}

func buildRenderHandlerTestEPUB(t *testing.T) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	add := func(name string, data []byte) {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatalf("create %s: %v", name, err)
		}
		if _, err := w.Write(data); err != nil {
			t.Fatalf("write %s: %v", name, err)
		}
	}
	add("mimetype", []byte("application/epub+zip"))
	add("META-INF/container.xml", []byte(`<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`))
	add("OEBPS/content.opf", []byte(`<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>Handler Test EPUB</dc:title>
    <dc:creator>Handler Author</dc:creator>
  </metadata>
  <manifest>
    <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="img1" href="pic.png" media-type="image/png"/>
  </manifest>
  <spine><itemref idref="ch1"/></spine>
</package>`))
	add("OEBPS/ch1.xhtml", []byte(`<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>Chapter One</h1><p>Render API searchable phrase.</p><img src="pic.png"/></body></html>`))
	add("OEBPS/pic.png", buildRenderHandlerTestPNG(t))
	if err := zw.Close(); err != nil {
		t.Fatalf("close zip: %v", err)
	}
	return buf.Bytes()
}

func buildRenderHandlerTestPDF(t *testing.T) []byte {
	t.Helper()
	stream := "BT /F1 18 Tf 72 700 Td (PDF Handler Test Text) Tj ET"
	objects := []string{
		`<< /Type /Catalog /Pages 2 0 R >>`,
		`<< /Type /Pages /Kids [3 0 R] /Count 1 >>`,
		`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>`,
		`<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>`,
		fmt.Sprintf("<< /Length %d >>\nstream\n%s\nendstream", len(stream), stream),
	}
	var buf bytes.Buffer
	buf.WriteString("%PDF-1.4\n")
	offsets := make([]int, len(objects))
	for i, obj := range objects {
		offsets[i] = buf.Len()
		fmt.Fprintf(&buf, "%d 0 obj\n%s\nendobj\n", i+1, obj)
	}
	xref := buf.Len()
	fmt.Fprintf(&buf, "xref\n0 %d\n0000000000 65535 f \n", len(objects)+1)
	for _, off := range offsets {
		fmt.Fprintf(&buf, "%010d 00000 n \n", off)
	}
	fmt.Fprintf(&buf, "trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n", len(objects)+1, xref)
	return buf.Bytes()
}

func newRenderTestRouter(t *testing.T) (*gin.Engine, *BooksHandler, *storage.DB, string, string) {
	t.Helper()
	gin.SetMode(gin.TestMode)
	tmp := t.TempDir()
	uploadDir := filepath.Join(tmp, "uploads")
	cacheDir := filepath.Join(tmp, "render-cache")
	if err := os.MkdirAll(uploadDir, 0755); err != nil {
		t.Fatalf("mkdir uploadDir: %v", err)
	}
	db, err := storage.Open(filepath.Join(tmp, "data.db"))
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	cfg := &config.Config{
		UploadDir:           uploadDir,
		RenderCacheDir:      cacheDir,
		RenderCacheMaxBytes: 64 * 1024 * 1024,
	}
	h := NewBooksHandler(cfg, db)
	t.Cleanup(func() {
		// The test context is already canceled when cleanup starts.
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := h.Close(ctx); err != nil {
			t.Errorf("drain book workers: %v", err)
		}
	})

	r := gin.New()
	r.GET("/api/books/:id/manifest", h.GetManifest)
	r.GET("/api/books/:id/sections/:index", h.GetSection)
	r.GET("/api/books/:id/resources/*filepath", h.GetResource)
	r.GET("/api/books/:id/pages/:page/image", h.GetPDFPageImage)
	r.GET("/api/books/:id/pages/:page/text", h.GetPDFPageText)
	r.GET("/api/books/:id/content-search", h.SearchBookContent)
	r.PATCH("/api/books/:id", h.Update)
	r.DELETE("/api/books/:id", h.Delete)

	return r, h, db, uploadDir, cacheDir
}

func TestBookRenderHandlersEPUBAndPDF(t *testing.T) {
	r, _, db, uploadDir, cacheDir := newRenderTestRouter(t)

	epubData := buildRenderHandlerTestEPUB(t)
	if err := os.WriteFile(filepath.Join(uploadDir, "b1.epub"), epubData, 0600); err != nil {
		t.Fatalf("write epub: %v", err)
	}
	if err := db.CreateBook(&models.Book{
		ID:          "b1",
		UserID:      storage.PersonalLibrary,
		Title:       "Book 1",
		Author:      "Book Author",
		Filename:    "b1.epub",
		Format:      "epub",
		Size:        int64(len(epubData)),
		ContentHash: hashBytes(epubData),
		CreatedAt:   time.Now().UTC(),
	}); err != nil {
		t.Fatalf("create epub book: %v", err)
	}

	pdfData := buildRenderHandlerTestPDF(t)
	if err := os.WriteFile(filepath.Join(uploadDir, "p1.pdf"), pdfData, 0600); err != nil {
		t.Fatalf("write pdf: %v", err)
	}
	if err := db.CreateBook(&models.Book{
		ID:          "p1",
		UserID:      storage.PersonalLibrary,
		Title:       "PDF 1",
		Filename:    "p1.pdf",
		Format:      "pdf",
		Size:        int64(len(pdfData)),
		ContentHash: hashBytes(pdfData),
		CreatedAt:   time.Now().UTC(),
	}); err != nil {
		t.Fatalf("create pdf book: %v", err)
	}

	// Missing-file book for 404 file path test.
	if err := db.CreateBook(&models.Book{
		ID:        "missing",
		UserID:    storage.PersonalLibrary,
		Title:     "Missing",
		Filename:  "nope.epub",
		Format:    "epub",
		CreatedAt: time.Now().UTC(),
	}); err != nil {
		t.Fatalf("create missing book: %v", err)
	}

	// 1. Manifest + 304 ETag
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/books/b1/manifest", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET manifest status=%d body=%s", rec.Code, rec.Body.String())
	}
	etag := rec.Header().Get("ETag")
	if etag == "" {
		t.Fatal("expected ETag header on manifest")
	}
	var manifest bookrender.BookManifest
	if err := json.Unmarshal(rec.Body.Bytes(), &manifest); err != nil {
		t.Fatalf("unmarshal manifest: %v", err)
	}
	if manifest.Mode != bookrender.ModeReflow || len(manifest.Sections) != 1 {
		t.Fatalf("unexpected manifest: %+v", manifest)
	}
	if manifest.Title != "Book 1" || manifest.Author != "Book Author" {
		t.Fatalf("expected library metadata, got %q by %q", manifest.Title, manifest.Author)
	}
	if got := rec.Header().Get("Cache-Control"); got != "private, no-cache" {
		t.Fatalf("expected manifest revalidation, got %q", got)
	}

	rec304 := httptest.NewRecorder()
	req304 := httptest.NewRequest(http.MethodGet, "/api/books/b1/manifest", nil)
	req304.Header.Set("If-None-Match", etag)
	r.ServeHTTP(rec304, req304)
	if rec304.Code != http.StatusNotModified {
		t.Fatalf("expected 304 for matching ETag, got %d", rec304.Code)
	}

	// 2. Section + 304 + invalid/missing indices
	rec = httptest.NewRecorder()
	r.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/books/b1/sections/0", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET section 0 status=%d body=%s", rec.Code, rec.Body.String())
	}
	secETag := rec.Header().Get("ETag")
	var sec bookrender.RenderedSection
	if err := json.Unmarshal(rec.Body.Bytes(), &sec); err != nil {
		t.Fatalf("unmarshal section: %v", err)
	}
	if !strings.Contains(sec.HTML, "Render API searchable phrase.") {
		t.Fatalf("unexpected section HTML: %s", sec.HTML)
	}

	reqSec304 := httptest.NewRequest(http.MethodGet, "/api/books/b1/sections/0", nil)
	reqSec304.Header.Set("If-None-Match", secETag)
	rec = httptest.NewRecorder()
	r.ServeHTTP(rec, reqSec304)
	if rec.Code != http.StatusNotModified {
		t.Fatalf("expected 304 for section ETag, got %d", rec.Code)
	}

	rec = httptest.NewRecorder()
	edit := httptest.NewRequest(http.MethodPatch, "/api/books/b1",
		strings.NewReader(`{"title":"Renamed Book","author":""}`))
	edit.Header.Set("Content-Type", "application/json")
	r.ServeHTTP(rec, edit)
	if rec.Code != http.StatusOK {
		t.Fatalf("PATCH metadata status=%d body=%s", rec.Code, rec.Body.String())
	}

	rec = httptest.NewRecorder()
	r.ServeHTTP(rec, req304)
	if rec.Code != http.StatusOK || rec.Header().Get("ETag") == etag {
		t.Fatalf("expected a fresh manifest after edit, got status %d and ETag %q",
			rec.Code, rec.Header().Get("ETag"))
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &manifest); err != nil {
		t.Fatalf("unmarshal updated manifest: %v", err)
	}
	if manifest.Title != "Renamed Book" || manifest.Author != "" {
		t.Fatalf("expected edited metadata, got %q by %q", manifest.Title, manifest.Author)
	}
	cachedSections, err := filepath.Glob(filepath.Join(cacheDir, "b1.*", "sec-0.json"))
	if err != nil || len(cachedSections) != 1 {
		t.Fatalf("expected cached section after metadata edit, got %v, error %v", cachedSections, err)
	}

	for _, tc := range []struct {
		url  string
		want int
	}{
		{"/api/books/b1/sections/abc", http.StatusBadRequest},
		{"/api/books/b1/sections/-1", http.StatusBadRequest},
		{"/api/books/b1/sections/99", http.StatusNotFound},
		{"/api/books/unknown/manifest", http.StatusNotFound},
		{"/api/books/missing/manifest", http.StatusNotFound},
		{"/api/books/b1/resources/missing.png", http.StatusNotFound},
		{"/api/books/b1/pages/0/image", http.StatusBadRequest},
		{"/api/books/b1/pages/0/text", http.StatusBadRequest},
		{"/api/books/p1/sections/0", http.StatusBadRequest},
		{"/api/books/p1/pages/bad/image", http.StatusBadRequest},
		{"/api/books/p1/pages/0/image?w=bad", http.StatusBadRequest},
		{"/api/books/p1/pages/bad/text", http.StatusBadRequest},
		{"/api/books/p1/pages/99/image", http.StatusNotFound},
		{"/api/books/p1/pages/99/text", http.StatusNotFound},
		{"/api/books/b1/content-search", http.StatusBadRequest},
		{"/api/books/b1/content-search?q=" + strings.Repeat("a", 205), http.StatusBadRequest},
	} {
		rec = httptest.NewRecorder()
		r.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, tc.url, nil))
		if rec.Code != tc.want {
			t.Fatalf("GET %s status=%d, want %d (body=%s)", tc.url, rec.Code, tc.want, rec.Body.String())
		}
	}

	// 3. Resource + 304
	rec = httptest.NewRecorder()
	r.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/books/b1/resources/OEBPS/pic.png", nil))
	if rec.Code != http.StatusOK || rec.Header().Get("Content-Type") != "image/png" {
		t.Fatalf("GET resource status=%d ct=%s", rec.Code, rec.Header().Get("Content-Type"))
	}
	resETag := rec.Header().Get("ETag")
	reqRes304 := httptest.NewRequest(http.MethodGet, "/api/books/b1/resources/OEBPS/pic.png", nil)
	reqRes304.Header.Set("If-None-Match", resETag)
	rec = httptest.NewRecorder()
	r.ServeHTTP(rec, reqRes304)
	if rec.Code != http.StatusNotModified {
		t.Fatalf("expected 304 for resource, got %d", rec.Code)
	}

	// 4. Streaming NDJSON content search
	rec = httptest.NewRecorder()
	r.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/books/b1/content-search?q=searchable", nil))
	if rec.Code != http.StatusOK || !strings.HasPrefix(rec.Header().Get("Content-Type"), "application/x-ndjson") {
		t.Fatalf("GET content-search status=%d ct=%s", rec.Code, rec.Header().Get("Content-Type"))
	}
	scanner := bufio.NewScanner(bytes.NewReader(rec.Body.Bytes()))
	var sawResults, sawDone bool
	for scanner.Scan() {
		var ev bookrender.ContentSearchEvent
		if err := json.Unmarshal(scanner.Bytes(), &ev); err != nil {
			t.Fatalf("invalid NDJSON line %q: %v", scanner.Text(), err)
		}
		if ev.Type == "results" && len(ev.Items) == 1 {
			sawResults = true
		}
		if ev.Type == "done" {
			sawDone = true
		}
	}
	if !sawResults || !sawDone {
		t.Fatalf("expected results and done NDJSON events, body=%s", rec.Body.String())
	}

	// 5. PDF image + text endpoints
	rec = httptest.NewRecorder()
	r.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/books/p1/pages/0/image?w=1200", nil))
	if rec.Code != http.StatusOK || rec.Header().Get("Content-Type") != "image/png" {
		t.Fatalf("GET pdf page image status=%d ct=%s", rec.Code, rec.Header().Get("Content-Type"))
	}
	pdfImgETag := rec.Header().Get("ETag")
	reqPdfImg304 := httptest.NewRequest(http.MethodGet, "/api/books/p1/pages/0/image?w=1200", nil)
	reqPdfImg304.Header.Set("If-None-Match", pdfImgETag)
	rec = httptest.NewRecorder()
	r.ServeHTTP(rec, reqPdfImg304)
	if rec.Code != http.StatusNotModified {
		t.Fatalf("expected 304 for pdf image, got %d", rec.Code)
	}

	rec = httptest.NewRecorder()
	r.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/books/p1/pages/0/text", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET pdf page text status=%d body=%s", rec.Code, rec.Body.String())
	}
	pdfTextETag := rec.Header().Get("ETag")
	var pageText bookrender.RenderedPDFPageText
	if err := json.Unmarshal(rec.Body.Bytes(), &pageText); err != nil {
		t.Fatalf("unmarshal pdf page text: %v", err)
	}
	if len(pageText.Spans) == 0 || !strings.Contains(pageText.Spans[0].Text, "PDF Handler Test Text") {
		t.Fatalf("unexpected pdf page text: %+v", pageText)
	}
	reqPdfText304 := httptest.NewRequest(http.MethodGet, "/api/books/p1/pages/0/text", nil)
	reqPdfText304.Header.Set("If-None-Match", pdfTextETag)
	rec = httptest.NewRecorder()
	r.ServeHTTP(rec, reqPdfText304)
	if rec.Code != http.StatusNotModified {
		t.Fatalf("expected 304 for pdf text, got %d", rec.Code)
	}

	t.Run("canceled PDF requests do not respond", func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		cancel()
		for _, suffix := range []string{"image?w=1200", "text"} {
			for _, ifNoneMatch := range []string{"", "*"} {
				req := httptest.NewRequest(http.MethodGet, "/api/books/p1/pages/0/"+suffix, nil).WithContext(ctx)
				req.Header.Set("If-None-Match", ifNoneMatch)
				rec := httptest.NewRecorder()
				r.ServeHTTP(rec, req)
				if rec.Code == http.StatusNotModified || rec.Body.Len() != 0 ||
					rec.Header().Get("ETag") != "" || rec.Header().Get("Cache-Control") != "" {
					t.Errorf("canceled %s (If-None-Match=%q): status=%d headers=%v body=%q",
						suffix, ifNoneMatch, rec.Code, rec.Header(), rec.Body.String())
				}
			}
		}
	})

	// 6. Deleting book purges its render cache directory.
	beforeEntries, err := os.ReadDir(cacheDir)
	if err != nil {
		t.Fatal(err)
	}
	foundBefore := false
	for _, entry := range beforeEntries {
		if strings.HasPrefix(entry.Name(), "b1.") {
			foundBefore = true
			break
		}
	}
	if !foundBefore {
		t.Fatalf("expected populated render cache entry for b1 before delete, got %d entries", len(beforeEntries))
	}

	rec = httptest.NewRecorder()
	r.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/books/b1", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("DELETE b1 status=%d", rec.Code)
	}
	entries, err := os.ReadDir(cacheDir)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		name := entry.Name()
		if strings.HasPrefix(name, "b1.") || strings.HasPrefix(name, "b1-") {
			t.Fatalf("expected b1 render cache to be purged, found %s", name)
		}
	}
}

func TestRenderTagsSeparateEditions(t *testing.T) {
	info, err := os.Stat(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	tags := func(hash string) []string {
		book := &models.Book{ID: "book", ContentHash: hash}
		return []string{
			renderManifestETag(book, info), renderEntityETag(book, info, "sec-1"),
			bookrender.ResourceETag(book, info, "chapter.css"),
			bookrender.PDFImageETag(book, info, 1, 1200), bookrender.PDFTextETag(book, info, 1),
		}
	}
	first := tags("0123456789abcdef-first")
	for index, tag := range tags("0123456789abcdef-second") {
		if first[index] == tag {
			t.Errorf("edition collision: %s", tag)
		}
	}
	for _, tag := range tags("bad\"\r\nhash-123456") {
		if strings.ContainsAny(tag, "\r\n") || strings.Count(tag, `"`) != 2 {
			t.Errorf("unsafe tag: %q", tag)
		}
	}
}

func TestRespondOpenUploadErrorAndRenderErrors(t *testing.T) {
	gin.SetMode(gin.TestMode)
	for _, tc := range []struct {
		name string
		err  error
		want int
	}{
		{"nil", nil, http.StatusOK},
		{"not exist", os.ErrNotExist, http.StatusNotFound},
		{"forbidden", os.ErrPermission, http.StatusForbidden},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rec := httptest.NewRecorder()
			ctx, _ := gin.CreateTestContext(rec)
			respondOpenUploadError(ctx, tc.err)
			if tc.err != nil && rec.Code != tc.want {
				t.Fatalf("status = %d, want %d", rec.Code, tc.want)
			}
		})
	}
}

func TestHandlersRenderHashed304SummaryAndPDFPreview(t *testing.T) {
	gin.SetMode(gin.TestMode)
	uploadDir := t.TempDir()
	cacheDir := filepath.Join(t.TempDir(), "render-cache")
	db := openHandlerTestDB(t)
	handler := newBooksHandler(t, &config.Config{
		UploadDir:      uploadDir,
		RenderCacheDir: cacheDir,
		AccessPassword: "secret",
	}, db)

	epubBytes := buildRenderHandlerTestEPUB(t)
	epubName := "hashed.epub"
	if err := os.WriteFile(filepath.Join(uploadDir, epubName), epubBytes, 0600); err != nil {
		t.Fatal(err)
	}
	epubBook := &models.Book{
		ID:              "h-epub",
		UserID:          storage.PersonalLibrary,
		Title:           "Hashed EPUB",
		Author:          "Author",
		Filename:        epubName,
		Format:          "epub",
		Size:            int64(len(epubBytes)),
		ContentHash:     "epub-hash-0123456789",
		ProcessingState: models.BookProcessingReady,
		CreatedAt:       time.Now(),
	}
	if err := db.CreateBook(epubBook); err != nil {
		t.Fatal(err)
	}

	// Manifest: 200 -> ETag -> 304 with private, no-cache.
	rec := httptest.NewRecorder()
	ctx, _ := gin.CreateTestContext(rec)
	ctx.Params = gin.Params{{Key: "id", Value: epubBook.ID}}
	ctx.Request = httptest.NewRequest(http.MethodGet, "/api/books/"+epubBook.ID+"/manifest", nil)
	handler.GetManifest(ctx)
	if rec.Code != http.StatusOK {
		t.Fatalf("GetManifest status = %d body=%s", rec.Code, rec.Body.String())
	}
	if got := rec.Header().Get("Cache-Control"); got != "private, no-cache" {
		t.Fatalf("Cache-Control = %q, want private, no-cache", got)
	}
	manifestETag := rec.Header().Get("ETag")
	rec = httptest.NewRecorder()
	ctx, _ = gin.CreateTestContext(rec)
	ctx.Params = gin.Params{{Key: "id", Value: epubBook.ID}}
	ctx.Request = httptest.NewRequest(http.MethodGet, "/api/books/"+epubBook.ID+"/manifest", nil)
	ctx.Request.Header.Set("If-None-Match", manifestETag)
	handler.GetManifest(ctx)
	if rec.Code != http.StatusNotModified {
		t.Fatalf("GetManifest 304 status = %d", rec.Code)
	}

	// Section: 200 -> 304.
	rec = httptest.NewRecorder()
	ctx, _ = gin.CreateTestContext(rec)
	ctx.Params = gin.Params{{Key: "id", Value: epubBook.ID}, {Key: "index", Value: "0"}}
	ctx.Request = httptest.NewRequest(http.MethodGet, "/api/books/"+epubBook.ID+"/sections/0", nil)
	handler.GetSection(ctx)
	if rec.Code != http.StatusOK {
		t.Fatalf("GetSection status = %d body=%s", rec.Code, rec.Body.String())
	}
	secETag := rec.Header().Get("ETag")
	rec = httptest.NewRecorder()
	ctx, _ = gin.CreateTestContext(rec)
	ctx.Params = gin.Params{{Key: "id", Value: epubBook.ID}, {Key: "index", Value: "0"}}
	ctx.Request = httptest.NewRequest(http.MethodGet, "/api/books/"+epubBook.ID+"/sections/0", nil)
	ctx.Request.Header.Set("If-None-Match", secETag)
	handler.GetSection(ctx)
	if rec.Code != http.StatusNotModified {
		t.Fatalf("GetSection 304 status = %d", rec.Code)
	}

	// Missing upload returns 404 via openBookForRender / openBookUpload.
	missingBook := *epubBook
	missingBook.ID = "h-missing"
	missingBook.Filename = "does-not-exist.epub"
	missingBook.ContentHash = ""
	if err := db.CreateBook(&missingBook); err != nil {
		t.Fatal(err)
	}
	rec = httptest.NewRecorder()
	ctx, _ = gin.CreateTestContext(rec)
	ctx.Params = gin.Params{{Key: "id", Value: missingBook.ID}}
	ctx.Request = httptest.NewRequest(http.MethodGet, "/api/books/"+missingBook.ID+"/manifest", nil)
	handler.GetManifest(ctx)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("missing GetManifest status = %d, want 404", rec.Code)
	}

	// Summary endpoint hits GetBookLibrarySummaryAndResume.
	rec = httptest.NewRecorder()
	ctx, _ = gin.CreateTestContext(rec)
	ctx.Request = httptest.NewRequest(http.MethodGet, "/api/books/summary", nil)
	handler.Summary(ctx)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"total":2`) {
		t.Fatalf("Summary status = %d body=%s", rec.Code, rec.Body.String())
	}

	// Cover 304 short-circuit keeps private, no-cache.
	coverName := "cover-304.png"
	if err := os.WriteFile(filepath.Join(uploadDir, coverName), buildRenderHandlerTestPNG(t), 0600); err != nil {
		t.Fatal(err)
	}
	epubBook.CoverPath = coverName
	if _, err := db.UpdateBook(epubBook.ID, storage.PersonalLibrary, func(b *models.Book) bool {
		b.CoverPath = coverName
		return true
	}); err != nil {
		t.Fatal(err)
	}
	rec = httptest.NewRecorder()
	ctx, _ = gin.CreateTestContext(rec)
	ctx.Params = gin.Params{{Key: "id", Value: epubBook.ID}}
	ctx.Request = httptest.NewRequest(http.MethodGet, "/api/books/"+epubBook.ID+"/cover", nil)
	handler.GetCover(ctx)
	if rec.Code != http.StatusOK || rec.Header().Get("Cache-Control") != "private, no-cache" {
		t.Fatalf("GetCover status = %d cc=%q", rec.Code, rec.Header().Get("Cache-Control"))
	}
	coverETag := rec.Header().Get("ETag")
	rec = httptest.NewRecorder()
	ctx, _ = gin.CreateTestContext(rec)
	ctx.Params = gin.Params{{Key: "id", Value: epubBook.ID}}
	ctx.Request = httptest.NewRequest(http.MethodGet, "/api/books/"+epubBook.ID+"/cover", nil)
	ctx.Request.Header.Set("If-None-Match", coverETag)
	handler.GetCover(ctx)
	if rec.Code != http.StatusNotModified || rec.Header().Get("Cache-Control") != "private, no-cache" {
		t.Fatalf("GetCover 304 status = %d cc=%q", rec.Code, rec.Header().Get("Cache-Control"))
	}

	// Background PDF preview with RenderCacheDir exercises PreparePDFUpload single session.
	pdfBytes := buildRenderHandlerTestPDF(t)
	pdfName := "preview.pdf"
	if err := os.WriteFile(filepath.Join(uploadDir, pdfName), pdfBytes, 0600); err != nil {
		t.Fatal(err)
	}
	pdfBook := &models.Book{
		ID:              "h-pdf",
		UserID:          storage.PersonalLibrary,
		Title:           "Preview PDF",
		Filename:        pdfName,
		Format:          "pdf",
		Size:            int64(len(pdfBytes)),
		ContentHash:     "pdf-hash-0123456789",
		ProcessingState: models.BookProcessingPending,
		CreatedAt:       time.Now(),
	}
	if err := db.CreateBook(pdfBook); err != nil {
		t.Fatal(err)
	}
	handler.processBookPreview(bookProcessingJob{
		bookID:       pdfBook.ID,
		userID:       pdfBook.UserID,
		initialTitle: pdfBook.Title,
	})
	updated, err := db.GetBookForUser(pdfBook.ID, pdfBook.UserID)
	if err != nil || updated == nil || updated.ProcessingState != models.BookProcessingReady || updated.CoverPath == "" {
		t.Fatalf("expected PDF preview ready with cover, got %+v err=%v", updated, err)
	}

	// Use the offline fallback so both ETags describe the same voice list.
	t.Setenv("TTS_CUSTOM_ENDPOINT", "https://custom.local/tts")
	t.Setenv("TTS_CUSTOM_VOICES_ENDPOINT", "")
	tts := NewTTSHandler()
	rec = httptest.NewRecorder()
	ctx, _ = gin.CreateTestContext(rec)
	ctx.Request = httptest.NewRequest(http.MethodGet, "/api/voices", nil)
	tts.VoiceList(ctx)
	if rec.Code != http.StatusOK || rec.Header().Get("ETag") == "" {
		t.Fatalf("VoiceList status = %d etag=%q", rec.Code, rec.Header().Get("ETag"))
	}
	voicesETag := rec.Header().Get("ETag")
	rec = httptest.NewRecorder()
	ctx, _ = gin.CreateTestContext(rec)
	ctx.Request = httptest.NewRequest(http.MethodGet, "/api/voices", nil)
	ctx.Request.Header.Set("If-None-Match", voicesETag)
	tts.VoiceList(ctx)
	if rec.Code != http.StatusNotModified {
		t.Fatalf("VoiceList 304 status = %d", rec.Code)
	}

	// Resource: 200 -> 304 -> 404.
	rec = httptest.NewRecorder()
	ctx, _ = gin.CreateTestContext(rec)
	ctx.Params = gin.Params{{Key: "id", Value: epubBook.ID}, {Key: "filepath", Value: "/OEBPS/pic.png"}}
	ctx.Request = httptest.NewRequest(http.MethodGet, "/api/books/"+epubBook.ID+"/resources/OEBPS/pic.png", nil)
	handler.GetResource(ctx)
	if rec.Code != http.StatusOK {
		t.Fatalf("GetResource status = %d body=%s", rec.Code, rec.Body.String())
	}
	resETag := rec.Header().Get("ETag")
	rec = httptest.NewRecorder()
	ctx, _ = gin.CreateTestContext(rec)
	ctx.Params = gin.Params{{Key: "id", Value: epubBook.ID}, {Key: "filepath", Value: "/OEBPS/pic.png"}}
	ctx.Request = httptest.NewRequest(http.MethodGet, "/api/books/"+epubBook.ID+"/resources/OEBPS/pic.png", nil)
	ctx.Request.Header.Set("If-None-Match", resETag)
	handler.GetResource(ctx)
	if rec.Code != http.StatusNotModified {
		t.Fatalf("GetResource 304 status = %d", rec.Code)
	}
	rec = httptest.NewRecorder()
	ctx, _ = gin.CreateTestContext(rec)
	ctx.Params = gin.Params{{Key: "id", Value: epubBook.ID}, {Key: "filepath", Value: "/OEBPS/missing.png"}}
	ctx.Request = httptest.NewRequest(http.MethodGet, "/api/books/"+epubBook.ID+"/resources/OEBPS/missing.png", nil)
	handler.GetResource(ctx)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("GetResource missing status = %d", rec.Code)
	}

	// PDF page image & text: 200 -> 304 (exercises openPDFPageSource hash fast path).
	rec = httptest.NewRecorder()
	ctx, _ = gin.CreateTestContext(rec)
	ctx.Params = gin.Params{{Key: "id", Value: pdfBook.ID}, {Key: "page", Value: "0"}}
	ctx.Request = httptest.NewRequest(http.MethodGet, "/api/books/"+pdfBook.ID+"/pages/0/image?w=400", nil)
	handler.GetPDFPageImage(ctx)
	if rec.Code != http.StatusOK {
		t.Fatalf("GetPDFPageImage status = %d body=%s", rec.Code, rec.Body.String())
	}
	imgETag := rec.Header().Get("ETag")
	rec = httptest.NewRecorder()
	ctx, _ = gin.CreateTestContext(rec)
	ctx.Params = gin.Params{{Key: "id", Value: pdfBook.ID}, {Key: "page", Value: "0"}}
	ctx.Request = httptest.NewRequest(http.MethodGet, "/api/books/"+pdfBook.ID+"/pages/0/image?w=400", nil)
	ctx.Request.Header.Set("If-None-Match", imgETag)
	handler.GetPDFPageImage(ctx)
	if rec.Code != http.StatusNotModified {
		t.Fatalf("GetPDFPageImage 304 status = %d", rec.Code)
	}

	rec = httptest.NewRecorder()
	ctx, _ = gin.CreateTestContext(rec)
	ctx.Params = gin.Params{{Key: "id", Value: pdfBook.ID}, {Key: "page", Value: "0"}}
	ctx.Request = httptest.NewRequest(http.MethodGet, "/api/books/"+pdfBook.ID+"/pages/0/text", nil)
	handler.GetPDFPageText(ctx)
	if rec.Code != http.StatusOK {
		t.Fatalf("GetPDFPageText status = %d body=%s", rec.Code, rec.Body.String())
	}
	txtETag := rec.Header().Get("ETag")
	rec = httptest.NewRecorder()
	ctx, _ = gin.CreateTestContext(rec)
	ctx.Params = gin.Params{{Key: "id", Value: pdfBook.ID}, {Key: "page", Value: "0"}}
	ctx.Request = httptest.NewRequest(http.MethodGet, "/api/books/"+pdfBook.ID+"/pages/0/text", nil)
	ctx.Request.Header.Set("If-None-Match", txtETag)
	handler.GetPDFPageText(ctx)
	if rec.Code != http.StatusNotModified {
		t.Fatalf("GetPDFPageText 304 status = %d", rec.Code)
	}

	// Upload rejects unsupported extension and deduplicates matching EPUB.
	rec = httptest.NewRecorder()
	ctx, _ = gin.CreateTestContext(rec)
	ctx.Request = newMultipartUploadRequest(t, "bad.txt", []byte("hello"))
	handler.Upload(ctx)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("unsupported Upload status = %d, want 400", rec.Code)
	}
	rec = httptest.NewRecorder()
	ctx, _ = gin.CreateTestContext(rec)
	ctx.Request = newMultipartUploadRequest(t, "fresh.epub", epubBytes)
	handler.Upload(ctx)
	if rec.Code != http.StatusOK {
		t.Fatalf("valid EPUB Upload status = %d body=%s", rec.Code, rec.Body.String())
	}
	rec = httptest.NewRecorder()
	ctx, _ = gin.CreateTestContext(rec)
	ctx.Request = newMultipartUploadRequest(t, "dup.epub", epubBytes)
	handler.Upload(ctx)
	if rec.Code != http.StatusConflict {
		t.Fatalf("duplicate EPUB Upload status = %d, want 409", rec.Code)
	}

	// Render & cover error branches (invalid path, missing file, symlink, bad index, missing book, no-hash PDF).
	rec = httptest.NewRecorder()
	ctx, _ = gin.CreateTestContext(rec)
	handler.serveCover(ctx, "../escape.png")
	if rec.Code != http.StatusForbidden {
		t.Fatalf("invalid serveCover status = %d, want 403", rec.Code)
	}
	rec = httptest.NewRecorder()
	ctx, _ = gin.CreateTestContext(rec)
	handler.serveCover(ctx, "nonexistent-cover.png")
	if rec.Code != http.StatusNotFound {
		t.Fatalf("missing serveCover status = %d, want 404", rec.Code)
	}
	symName := "sym-cover.png"
	if err := os.Symlink(filepath.Join(uploadDir, coverName), filepath.Join(uploadDir, symName)); err == nil {
		rec = httptest.NewRecorder()
		ctx, _ = gin.CreateTestContext(rec)
		handler.serveCover(ctx, symName)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("symlink serveCover status = %d, want 403", rec.Code)
		}
	}
	// Missing book & bad section/page indexes.
	rec = httptest.NewRecorder()
	ctx, _ = gin.CreateTestContext(rec)
	ctx.Params = gin.Params{{Key: "id", Value: "no-such-book"}}
	ctx.Request = httptest.NewRequest(http.MethodGet, "/api/books/no-such-book/manifest", nil)
	handler.GetManifest(ctx)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("missing book GetManifest status = %d", rec.Code)
	}
	rec = httptest.NewRecorder()
	ctx, _ = gin.CreateTestContext(rec)
	ctx.Params = gin.Params{{Key: "id", Value: epubBook.ID}, {Key: "index", Value: "bad"}}
	ctx.Request = httptest.NewRequest(http.MethodGet, "/api/books/"+epubBook.ID+"/sections/bad", nil)
	handler.GetSection(ctx)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("bad index GetSection status = %d", rec.Code)
	}
	rec = httptest.NewRecorder()
	ctx, _ = gin.CreateTestContext(rec)
	ctx.Params = gin.Params{{Key: "id", Value: epubBook.ID}, {Key: "index", Value: "99"}}
	ctx.Request = httptest.NewRequest(http.MethodGet, "/api/books/"+epubBook.ID+"/sections/99", nil)
	handler.GetSection(ctx)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("out-of-range GetSection status = %d", rec.Code)
	}
	rec = httptest.NewRecorder()
	ctx, _ = gin.CreateTestContext(rec)
	ctx.Params = gin.Params{{Key: "id", Value: missingBook.ID}, {Key: "index", Value: "0"}}
	ctx.Request = httptest.NewRequest(http.MethodGet, "/api/books/"+missingBook.ID+"/sections/0", nil)
	handler.GetSection(ctx)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("missing file GetSection status = %d", rec.Code)
	}
	noHashPDF := *pdfBook
	noHashPDF.ID = "h-pdf-nohash"
	noHashPDF.ContentHash = ""
	noHashPDF.Filename = "missing.pdf"
	if err := db.CreateBook(&noHashPDF); err != nil {
		t.Fatal(err)
	}
	rec = httptest.NewRecorder()
	ctx, _ = gin.CreateTestContext(rec)
	ctx.Params = gin.Params{{Key: "id", Value: noHashPDF.ID}, {Key: "page", Value: "0"}}
	ctx.Request = httptest.NewRequest(http.MethodGet, "/api/books/"+noHashPDF.ID+"/pages/0/image", nil)
	handler.GetPDFPageImage(ctx)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("missing no-hash PDF image status = %d", rec.Code)
	}
	rec = httptest.NewRecorder()
	ctx, _ = gin.CreateTestContext(rec)
	ctx.Params = gin.Params{{Key: "id", Value: pdfBook.ID}, {Key: "page", Value: "bad"}}
	ctx.Request = httptest.NewRequest(http.MethodGet, "/api/books/"+pdfBook.ID+"/pages/bad/image", nil)
	handler.GetPDFPageImage(ctx)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("bad page GetPDFPageImage status = %d", rec.Code)
	}
	rec = httptest.NewRecorder()
	ctx, _ = gin.CreateTestContext(rec)
	ctx.Params = gin.Params{{Key: "id", Value: pdfBook.ID}, {Key: "page", Value: "bad"}}
	ctx.Request = httptest.NewRequest(http.MethodGet, "/api/books/"+pdfBook.ID+"/pages/bad/text", nil)
	handler.GetPDFPageText(ctx)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("bad page GetPDFPageText status = %d", rec.Code)
	}
	rec = httptest.NewRecorder()
	ctx, _ = gin.CreateTestContext(rec)
	ctx.Params = gin.Params{{Key: "id", Value: epubBook.ID}, {Key: "page", Value: "0"}}
	ctx.Request = httptest.NewRequest(http.MethodGet, "/api/books/"+epubBook.ID+"/pages/0/text", nil)
	handler.GetPDFPageText(ctx)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("non-PDF GetPDFPageText status = %d", rec.Code)
	}
}

func TestPDFLexerArrayCommentAndIndirectWindows(t *testing.T) {
	arr := []byte("[(str) % comment\r\n <4142> << /K 1 >> [2 3]] tail")
	end := skipPDFArray(arr, 0, len(arr))
	if end >= len(arr) || arr[end-1] != ']' {
		t.Fatalf("skipPDFArray end = %d (%q)", end, arr)
	}
	for _, broken := range [][]byte{[]byte("[(unterminated"), []byte("[<< /A 1"), []byte("[<41")} {
		_ = skipPDFArray(broken, 0, len(broken))
	}
	for _, cmt := range [][]byte{[]byte("% a\r\nb"), []byte("% a\rb"), []byte("% a\nb"), []byte("% eof")} {
		if next := skipPDFComment(cmt, 0); next <= 0 || next > len(cmt) {
			t.Fatalf("skipPDFComment(%q) = %d", cmt, next)
		}
	}
	head := []byte("10 0 obj\n(Head Title)\nendobj\n")
	tail := []byte("11 0 obj\n(Tail Title)\nendobj\n")
	if raw, ok := findIndirectStringInWindows(pdfIndirectRef{objNum: 10, genNum: 0}, tail, head); !ok || string(raw) != "Head Title" {
		t.Fatalf("findIndirectStringInWindows head = %q ok=%v", raw, ok)
	}
	if raw, ok := findIndirectStringInWindows(pdfIndirectRef{objNum: 11, genNum: 0}, tail, head); !ok || string(raw) != "Tail Title" {
		t.Fatalf("findIndirectStringInWindows tail = %q ok=%v", raw, ok)
	}
	if _, ok := findIndirectStringInWindows(pdfIndirectRef{objNum: 99, genNum: 0}, tail, nil); ok {
		t.Fatal("expected miss for missing indirect object")
	}
}
