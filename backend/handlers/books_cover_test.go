package handlers

import (
	"archive/zip"
	"bytes"
	"context"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/jpeg"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gin-gonic/gin"

	"z-reader/backend/config"
	"z-reader/backend/internal/singleflight"
	"z-reader/backend/models"
	"z-reader/backend/storage"
)

func writeCoverlessEPUB(t *testing.T, dir, filename string) {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for name, body := range map[string]string{
		"mimetype":               "application/epub+zip",
		"META-INF/container.xml": `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`,
		"content.opf":            `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>No Cover</dc:title></metadata><manifest></manifest><spine></spine></package>`,
	} {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write([]byte(body)); err != nil {
			t.Fatal(err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, filename), buf.Bytes(), 0644); err != nil {
		t.Fatal(err)
	}
}

func newCoverTestHandler(t *testing.T) (*BooksHandler, string) {
	t.Helper()
	gin.SetMode(gin.TestMode)
	db := openHandlerTestDB(t)
	uploadDir := t.TempDir()
	h := NewBooksHandler(&config.Config{UploadDir: uploadDir, MaxUploadBytes: 10 << 20}, db)
	t.Cleanup(func() {
		if err := h.Close(context.Background()); err != nil {
			t.Errorf("BooksHandler.Close failed: %v", err)
		}
	})
	return h, uploadDir
}

func TestGetCoverPersistsCoverMissingAndAvoidsReopeningEPUB(t *testing.T) {
	h, uploadDir := newCoverTestHandler(t)
	writeCoverlessEPUB(t, uploadDir, "coverless.epub")
	book := &models.Book{
		ID:        "book-coverless",
		UserID:    storage.PersonalLibrary,
		Title:     "No Cover",
		Filename:  "coverless.epub",
		Format:    "epub",
		CreatedAt: time.Now(),
	}
	if err := h.db.CreateBook(book); err != nil {
		t.Fatal(err)
	}

	rec := httptest.NewRecorder()
	ctx, _ := gin.CreateTestContext(rec)
	ctx.Params = gin.Params{{Key: "id", Value: book.ID}}
	ctx.Request = httptest.NewRequest(http.MethodGet, "/api/books/"+book.ID+"/cover?size=thumb", nil)
	h.GetCover(ctx)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("first GetCover = %d, want 404", rec.Code)
	}

	stored, err := h.db.GetBookForUser(book.ID, book.UserID)
	if err != nil || stored == nil || !stored.CoverMissing {
		t.Fatalf("expected CoverMissing=true persisted, got %+v, err=%v", stored, err)
	}

	// Replace file with an unreadable directory path or remove it; GetCover should short-circuit on CoverMissing.
	if err := os.Remove(filepath.Join(uploadDir, book.Filename)); err != nil {
		t.Fatal(err)
	}
	rec2 := httptest.NewRecorder()
	ctx2, _ := gin.CreateTestContext(rec2)
	ctx2.Params = gin.Params{{Key: "id", Value: book.ID}}
	ctx2.Request = httptest.NewRequest(http.MethodGet, "/api/books/"+book.ID+"/cover?size=thumb", nil)
	h.GetCover(ctx2)
	if rec2.Code != http.StatusNotFound {
		t.Fatalf("second GetCover = %d, want 404", rec2.Code)
	}

	// Uploading a manual cover clears CoverMissing.
	recUpload := httptest.NewRecorder()
	ctxUpload, _ := gin.CreateTestContext(recUpload)
	ctxUpload.Params = gin.Params{{Key: "id", Value: book.ID}}
	ctxUpload.Request = newMultipartUploadRequest(t, "cover.jpg", writebackCoverJPEG(t))
	h.UploadCover(ctxUpload)
	if recUpload.Code != http.StatusOK {
		t.Fatalf("UploadCover = %d %s", recUpload.Code, recUpload.Body.String())
	}
	afterUpload, err := h.db.GetBookForUser(book.ID, book.UserID)
	if err != nil || afterUpload == nil || afterUpload.CoverMissing || afterUpload.CoverPath == "" || !afterUpload.CoverThumbChecked {
		t.Fatalf("expected CoverMissing=false and CoverThumbChecked=true after upload, got %+v, err=%v", afterUpload, err)
	}
}

func TestGetCoverMarksNonThumbnailableCoverChecked(t *testing.T) {
	h, uploadDir := newCoverTestHandler(t)
	// Minimal valid RIFF WEBP header (not decoded by stdlib image.DecodeConfig).
	webpBytes := []byte("RIFF\x1a\x00\x00\x00WEBPVP8 \x0e\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00")
	coverName := "book-webp.cover.webp"
	if err := os.WriteFile(filepath.Join(uploadDir, coverName), webpBytes, 0644); err != nil {
		t.Fatal(err)
	}
	book := &models.Book{
		ID:        "book-webp",
		UserID:    storage.PersonalLibrary,
		Title:     "WebP Cover",
		Filename:  "book.epub",
		Format:    "epub",
		CoverPath: coverName,
		CreatedAt: time.Now(),
	}
	if err := h.db.CreateBook(book); err != nil {
		t.Fatal(err)
	}

	rec := httptest.NewRecorder()
	ctx, _ := gin.CreateTestContext(rec)
	ctx.Params = gin.Params{{Key: "id", Value: book.ID}}
	ctx.Request = httptest.NewRequest(http.MethodGet, "/api/books/"+book.ID+"/cover?size=thumb", nil)
	h.GetCover(ctx)
	if rec.Code != http.StatusOK {
		t.Fatalf("GetCover(webp thumb) = %d, want 200", rec.Code)
	}

	stored, err := h.db.GetBookForUser(book.ID, book.UserID)
	if err != nil || stored == nil || !stored.CoverThumbChecked || stored.CoverThumbPath != "" {
		t.Fatalf("expected CoverThumbChecked=true and empty CoverThumbPath, got %+v, err=%v", stored, err)
	}
}

func TestCoverFlightGroupDeduplicatesConcurrentCalls(t *testing.T) {
	var group singleflight.Group[string]
	var executions atomic.Int32
	gate := make(chan struct{})

	const callers = 6
	results := make([]string, callers)
	var wg sync.WaitGroup
	wg.Add(callers)
	for i := range callers {
		go func(idx int) {
			defer wg.Done()
			val, err := group.Do("same-key", func() (string, error) {
				executions.Add(1)
				<-gate
				return "thumb.jpg", nil
			})
			if err != nil {
				t.Errorf("unexpected error: %v", err)
			}
			results[idx] = val
		}(i)
	}

	time.Sleep(15 * time.Millisecond)
	close(gate)
	wg.Wait()

	if got := executions.Load(); got != 1 {
		t.Fatalf("singleflight executions = %d, want 1", got)
	}
	for i, val := range results {
		if val != "thumb.jpg" {
			t.Fatalf("caller %d got %q, want thumb.jpg", i, val)
		}
	}
}

func TestResizeCoverThumbnailHandlesJPEGAndRGBA(t *testing.T) {
	// Create a 640x960 JPEG so jpeg.Decode yields *image.YCbCr.
	src := image.NewRGBA(image.Rect(0, 0, 640, 960))
	for y := 0; y < 960; y++ {
		for x := 0; x < 640; x++ {
			src.SetRGBA(x, y, color.RGBA{R: 180, G: 90, B: 60, A: 255})
		}
	}
	var jpgBuf bytes.Buffer
	if err := jpeg.Encode(&jpgBuf, src, &jpeg.Options{Quality: 90}); err != nil {
		t.Fatal(err)
	}
	decodedYCbCr, err := jpeg.Decode(&jpgBuf)
	if err != nil {
		t.Fatal(err)
	}

	for name, img := range map[string]image.Image{
		"ycbcr": decodedYCbCr,
		"rgba":  src,
	} {
		t.Run(name, func(t *testing.T) {
			resized := resizeCoverThumbnail(img, 320, 480)
			if resized.Bounds().Dx() != 320 || resized.Bounds().Dy() != 480 {
				t.Fatalf("got bounds %v, want 320x480", resized.Bounds())
			}
			center := resized.RGBAAt(160, 240)
			if center.R < 165 || center.R > 195 || center.G < 75 || center.G > 105 || center.B < 45 || center.B > 75 || center.A != 255 {
				t.Fatalf("unexpected center pixel %+v", center)
			}
		})
	}
}

func TestResizeCoverThumbnailCompositesTransparentNRGBAOntoWhite(t *testing.T) {
	src := image.NewNRGBA(image.Rect(0, 0, 640, 960))
	for y := 0; y < 960; y++ {
		for x := 0; x < 640; x++ {
			// Fully transparent pixels with dark RGB must composite to white rather than black.
			src.SetNRGBA(x, y, color.NRGBA{R: 0, G: 0, B: 0, A: 0})
		}
	}
	resized := resizeCoverThumbnail(src, 320, 480)
	center := resized.RGBAAt(160, 240)
	if center != (color.RGBA{R: 255, G: 255, B: 255, A: 255}) {
		t.Fatalf("transparent center pixel = %+v, want white", center)
	}
}

func TestGetCoverReturnsETagAndNotModified(t *testing.T) {
	h, uploadDir := newCoverTestHandler(t)
	coverName := "book-etag.cover.jpg"
	if err := os.WriteFile(filepath.Join(uploadDir, coverName), writebackCoverJPEG(t), 0644); err != nil {
		t.Fatal(err)
	}
	book := &models.Book{
		ID:                "book-etag",
		UserID:            storage.PersonalLibrary,
		Title:             "ETag Book",
		Filename:          "book-etag.epub",
		Format:            "epub",
		CoverPath:         coverName,
		CoverThumbChecked: true,
		CreatedAt:         time.Now(),
	}
	if err := h.db.CreateBook(book); err != nil {
		t.Fatal(err)
	}

	rec1 := httptest.NewRecorder()
	ctx1, _ := gin.CreateTestContext(rec1)
	ctx1.Params = gin.Params{{Key: "id", Value: book.ID}}
	ctx1.Request = httptest.NewRequest(http.MethodGet, "/api/books/"+book.ID+"/cover", nil)
	h.GetCover(ctx1)
	if rec1.Code != http.StatusOK {
		t.Fatalf("first GetCover = %d, want 200", rec1.Code)
	}
	etag := rec1.Header().Get("ETag")
	if etag == "" {
		t.Fatal("expected non-empty ETag on served cover")
	}

	rec2 := httptest.NewRecorder()
	ctx2, _ := gin.CreateTestContext(rec2)
	ctx2.Params = gin.Params{{Key: "id", Value: book.ID}}
	ctx2.Request = httptest.NewRequest(http.MethodGet, "/api/books/"+book.ID+"/cover", nil)
	ctx2.Request.Header.Set("If-None-Match", etag)
	h.GetCover(ctx2)
	if rec2.Code != http.StatusNotModified {
		t.Fatalf("conditional GetCover = %d, want 304", rec2.Code)
	}
	if rec2.Body.Len() != 0 {
		t.Fatalf("expected empty body on 304, got %d bytes", rec2.Body.Len())
	}
}

func TestCloseDrainsInFlightCoverCacheAndRejectsNewJobs(t *testing.T) {
	gin.SetMode(gin.TestMode)
	db := openHandlerTestDB(t)
	uploadDir := t.TempDir()
	h := NewBooksHandler(&config.Config{UploadDir: uploadDir, MaxUploadBytes: 10 << 20}, db)

	started := make(chan struct{})
	release := make(chan struct{})
	var completed atomic.Bool

	if ok := h.enqueueCoverCacheTask(func() {
		close(started)
		<-release
		completed.Store(true)
	}); !ok {
		t.Fatal("expected initial cover cache task to be accepted")
	}

	<-started

	closeDone := make(chan struct{})
	go func() {
		_ = h.Close(context.Background())
		close(closeDone)
	}()

	select {
	case <-closeDone:
		t.Fatal("Close() returned while cover cache task was still in flight")
	case <-time.After(30 * time.Millisecond):
	}

	close(release)

	select {
	case <-closeDone:
	case <-time.After(2 * time.Second):
		t.Fatal("Close() timed out waiting for in-flight cover cache task")
	}
	if !completed.Load() {
		t.Fatal("expected in-flight cover cache task to finish before Close() returned")
	}

	// New jobs after Close() must be rejected/skipped and never run.
	var postCloseRan atomic.Bool
	if ok := h.enqueueCoverCacheTask(func() {
		postCloseRan.Store(true)
	}); ok {
		t.Fatal("expected enqueueCoverCacheTask to return false after Close()")
	}
	if ok := h.enqueueCoverCache(&models.Book{ID: "after-close"}, []byte("jpeg"), "image/jpeg"); ok {
		t.Fatal("expected enqueueCoverCache to return false after Close()")
	}
	if postCloseRan.Load() {
		t.Fatal("post-Close cover cache task unexpectedly executed")
	}

	// Repeated Close() must remain safe and idempotent.
	if err := h.Close(context.Background()); err != nil {
		t.Fatalf("repeated Close returned error: %v", err)
	}
}

func TestEnqueueCoverCacheBoundsConcurrencyAndDrainsExtractedCover(t *testing.T) {
	gin.SetMode(gin.TestMode)
	db := openHandlerTestDB(t)
	uploadDir := t.TempDir()
	h := NewBooksHandler(&config.Config{UploadDir: uploadDir, MaxUploadBytes: 10 << 20}, db)

	started := make(chan struct{}, coverCacheMaxConcurrency)
	release := make(chan struct{})
	var active atomic.Int32
	var maxActive atomic.Int32

	for range coverCacheMaxConcurrency {
		if ok := h.enqueueCoverCacheTask(func() {
			cur := active.Add(1)
			for {
				prev := maxActive.Load()
				if cur <= prev || maxActive.CompareAndSwap(prev, cur) {
					break
				}
			}
			started <- struct{}{}
			<-release
			active.Add(-1)
		}); !ok {
			t.Fatal("expected slot within coverCacheMaxConcurrency to be accepted")
		}
	}

	for range coverCacheMaxConcurrency {
		<-started
	}

	var overflowRan atomic.Bool
	if ok := h.enqueueCoverCacheTask(func() {
		overflowRan.Store(true)
	}); ok {
		t.Fatal("expected enqueueCoverCacheTask to drop job when semaphore is full")
	}
	if overflowRan.Load() {
		t.Fatal("overflow cover cache task unexpectedly executed")
	}

	close(release)
	h.coverCacheWG.Wait()
	if got := maxActive.Load(); got > coverCacheMaxConcurrency {
		t.Fatalf("max concurrent cover cache tasks = %d, want <= %d", got, coverCacheMaxConcurrency)
	}

	// End-to-end: GetCover extracts cover, enqueues background cache write,
	// and Close() drains it so CoverPath is persisted before db.Close().
	epubBytes := buildReparseTestEPUB(t, "With Cover", "Author", writebackCoverJPEG(t))
	if err := os.WriteFile(filepath.Join(uploadDir, "with-cover.epub"), epubBytes, 0644); err != nil {
		t.Fatal(err)
	}
	book := &models.Book{
		ID:        "book-with-cover",
		UserID:    storage.PersonalLibrary,
		Title:     "With Cover",
		Filename:  "with-cover.epub",
		Format:    "epub",
		CreatedAt: time.Now(),
	}
	if err := h.db.CreateBook(book); err != nil {
		t.Fatal(err)
	}

	rec := httptest.NewRecorder()
	ctx, _ := gin.CreateTestContext(rec)
	ctx.Params = gin.Params{{Key: "id", Value: book.ID}}
	ctx.Request = httptest.NewRequest(http.MethodGet, "/api/books/"+book.ID+"/cover", nil)
	h.GetCover(ctx)
	if rec.Code != http.StatusOK {
		t.Fatalf("GetCover = %d, want 200", rec.Code)
	}

	if err := h.Close(context.Background()); err != nil {
		t.Fatalf("Close returned error: %v", err)
	}

	stored, err := h.db.GetBookForUser(book.ID, book.UserID)
	if err != nil || stored == nil || stored.CoverPath == "" {
		t.Fatalf("expected extracted cover to be persisted before Close() returned, got %+v, err=%v", stored, err)
	}
}

func encodeLargeTestCoverJPEG(t *testing.T, width, height int, c color.RGBA) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, width, height))
	for y := 0; y < height; y++ {
		for x := 0; x < width; x++ {
			img.Set(x, y, c)
		}
	}
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: 85}); err != nil {
		t.Fatalf("encode large jpeg: %v", err)
	}
	return buf.Bytes()
}

func TestCoverThumbnailRespectsCoverCacheSemAndFallsBackWhenBusyOrCanceled(t *testing.T) {
	largeJPEG := encodeLargeTestCoverJPEG(t, 640, 480, color.RGBA{R: 40, G: 120, B: 200, A: 255})

	t.Run("busy semaphore times out and falls back to original without marking checked", func(t *testing.T) {
		h, uploadDir := newCoverTestHandler(t)
		coverName := "book-busy.cover.jpg"
		if err := os.WriteFile(filepath.Join(uploadDir, coverName), largeJPEG, 0644); err != nil {
			t.Fatal(err)
		}
		book := &models.Book{
			ID:        "book-busy",
			UserID:    storage.PersonalLibrary,
			Title:     "Busy Cover",
			Filename:  "busy.epub",
			Format:    "epub",
			CoverPath: coverName,
			CreatedAt: time.Now().UTC(),
		}
		if err := h.db.CreateBook(book); err != nil {
			t.Fatal(err)
		}

		// Saturate all semaphore slots.
		for range coverCacheMaxConcurrency {
			h.coverCacheSem <- struct{}{}
		}

		reqCtx, cancel := context.WithTimeout(context.Background(), 40*time.Millisecond)
		defer cancel()

		rec := httptest.NewRecorder()
		ctx, _ := gin.CreateTestContext(rec)
		ctx.Params = gin.Params{{Key: "id", Value: book.ID}}
		ctx.Request = httptest.NewRequest(http.MethodGet, "/api/books/"+book.ID+"/cover?size=thumb", nil).WithContext(reqCtx)
		h.GetCover(ctx)

		if rec.Code != http.StatusOK {
			t.Fatalf("GetCover while busy = %d, want 200", rec.Code)
		}
		if !bytes.Equal(rec.Body.Bytes(), largeJPEG) {
			t.Fatalf("expected original cover bytes on fallback, got %d bytes (want %d)", rec.Body.Len(), len(largeJPEG))
		}
		if got := len(h.coverCacheSem); got != coverCacheMaxConcurrency {
			t.Fatalf("semaphore occupancy = %d, want %d (no leak)", got, coverCacheMaxConcurrency)
		}

		stored, err := h.db.GetBookForUser(book.ID, book.UserID)
		if err != nil || stored == nil {
			t.Fatalf("GetBookForUser = %+v, err = %v", stored, err)
		}
		if stored.CoverThumbPath != "" || stored.CoverThumbChecked {
			t.Fatalf("expected CoverThumbChecked=false and empty thumb after timeout fallback, got %+v", stored)
		}

		// Release all slots and verify a subsequent request generates the thumbnail.
		for range coverCacheMaxConcurrency {
			<-h.coverCacheSem
		}

		rec2 := httptest.NewRecorder()
		ctx2, _ := gin.CreateTestContext(rec2)
		ctx2.Params = gin.Params{{Key: "id", Value: book.ID}}
		ctx2.Request = httptest.NewRequest(http.MethodGet, "/api/books/"+book.ID+"/cover?size=thumb", nil)
		h.GetCover(ctx2)
		if rec2.Code != http.StatusOK {
			t.Fatalf("GetCover after release = %d, want 200", rec2.Code)
		}
		cfg, _, err := image.DecodeConfig(bytes.NewReader(rec2.Body.Bytes()))
		if err != nil {
			t.Fatalf("decode served thumbnail: %v", err)
		}
		if cfg.Width != coverThumbnailMaxWidth {
			t.Fatalf("served thumbnail width = %d, want %d", cfg.Width, coverThumbnailMaxWidth)
		}
		if got := len(h.coverCacheSem); got != 0 {
			t.Fatalf("semaphore occupancy after thumb = %d, want 0", got)
		}
	})

	t.Run("canceling one caller in shared flight does not fail sibling caller", func(t *testing.T) {
		h, uploadDir := newCoverTestHandler(t)
		coverName := "book-shared.cover.jpg"
		if err := os.WriteFile(filepath.Join(uploadDir, coverName), largeJPEG, 0644); err != nil {
			t.Fatal(err)
		}
		book := &models.Book{
			ID:        "book-shared",
			UserID:    storage.PersonalLibrary,
			Title:     "Shared Flight",
			Filename:  "shared.epub",
			Format:    "epub",
			CoverPath: coverName,
			CreatedAt: time.Now().UTC(),
		}
		if err := h.db.CreateBook(book); err != nil {
			t.Fatal(err)
		}

		for range coverCacheMaxConcurrency {
			h.coverCacheSem <- struct{}{}
		}

		ctx1, cancel1 := context.WithCancel(context.Background())
		rec1 := httptest.NewRecorder()
		done1 := make(chan struct{})
		go func() {
			defer close(done1)
			c, _ := gin.CreateTestContext(rec1)
			c.Params = gin.Params{{Key: "id", Value: book.ID}}
			c.Request = httptest.NewRequest(http.MethodGet, "/api/books/"+book.ID+"/cover?size=thumb", nil).WithContext(ctx1)
			h.GetCover(c)
		}()

		rec2 := httptest.NewRecorder()
		done2 := make(chan struct{})
		go func() {
			defer close(done2)
			c, _ := gin.CreateTestContext(rec2)
			c.Params = gin.Params{{Key: "id", Value: book.ID}}
			c.Request = httptest.NewRequest(http.MethodGet, "/api/books/"+book.ID+"/cover?size=thumb", nil)
			h.GetCover(c)
		}()

		// Wait until both callers have joined the singleflight entry.
		deadline := time.Now().Add(2 * time.Second)
		for {
			waiters := h.coverThumbFlights.Waiters(book.ID + ":" + book.CoverPath)
			if waiters == 2 {
				break
			}
			if time.Now().After(deadline) {
				t.Fatalf("timed out waiting for both callers to join flight (waiters=%d)", waiters)
			}
			time.Sleep(5 * time.Millisecond)
		}

		// Cancel caller 1; it should fall back to original cover while caller 2 continues waiting.
		cancel1()
		select {
		case <-done1:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for canceled caller 1 to return")
		}
		if rec1.Code != http.StatusOK || !bytes.Equal(rec1.Body.Bytes(), largeJPEG) {
			t.Fatalf("canceled caller 1 = status %d len %d, want 200 with original cover (%d bytes)", rec1.Code, rec1.Body.Len(), len(largeJPEG))
		}
		select {
		case <-done2:
			t.Fatal("caller 2 completed before any semaphore slot was released")
		case <-time.After(25 * time.Millisecond):
		}

		// Free one slot; caller 2 should finish and receive the generated thumbnail.
		<-h.coverCacheSem
		select {
		case <-done2:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for caller 2 to complete")
		}
		if rec2.Code != http.StatusOK {
			t.Fatalf("caller 2 status = %d, want 200", rec2.Code)
		}
		cfg, _, err := image.DecodeConfig(bytes.NewReader(rec2.Body.Bytes()))
		if err != nil {
			t.Fatalf("decode caller 2 thumbnail: %v", err)
		}
		if cfg.Width != coverThumbnailMaxWidth {
			t.Fatalf("caller 2 thumbnail width = %d, want %d", cfg.Width, coverThumbnailMaxWidth)
		}

		// Release remaining test slots.
		for range coverCacheMaxConcurrency - 1 {
			<-h.coverCacheSem
		}
		if got := len(h.coverCacheSem); got != 0 {
			t.Fatalf("semaphore occupancy = %d, want 0", got)
		}
	})

	t.Run("concurrent requests across books respect bounded semaphore and closed handler", func(t *testing.T) {
		h, uploadDir := newCoverTestHandler(t)
		h.coverCacheSem = nil // verify lazy initialization under coverCacheMu

		const totalBooks = 6
		for i := range totalBooks {
			coverName := fmt.Sprintf("book-conc-%d.cover.jpg", i)
			if err := os.WriteFile(filepath.Join(uploadDir, coverName), largeJPEG, 0644); err != nil {
				t.Fatal(err)
			}
			book := &models.Book{
				ID:        fmt.Sprintf("book-conc-%d", i),
				UserID:    storage.PersonalLibrary,
				Title:     fmt.Sprintf("Conc %d", i),
				Filename:  fmt.Sprintf("conc-%d.epub", i),
				Format:    "epub",
				CoverPath: coverName,
				CreatedAt: time.Now().UTC(),
			}
			if err := h.db.CreateBook(book); err != nil {
				t.Fatal(err)
			}
		}

		var wg sync.WaitGroup
		errs := make(chan error, totalBooks)
		for i := range totalBooks {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				rec := httptest.NewRecorder()
				c, _ := gin.CreateTestContext(rec)
				bookID := fmt.Sprintf("book-conc-%d", idx)
				c.Params = gin.Params{{Key: "id", Value: bookID}}
				c.Request = httptest.NewRequest(http.MethodGet, "/api/books/"+bookID+"/cover?size=thumb", nil)
				h.GetCover(c)
				if rec.Code != http.StatusOK {
					errs <- fmt.Errorf("book %s status = %d", bookID, rec.Code)
					return
				}
				cfg, _, err := image.DecodeConfig(bytes.NewReader(rec.Body.Bytes()))
				if err != nil {
					errs <- fmt.Errorf("book %s decode: %w", bookID, err)
					return
				}
				if cfg.Width != coverThumbnailMaxWidth {
					errs <- fmt.Errorf("book %s width = %d, want %d", bookID, cfg.Width, coverThumbnailMaxWidth)
				}
			}(i)
		}
		wg.Wait()
		close(errs)
		for err := range errs {
			t.Fatal(err)
		}
		if h.coverCacheSem == nil || len(h.coverCacheSem) != 0 {
			t.Fatalf("expected lazily initialized empty coverCacheSem, got %v len=%d", h.coverCacheSem, len(h.coverCacheSem))
		}

		// After Close(), synchronous thumbnail generation falls back cleanly.
		closedBook := &models.Book{
			ID:        "book-closed-thumb",
			UserID:    storage.PersonalLibrary,
			Title:     "Closed",
			Filename:  "closed.epub",
			Format:    "epub",
			CoverPath: "book-conc-0.cover.jpg",
			CreatedAt: time.Now().UTC(),
		}
		if err := h.db.CreateBook(closedBook); err != nil {
			t.Fatal(err)
		}
		if err := h.Close(context.Background()); err != nil {
			t.Fatalf("Close returned error: %v", err)
		}

		got, err := h.cacheCoverThumbnail(context.Background(), closedBook)
		if err != nil || got != closedBook || got.CoverThumbChecked || got.CoverThumbPath != "" {
			t.Fatalf("cacheCoverThumbnail after Close = (%+v, %v), want fallback snapshot", got, err)
		}
	})
}

func TestCoverDeletePreventsBackgroundCacheResurrection(t *testing.T) {
	h, uploadDir := newCoverTestHandler(t)
	jpegData := writebackCoverJPEG(t)

	book := &models.Book{
		ID:        "book-del-cover",
		UserID:    storage.PersonalLibrary,
		Title:     "Deleted Cover Book",
		Filename:  "deleted-cover.epub",
		Format:    "epub",
		CreatedAt: time.Now().UTC(),
	}
	if err := h.db.CreateBook(book); err != nil {
		t.Fatal(err)
	}

	// Upload an initial cover, then explicitly delete it.
	recUpload := httptest.NewRecorder()
	ctxUpload, _ := gin.CreateTestContext(recUpload)
	ctxUpload.Params = gin.Params{{Key: "id", Value: book.ID}}
	ctxUpload.Request = newMultipartUploadRequest(t, "cover.jpg", jpegData)
	h.UploadCover(ctxUpload)
	if recUpload.Code != http.StatusOK {
		t.Fatalf("UploadCover = %d %s", recUpload.Code, recUpload.Body.String())
	}

	recDelete := httptest.NewRecorder()
	ctxDelete, _ := gin.CreateTestContext(recDelete)
	ctxDelete.Params = gin.Params{{Key: "id", Value: book.ID}}
	ctxDelete.Request = httptest.NewRequest(http.MethodDelete, "/api/books/"+book.ID+"/cover", nil)
	h.DeleteCover(ctxDelete)
	if recDelete.Code != http.StatusOK {
		t.Fatalf("DeleteCover = %d %s", recDelete.Code, recDelete.Body.String())
	}

	// Prepare a candidate cover as if background extraction finished after DeleteCover.
	candidate, err := h.prepareExtractedCover(book.ID, jpegData, "image/jpeg")
	if err != nil {
		t.Fatal(err)
	}
	if candidate.path == "" {
		t.Fatal("expected prepared candidate cover path")
	}

	updated, err := h.commitCover(book, candidate, false)
	if err != nil {
		t.Fatalf("commitCover returned error: %v", err)
	}
	if updated.CoverPath != "" || updated.CoverThumbPath != "" || !updated.CoverMissing {
		t.Fatalf("deleted cover was resurrected by background commit: %+v", updated)
	}
	if _, err := os.Stat(filepath.Join(uploadDir, candidate.path)); !os.IsNotExist(err) {
		t.Fatalf("expected rejected candidate cover %q to be removed, stat err=%v", candidate.path, err)
	}
	if candidate.thumb != "" {
		if _, err := os.Stat(filepath.Join(uploadDir, candidate.thumb)); !os.IsNotExist(err) {
			t.Fatalf("expected rejected candidate thumb %q to be removed, stat err=%v", candidate.thumb, err)
		}
	}

	// Also verify cacheExtractedCover respects CoverMissing and leaves no files behind.
	h.cacheExtractedCover(book, jpegData, "image/jpeg")
	stored, err := h.db.GetBookForUser(book.ID, book.UserID)
	if err != nil || stored == nil || stored.CoverPath != "" || !stored.CoverMissing {
		t.Fatalf("deleted cover was resurrected by cacheExtractedCover: %+v, err=%v", stored, err)
	}
	entries, err := os.ReadDir(uploadDir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		t.Fatalf("expected uploadDir to have no orphan cover files, got %d entries", len(entries))
	}
}

func TestWriteNotModifiedIfETagMatches(t *testing.T) {
	gin.SetMode(gin.TestMode)

	const rawETag = "deadbeef1234"
	tests := []struct {
		name    string
		headers []string
		want304 bool
	}{
		{name: "exact match", headers: []string{`"deadbeef1234"`}, want304: true},
		{name: "weak ETag match", headers: []string{`W/"deadbeef1234"`}, want304: true},
		{name: "comma-separated list with weak match", headers: []string{`"other", W/"deadbeef1234", "third"`}, want304: true},
		{name: "quoted tag containing comma before match", headers: []string{`"a,b", "deadbeef1234"`}, want304: true},
		{name: "wildcard star", headers: []string{`*`}, want304: true},
		{name: "wildcard star with whitespace", headers: []string{`  *  `}, want304: true},
		{name: "multiple header lines", headers: []string{`"first"`, `W/"deadbeef1234"`}, want304: true},
		{name: "empty header", headers: nil, want304: false},
		{name: "non-matching single tag", headers: []string{`"other"`}, want304: false},
		{name: "non-matching multi-tag list", headers: []string{`"first", W/"second", "third"`}, want304: false},
		{name: "lowercase weak prefix rejected per RFC 9110", headers: []string{`w/"deadbeef1234"`}, want304: false},
		{name: "unquoted token rejected", headers: []string{`deadbeef1234`}, want304: false},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			rec := httptest.NewRecorder()
			ctx, _ := gin.CreateTestContext(rec)
			req := httptest.NewRequest(http.MethodGet, "/api/books/1/cover", nil)
			for _, h := range tc.headers {
				req.Header.Add("If-None-Match", h)
			}
			ctx.Request = req

			serveContentWithETag(ctx, "cover.jpg", time.Time{}, rawETag, bytes.NewReader([]byte("cover-bytes")))
			if gotETag := rec.Header().Get("ETag"); gotETag != `"`+rawETag+`"` {
				t.Fatalf("ETag header = %q, want %q", gotETag, `"`+rawETag+`"`)
			}
			if tc.want304 && rec.Code != http.StatusNotModified {
				t.Fatalf("status = %d, want 304", rec.Code)
			}
			if !tc.want304 && rec.Code != http.StatusOK {
				t.Fatalf("status = %d, want 200 for non-matching header %v", rec.Code, tc.headers)
			}
		})
	}
}

func waitForCoverFilePrefix(t *testing.T, uploadDir, bookID string) {
	t.Helper()
	prefix := bookID + "."
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		entries, err := os.ReadDir(uploadDir)
		if err != nil {
			t.Fatalf("ReadDir(%s): %v", uploadDir, err)
		}
		for _, entry := range entries {
			name := entry.Name()
			if strings.HasPrefix(name, prefix) && strings.Contains(name, ".cover") {
				return
			}
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for cover file for book %q in %s", bookID, uploadDir)
}

func assertNoCoverFilesForBook(t *testing.T, uploadDir, bookID string) {
	t.Helper()
	prefix := bookID + "."
	entries, err := os.ReadDir(uploadDir)
	if err != nil {
		t.Fatalf("ReadDir(%s): %v", uploadDir, err)
	}
	for _, entry := range entries {
		name := entry.Name()
		if strings.HasPrefix(name, prefix) && strings.Contains(name, ".cover") {
			t.Fatalf("unexpected orphan cover file %q for book %q", name, bookID)
		}
	}
}

func assertThumbnailWidth(t *testing.T, uploadDir, thumbName string) {
	t.Helper()
	if thumbName == "" {
		t.Fatal("expected non-empty thumbnail filename")
	}
	data, err := os.ReadFile(filepath.Join(uploadDir, thumbName))
	if err != nil {
		t.Fatalf("read thumbnail %q: %v", thumbName, err)
	}
	cfg, _, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil {
		t.Fatalf("decode thumbnail %q: %v", thumbName, err)
	}
	if cfg.Width != coverThumbnailMaxWidth {
		t.Fatalf("thumbnail %q width = %d, want %d", thumbName, cfg.Width, coverThumbnailMaxWidth)
	}
}

func holdCoverCacheTasks(t *testing.T, h *BooksHandler, count int) (release func()) {
	t.Helper()
	started := make(chan struct{}, count)
	gate := make(chan struct{})
	var releaseOnce sync.Once
	release = func() {
		releaseOnce.Do(func() {
			close(gate)
		})
	}
	t.Cleanup(release)
	for i := range count {
		if ok := h.enqueueCoverCacheTask(func() {
			started <- struct{}{}
			<-gate
		}); !ok {
			t.Fatalf("failed to hold queued cover cache slot %d/%d", i+1, count)
		}
	}
	for range count {
		select {
		case <-started:
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for held cover cache tasks to start")
		}
	}
	return release
}

func TestEnqueueCoverCacheNoNestedDeadlock(t *testing.T) {
	largeJPEG := encodeLargeTestCoverJPEG(t, 640, 480, color.RGBA{R: 20, G: 140, B: 210, A: 255})

	t.Run("real enqueueCoverCache completes on last available slot without nested deadlock", func(t *testing.T) {
		h, uploadDir := newCoverTestHandler(t)
		book := &models.Book{
			ID:        "book-last-slot",
			UserID:    storage.PersonalLibrary,
			Title:     "Last Slot",
			Filename:  "last-slot.epub",
			Format:    "epub",
			CreatedAt: time.Now().UTC(),
		}
		if err := h.db.CreateBook(book); err != nil {
			t.Fatal(err)
		}

		// Occupy coverCacheMaxConcurrency-1 slots so the real enqueueCoverCache task
		// takes the final slot. Any nested acquire inside prepareCover would deadlock.
		releaseHeld := holdCoverCacheTasks(t, h, coverCacheMaxConcurrency-1)

		if ok := h.enqueueCoverCache(book, largeJPEG, "image/jpeg"); !ok {
			t.Fatal("expected enqueueCoverCache to take the final free slot")
		}

		deadline := time.Now().Add(3 * time.Second)
		var stored *models.Book
		for time.Now().Before(deadline) {
			var err error
			stored, err = h.db.GetBookForUser(book.ID, book.UserID)
			if err != nil {
				t.Fatal(err)
			}
			if stored != nil && stored.CoverPath != "" && stored.CoverThumbPath != "" {
				break
			}
			time.Sleep(10 * time.Millisecond)
		}
		if stored == nil || stored.CoverPath == "" || stored.CoverThumbPath == "" || !stored.CoverThumbChecked {
			t.Fatalf("expected full cover and thumbnail persisted while other slots stay held, got %+v", stored)
		}
		assertThumbnailWidth(t, uploadDir, stored.CoverThumbPath)

		// Wait until the real task has released its slot while the 3 held tasks remain active.
		slotDeadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(slotDeadline) && len(h.coverCacheSem) != coverCacheMaxConcurrency-1 {
			time.Sleep(5 * time.Millisecond)
		}
		if got := len(h.coverCacheSem); got != coverCacheMaxConcurrency-1 {
			t.Fatalf("semaphore occupancy = %d, want %d", got, coverCacheMaxConcurrency-1)
		}

		releaseHeld()
		h.coverCacheWG.Wait()
		if got := len(h.coverCacheSem); got != 0 {
			t.Fatalf("semaphore occupancy after release = %d, want 0", got)
		}
	})

	t.Run("concurrent enqueueCoverCache and GetCover extraction at and above cap", func(t *testing.T) {
		h, uploadDir := newCoverTestHandler(t)
		const totalBooks = coverCacheMaxConcurrency * 2
		epubBytes := buildReparseTestEPUB(t, "Concurrent Cover", "Author", largeJPEG)

		books := make([]*models.Book, totalBooks)
		for i := range totalBooks {
			id := fmt.Sprintf("book-conc-extract-%d", i)
			filename := id + ".epub"
			if err := os.WriteFile(filepath.Join(uploadDir, filename), epubBytes, 0644); err != nil {
				t.Fatal(err)
			}
			book := &models.Book{
				ID:        id,
				UserID:    storage.PersonalLibrary,
				Title:     fmt.Sprintf("Book %d", i),
				Filename:  filename,
				Format:    "epub",
				CreatedAt: time.Now().UTC(),
			}
			if err := h.db.CreateBook(book); err != nil {
				t.Fatal(err)
			}
			books[i] = book
		}

		// Launch 2x coverCacheMaxConcurrency concurrent GetCover requests extracting real covers.
		var wg sync.WaitGroup
		errs := make(chan error, totalBooks)
		for _, book := range books {
			wg.Add(1)
			go func(b *models.Book) {
				defer wg.Done()
				rec := httptest.NewRecorder()
				c, _ := gin.CreateTestContext(rec)
				c.Params = gin.Params{{Key: "id", Value: b.ID}}
				c.Request = httptest.NewRequest(http.MethodGet, "/api/books/"+b.ID+"/cover", nil)
				h.GetCover(c)
				if rec.Code != http.StatusOK {
					errs <- fmt.Errorf("GetCover(%s) = %d", b.ID, rec.Code)
					return
				}
				if !bytes.Equal(rec.Body.Bytes(), largeJPEG) {
					errs <- fmt.Errorf("GetCover(%s) returned %d bytes, want %d", b.ID, rec.Body.Len(), len(largeJPEG))
				}
			}(book)
		}
		wg.Wait()
		close(errs)
		for err := range errs {
			t.Fatal(err)
		}

		// Drain any in-flight background cover cache tasks and verify zero deadlock.
		waitDone := make(chan struct{})
		go func() {
			h.coverCacheWG.Wait()
			close(waitDone)
		}()
		select {
		case <-waitDone:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for concurrent enqueueCoverCache tasks to finish")
		}
		if got := len(h.coverCacheSem); got != 0 {
			t.Fatalf("semaphore occupancy after drain = %d, want 0", got)
		}

		persisted := 0
		for _, book := range books {
			stored, err := h.db.GetBookForUser(book.ID, book.UserID)
			if err != nil || stored == nil {
				t.Fatalf("GetBookForUser(%s) = (%+v, %v)", book.ID, stored, err)
			}
			if stored.CoverPath != "" {
				persisted++
				if stored.CoverThumbPath == "" || !stored.CoverThumbChecked {
					t.Fatalf("book %s persisted cover without thumbnail: %+v", book.ID, stored)
				}
				assertThumbnailWidth(t, uploadDir, stored.CoverThumbPath)
			}
		}
		if persisted == 0 {
			t.Fatal("expected at least one concurrent GetCover extraction to persist cover and thumbnail")
		}

		// Now enqueue exactly coverCacheMaxConcurrency direct enqueueCoverCache tasks on fresh books.
		directBooks := make([]*models.Book, coverCacheMaxConcurrency)
		for i := range coverCacheMaxConcurrency {
			id := fmt.Sprintf("book-direct-enq-%d", i)
			book := &models.Book{
				ID:        id,
				UserID:    storage.PersonalLibrary,
				Title:     id,
				Filename:  id + ".epub",
				Format:    "epub",
				CreatedAt: time.Now().UTC(),
			}
			if err := h.db.CreateBook(book); err != nil {
				t.Fatal(err)
			}
			directBooks[i] = book
			if ok := h.enqueueCoverCache(book, largeJPEG, "image/jpeg"); !ok {
				t.Fatalf("expected enqueueCoverCache(%s) to be accepted", id)
			}
		}

		closeCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := h.Close(closeCtx); err != nil {
			t.Fatalf("Close after %d concurrent enqueueCoverCache tasks: %v", coverCacheMaxConcurrency, err)
		}
		if got := len(h.coverCacheSem); got != 0 {
			t.Fatalf("semaphore occupancy after Close = %d, want 0", got)
		}
		for _, book := range directBooks {
			stored, err := h.db.GetBookForUser(book.ID, book.UserID)
			if err != nil || stored == nil || stored.CoverPath == "" || stored.CoverThumbPath == "" || !stored.CoverThumbChecked {
				t.Fatalf("expected book %s cover+thumb persisted before Close, got %+v, err=%v", book.ID, stored, err)
			}
			assertThumbnailWidth(t, uploadDir, stored.CoverThumbPath)
		}
	})

	t.Run("concurrent direct cacheExtractedCover respects unified cap without deadlock", func(t *testing.T) {
		h, uploadDir := newCoverTestHandler(t)
		const total = coverCacheMaxConcurrency * 2
		books := make([]*models.Book, total)
		for i := range total {
			id := fmt.Sprintf("book-direct-cache-%d", i)
			book := &models.Book{
				ID:        id,
				UserID:    storage.PersonalLibrary,
				Title:     id,
				Filename:  id + ".epub",
				Format:    "epub",
				CreatedAt: time.Now().UTC(),
			}
			if err := h.db.CreateBook(book); err != nil {
				t.Fatal(err)
			}
			books[i] = book
		}

		var wg sync.WaitGroup
		for _, book := range books {
			wg.Add(1)
			go func(b *models.Book) {
				defer wg.Done()
				h.cacheExtractedCover(b, largeJPEG, "image/jpeg")
			}(book)
		}
		done := make(chan struct{})
		go func() {
			wg.Wait()
			close(done)
		}()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for concurrent direct cacheExtractedCover calls")
		}
		if got := len(h.coverCacheSem); got != 0 {
			t.Fatalf("semaphore occupancy = %d, want 0", got)
		}
		for _, book := range books {
			stored, err := h.db.GetBookForUser(book.ID, book.UserID)
			if err != nil || stored == nil || stored.CoverPath == "" || stored.CoverThumbPath == "" || !stored.CoverThumbChecked {
				t.Fatalf("expected book %s cover+thumb persisted, got %+v, err=%v", book.ID, stored, err)
			}
			assertThumbnailWidth(t, uploadDir, stored.CoverThumbPath)
		}
	})
}

func TestCoverCacheUnifiedConcurrencyAcrossQueuedAndNonQueuedPaths(t *testing.T) {
	largeJPEG := encodeLargeTestCoverJPEG(t, 640, 480, color.RGBA{R: 170, G: 70, B: 90, A: 255})
	epubBytes := buildReparseTestEPUB(t, "Unified Cap", "Unified Author", largeJPEG)

	h, uploadDir := newCoverTestHandler(t)
	h.processor.recoveryWG.Wait()

	// Saturate all 4 slots with a mix of 2 queued tasks + 2 non-queued slots.
	releaseQueued := holdCoverCacheTasks(t, h, 2)
	relSlot1, ok1 := h.acquireCoverCacheSlot(context.Background())
	relSlot2, ok2 := h.acquireCoverCacheSlot(context.Background())
	if !ok1 || !ok2 {
		t.Fatalf("expected 2 non-queued slots to be acquired alongside 2 queued tasks (ok1=%v ok2=%v)", ok1, ok2)
	}
	t.Cleanup(relSlot1)
	t.Cleanup(relSlot2)

	if got := len(h.coverCacheSem); got != coverCacheMaxConcurrency {
		t.Fatalf("semaphore occupancy = %d, want %d", got, coverCacheMaxConcurrency)
	}

	// Queued overflow must drop immediately while saturated.
	overflowBook := &models.Book{
		ID:        "unified-overflow",
		UserID:    storage.PersonalLibrary,
		Title:     "Overflow",
		Filename:  "unified-overflow.epub",
		Format:    "epub",
		CreatedAt: time.Now().UTC(),
	}
	if err := h.db.CreateBook(overflowBook); err != nil {
		t.Fatal(err)
	}
	if ok := h.enqueueCoverCache(overflowBook, largeJPEG, "image/jpeg"); ok {
		t.Fatal("expected enqueueCoverCache to reject when unified semaphore is saturated")
	}

	// Prepare fixtures for every non-queued path.
	uploadBook := &models.Book{
		ID:        "unified-upload",
		UserID:    storage.PersonalLibrary,
		Title:     "Upload",
		Filename:  "unified-upload.epub",
		Format:    "epub",
		CreatedAt: time.Now().UTC(),
	}
	reparseBook := &models.Book{
		ID:        "unified-reparse",
		UserID:    storage.PersonalLibrary,
		Title:     "Old Reparse",
		Filename:  "unified-reparse.epub",
		Format:    "epub",
		CreatedAt: time.Now().UTC(),
	}
	procBook := &models.Book{
		ID:              "unified-proc",
		UserID:          storage.PersonalLibrary,
		Title:           "unified-proc",
		Filename:        "unified-proc.epub",
		Format:          "epub",
		ProcessingState: models.BookProcessingPending,
		ContentHash:     "hash-unified-proc",
		CreatedAt:       time.Now().UTC(),
	}
	directCacheBook := &models.Book{
		ID:        "unified-direct-cache",
		UserID:    storage.PersonalLibrary,
		Title:     "Direct Cache",
		Filename:  "unified-direct-cache.epub",
		Format:    "epub",
		CreatedAt: time.Now().UTC(),
	}
	thumbCoverName := "unified-thumb.existing.cover.jpg"
	if err := os.WriteFile(filepath.Join(uploadDir, thumbCoverName), largeJPEG, 0644); err != nil {
		t.Fatal(err)
	}
	thumbBook := &models.Book{
		ID:        "unified-thumb",
		UserID:    storage.PersonalLibrary,
		Title:     "Thumb",
		Filename:  "unified-thumb.epub",
		Format:    "epub",
		CoverPath: thumbCoverName,
		CreatedAt: time.Now().UTC(),
	}

	for _, name := range []string{reparseBook.Filename, procBook.Filename} {
		if err := os.WriteFile(filepath.Join(uploadDir, name), epubBytes, 0644); err != nil {
			t.Fatal(err)
		}
	}
	for _, b := range []*models.Book{uploadBook, reparseBook, procBook, directCacheBook, thumbBook} {
		if err := h.db.CreateBook(b); err != nil {
			t.Fatal(err)
		}
	}

	type pathResult struct {
		name string
		done chan struct{}
		err  error
	}

	uploadRec := httptest.NewRecorder()
	uploadDone := make(chan struct{})
	go func() {
		defer close(uploadDone)
		c, _ := gin.CreateTestContext(uploadRec)
		c.Params = gin.Params{{Key: "id", Value: uploadBook.ID}}
		c.Request = newMultipartUploadRequest(t, "cover.jpg", largeJPEG)
		h.UploadCover(c)
	}()

	reparseRec := httptest.NewRecorder()
	reparseDone := make(chan struct{})
	go func() {
		defer close(reparseDone)
		c, _ := gin.CreateTestContext(reparseRec)
		c.Params = gin.Params{{Key: "id", Value: reparseBook.ID}}
		c.Request = httptest.NewRequest(http.MethodPost, "/api/books/"+reparseBook.ID+"/reparse?mode=force", nil)
		h.ReparseMetadata(c)
	}()

	procDone := make(chan struct{})
	go func() {
		defer close(procDone)
		h.processBookPreview(bookProcessingJob{
			bookID:       procBook.ID,
			userID:       procBook.UserID,
			initialTitle: procBook.Title,
		})
	}()

	var prepCover bookCover
	var prepCoverErr error
	prepCoverDone := make(chan struct{})
	go func() {
		defer close(prepCoverDone)
		prepCover, prepCoverErr = h.prepareCover("unified-prep-cover", ".jpg", bytes.NewReader(largeJPEG))
	}()

	var prepExtracted bookCover
	var prepExtractedErr error
	prepExtractedDone := make(chan struct{})
	go func() {
		defer close(prepExtractedDone)
		prepExtracted, prepExtractedErr = h.prepareExtractedCover("unified-prep-extracted", largeJPEG, "image/jpeg")
	}()

	directCacheDone := make(chan struct{})
	go func() {
		defer close(directCacheDone)
		h.cacheExtractedCover(directCacheBook, largeJPEG, "image/jpeg")
	}()

	var thumbResult *models.Book
	var thumbErr error
	thumbDone := make(chan struct{})
	go func() {
		defer close(thumbDone)
		thumbResult, thumbErr = h.cacheCoverThumbnail(context.Background(), thumbBook)
	}()

	// Deterministically confirm every non-queued path reached the unified semaphore wait.
	for _, bookID := range []string{
		uploadBook.ID,
		reparseBook.ID,
		procBook.ID,
		"unified-prep-cover",
		"unified-prep-extracted",
		directCacheBook.ID,
	} {
		waitForCoverFilePrefix(t, uploadDir, bookID)
	}
	waiterDeadline := time.Now().Add(2 * time.Second)
	for h.coverThumbFlights.Waiters(thumbBook.ID+":"+thumbBook.CoverPath) < 1 {
		if time.Now().After(waiterDeadline) {
			t.Fatal("timed out waiting for cacheCoverThumbnail to block on unified semaphore")
		}
		time.Sleep(5 * time.Millisecond)
	}

	// None of the 7 non-queued paths may complete while all 4 unified slots stay held.
	paths := []pathResult{
		{name: "UploadCover", done: uploadDone},
		{name: "ReparseMetadata", done: reparseDone},
		{name: "processBookPreview", done: procDone},
		{name: "prepareCover", done: prepCoverDone},
		{name: "prepareExtractedCover", done: prepExtractedDone},
		{name: "cacheExtractedCover", done: directCacheDone},
		{name: "cacheCoverThumbnail", done: thumbDone},
	}
	time.Sleep(25 * time.Millisecond)
	for _, p := range paths {
		select {
		case <-p.done:
			t.Fatalf("%s completed while all %d unified slots were held", p.name, coverCacheMaxConcurrency)
		default:
		}
	}

	// Release all 4 held slots; every path must now proceed and complete with thumbnails.
	relSlot1()
	relSlot2()
	releaseQueued()

	for _, p := range paths {
		select {
		case <-p.done:
		case <-time.After(5 * time.Second):
			t.Fatalf("timed out waiting for %s to complete after slots released", p.name)
		}
	}

	if uploadRec.Code != http.StatusOK {
		t.Fatalf("UploadCover = %d %s", uploadRec.Code, uploadRec.Body.String())
	}
	if reparseRec.Code != http.StatusOK {
		t.Fatalf("ReparseMetadata = %d %s", reparseRec.Code, reparseRec.Body.String())
	}
	if prepCoverErr != nil || prepCover.path == "" || prepCover.thumb == "" || !prepCover.thumbChecked {
		t.Fatalf("prepareCover = (%+v, %v), want path+thumb", prepCover, prepCoverErr)
	}
	assertThumbnailWidth(t, uploadDir, prepCover.thumb)
	if prepExtractedErr != nil || prepExtracted.path == "" || prepExtracted.thumb == "" || !prepExtracted.thumbChecked {
		t.Fatalf("prepareExtractedCover = (%+v, %v), want path+thumb", prepExtracted, prepExtractedErr)
	}
	assertThumbnailWidth(t, uploadDir, prepExtracted.thumb)
	if thumbErr != nil || thumbResult == nil || thumbResult.CoverThumbPath == "" || !thumbResult.CoverThumbChecked {
		t.Fatalf("cacheCoverThumbnail = (%+v, %v), want persisted thumb", thumbResult, thumbErr)
	}
	assertThumbnailWidth(t, uploadDir, thumbResult.CoverThumbPath)

	for _, id := range []string{uploadBook.ID, reparseBook.ID, procBook.ID, directCacheBook.ID} {
		stored, err := h.db.GetBookForUser(id, storage.PersonalLibrary)
		if err != nil || stored == nil || stored.CoverPath == "" || stored.CoverThumbPath == "" || !stored.CoverThumbChecked {
			t.Fatalf("book %s = (%+v, %v), want persisted cover+thumb", id, stored, err)
		}
		assertThumbnailWidth(t, uploadDir, stored.CoverThumbPath)
	}

	h.coverCacheWG.Wait()
	if got := len(h.coverCacheSem); got != 0 {
		t.Fatalf("semaphore occupancy after all paths completed = %d, want 0", got)
	}
}

func TestNonQueuedCoverPathsRespectContextCancellationWhenSaturated(t *testing.T) {
	largeJPEG := encodeLargeTestCoverJPEG(t, 640, 480, color.RGBA{R: 50, G: 160, B: 80, A: 255})
	epubBytes := buildReparseTestEPUB(t, "Cancel Title", "Cancel Author", largeJPEG)

	t.Run("UploadCover cancels cleanly without orphan files or DB update", func(t *testing.T) {
		h, uploadDir := newCoverTestHandler(t)
		book := &models.Book{
			ID:        "cancel-upload",
			UserID:    storage.PersonalLibrary,
			Title:     "Upload Cancel",
			Filename:  "cancel-upload.epub",
			Format:    "epub",
			CreatedAt: time.Now().UTC(),
		}
		if err := h.db.CreateBook(book); err != nil {
			t.Fatal(err)
		}

		releaseHeld := holdCoverCacheTasks(t, h, coverCacheMaxConcurrency)

		reqCtx, cancel := context.WithCancel(context.Background())
		rec := httptest.NewRecorder()
		done := make(chan struct{})
		go func() {
			defer close(done)
			c, _ := gin.CreateTestContext(rec)
			c.Params = gin.Params{{Key: "id", Value: book.ID}}
			c.Request = newMultipartUploadRequest(t, "cover.jpg", largeJPEG).WithContext(reqCtx)
			h.UploadCover(c)
		}()

		waitForCoverFilePrefix(t, uploadDir, book.ID)
		cancel()

		select {
		case <-done:
		case <-time.After(2 * time.Second):
			t.Fatal("UploadCover hung after request context cancellation")
		}
		if rec.Body.Len() != 0 {
			t.Fatalf("expected empty response body on canceled UploadCover, got %s", rec.Body.String())
		}
		stored, err := h.db.GetBookForUser(book.ID, book.UserID)
		if err != nil || stored == nil || stored.CoverPath != "" {
			t.Fatalf("canceled UploadCover mutated book: %+v, err=%v", stored, err)
		}
		assertNoCoverFilesForBook(t, uploadDir, book.ID)
		if got := len(h.coverCacheSem); got != coverCacheMaxConcurrency {
			t.Fatalf("semaphore occupancy = %d, want %d", got, coverCacheMaxConcurrency)
		}

		releaseHeld()
		h.coverCacheWG.Wait()
		if got := len(h.coverCacheSem); got != 0 {
			t.Fatalf("semaphore occupancy after release = %d, want 0", got)
		}
	})

	t.Run("ReparseMetadata cancels cleanly without orphan files or DB update", func(t *testing.T) {
		h, uploadDir := newCoverTestHandler(t)
		book := &models.Book{
			ID:        "cancel-reparse",
			UserID:    storage.PersonalLibrary,
			Title:     "Initial",
			Filename:  "cancel-reparse.epub",
			Format:    "epub",
			CreatedAt: time.Now().UTC(),
		}
		if err := os.WriteFile(filepath.Join(uploadDir, book.Filename), epubBytes, 0644); err != nil {
			t.Fatal(err)
		}
		if err := h.db.CreateBook(book); err != nil {
			t.Fatal(err)
		}

		releaseHeld := holdCoverCacheTasks(t, h, coverCacheMaxConcurrency)

		reqCtx, cancel := context.WithCancel(context.Background())
		rec := httptest.NewRecorder()
		done := make(chan struct{})
		go func() {
			defer close(done)
			c, _ := gin.CreateTestContext(rec)
			c.Params = gin.Params{{Key: "id", Value: book.ID}}
			c.Request = httptest.NewRequest(http.MethodPost, "/api/books/"+book.ID+"/reparse?mode=force", nil).WithContext(reqCtx)
			h.ReparseMetadata(c)
		}()

		waitForCoverFilePrefix(t, uploadDir, book.ID)
		cancel()

		select {
		case <-done:
		case <-time.After(2 * time.Second):
			t.Fatal("ReparseMetadata hung after request context cancellation")
		}
		if rec.Body.Len() != 0 {
			t.Fatalf("expected empty body on canceled ReparseMetadata, got %s", rec.Body.String())
		}
		stored, err := h.db.GetBookForUser(book.ID, book.UserID)
		if err != nil || stored == nil || stored.CoverPath != "" || stored.Title != "Initial" {
			t.Fatalf("canceled ReparseMetadata mutated book: %+v, err=%v", stored, err)
		}
		assertNoCoverFilesForBook(t, uploadDir, book.ID)
		if got := len(h.coverCacheSem); got != coverCacheMaxConcurrency {
			t.Fatalf("semaphore occupancy = %d, want %d", got, coverCacheMaxConcurrency)
		}

		releaseHeld()
		h.coverCacheWG.Wait()
		if got := len(h.coverCacheSem); got != 0 {
			t.Fatalf("semaphore occupancy after release = %d, want 0", got)
		}
	})

	t.Run("processBookPreview cancels cleanly via processor context", func(t *testing.T) {
		h, uploadDir := newCoverTestHandler(t)
		h.processor.recoveryWG.Wait()

		book := &models.Book{
			ID:              "cancel-proc",
			UserID:          storage.PersonalLibrary,
			Title:           "cancel-proc",
			Filename:        "cancel-proc.epub",
			Format:          "epub",
			ProcessingState: models.BookProcessingPending,
			ContentHash:     "hash-cancel-proc",
			CreatedAt:       time.Now().UTC(),
		}
		if err := os.WriteFile(filepath.Join(uploadDir, book.Filename), epubBytes, 0644); err != nil {
			t.Fatal(err)
		}
		if err := h.db.CreateBook(book); err != nil {
			t.Fatal(err)
		}

		releaseHeld := holdCoverCacheTasks(t, h, coverCacheMaxConcurrency)

		done := make(chan struct{})
		go func() {
			defer close(done)
			h.processBookPreview(bookProcessingJob{
				bookID:       book.ID,
				userID:       book.UserID,
				initialTitle: book.Title,
			})
		}()

		waitForCoverFilePrefix(t, uploadDir, book.ID)
		h.processor.cancelRun()

		select {
		case <-done:
		case <-time.After(2 * time.Second):
			t.Fatal("processBookPreview hung after processor context cancellation")
		}
		stored, err := h.db.GetBookForUser(book.ID, book.UserID)
		if err != nil || stored == nil || stored.ProcessingState != models.BookProcessingPending || stored.CoverPath != "" {
			t.Fatalf("canceled processBookPreview mutated book: %+v, err=%v", stored, err)
		}
		assertNoCoverFilesForBook(t, uploadDir, book.ID)
		if got := len(h.coverCacheSem); got != coverCacheMaxConcurrency {
			t.Fatalf("semaphore occupancy = %d, want %d", got, coverCacheMaxConcurrency)
		}

		releaseHeld()
		h.coverCacheWG.Wait()
		if got := len(h.coverCacheSem); got != 0 {
			t.Fatalf("semaphore occupancy after release = %d, want 0", got)
		}
	})

	t.Run("direct prepareCoverContext and prepareExtractedCoverContext handle cancellation", func(t *testing.T) {
		h, uploadDir := newCoverTestHandler(t)
		releaseHeld := holdCoverCacheTasks(t, h, coverCacheMaxConcurrency)

		// Pre-canceled context returns immediately without touching disk.
		preCtx, preCancel := context.WithCancel(context.Background())
		preCancel()
		if _, err := h.prepareCoverContext(preCtx, "pre-canceled-cover", ".jpg", bytes.NewReader(largeJPEG)); !errors.Is(err, context.Canceled) {
			t.Fatalf("prepareCoverContext(pre-canceled) err = %v, want context.Canceled", err)
		}
		if _, err := h.prepareExtractedCoverContext(preCtx, "pre-canceled-extracted", largeJPEG, "image/jpeg"); !errors.Is(err, context.Canceled) {
			t.Fatalf("prepareExtractedCoverContext(pre-canceled) err = %v, want context.Canceled", err)
		}
		assertNoCoverFilesForBook(t, uploadDir, "pre-canceled-cover")
		assertNoCoverFilesForBook(t, uploadDir, "pre-canceled-extracted")

		// Mid-wait cancellation unblocks immediately and cleans up the written cover file.
		midCtx, midCancel := context.WithCancel(context.Background())
		var midErr error
		midDone := make(chan struct{})
		go func() {
			defer close(midDone)
			_, midErr = h.prepareExtractedCoverContext(midCtx, "mid-canceled", largeJPEG, "image/jpeg")
		}()

		waitForCoverFilePrefix(t, uploadDir, "mid-canceled")
		midCancel()

		select {
		case <-midDone:
		case <-time.After(2 * time.Second):
			t.Fatal("prepareExtractedCoverContext hung after mid-wait cancellation")
		}
		if !errors.Is(midErr, context.Canceled) {
			t.Fatalf("prepareExtractedCoverContext(mid-canceled) err = %v, want context.Canceled", midErr)
		}
		assertNoCoverFilesForBook(t, uploadDir, "mid-canceled")

		releaseHeld()
		h.coverCacheWG.Wait()
		if got := len(h.coverCacheSem); got != 0 {
			t.Fatalf("semaphore occupancy after release = %d, want 0", got)
		}
	})
}

func TestCoverCacheGracefulShutdownWhileFullAndWaiting(t *testing.T) {
	largeJPEG := encodeLargeTestCoverJPEG(t, 640, 480, color.RGBA{R: 90, G: 110, B: 210, A: 255})
	epubBytes := buildReparseTestEPUB(t, "Shutdown Title", "Shutdown Author", largeJPEG)

	t.Run("stopCoverCache unblocks waiting non-queued callers before held tasks finish", func(t *testing.T) {
		h, uploadDir := newCoverTestHandler(t)
		releaseHeld := holdCoverCacheTasks(t, h, coverCacheMaxConcurrency)

		uploadBook := &models.Book{
			ID:        "stop-upload",
			UserID:    storage.PersonalLibrary,
			Title:     "Stop Upload",
			Filename:  "stop-upload.epub",
			Format:    "epub",
			CreatedAt: time.Now().UTC(),
		}
		reparseBook := &models.Book{
			ID:        "stop-reparse",
			UserID:    storage.PersonalLibrary,
			Title:     "Stop Reparse",
			Filename:  "stop-reparse.epub",
			Format:    "epub",
			CreatedAt: time.Now().UTC(),
		}
		if err := os.WriteFile(filepath.Join(uploadDir, reparseBook.Filename), epubBytes, 0644); err != nil {
			t.Fatal(err)
		}
		cacheBook := &models.Book{
			ID:        "stop-cache",
			UserID:    storage.PersonalLibrary,
			Title:     "Stop Cache",
			Filename:  "stop-cache.epub",
			Format:    "epub",
			CreatedAt: time.Now().UTC(),
		}
		thumbCoverName := "stop-thumb.existing.cover.jpg"
		if err := os.WriteFile(filepath.Join(uploadDir, thumbCoverName), largeJPEG, 0644); err != nil {
			t.Fatal(err)
		}
		thumbBook := &models.Book{
			ID:        "stop-thumb",
			UserID:    storage.PersonalLibrary,
			Title:     "Stop Thumb",
			Filename:  "stop-thumb.epub",
			Format:    "epub",
			CoverPath: thumbCoverName,
			CreatedAt: time.Now().UTC(),
		}
		for _, b := range []*models.Book{uploadBook, reparseBook, cacheBook, thumbBook} {
			if err := h.db.CreateBook(b); err != nil {
				t.Fatal(err)
			}
		}

		uploadRec := httptest.NewRecorder()
		uploadDone := make(chan struct{})
		go func() {
			defer close(uploadDone)
			c, _ := gin.CreateTestContext(uploadRec)
			c.Params = gin.Params{{Key: "id", Value: uploadBook.ID}}
			c.Request = newMultipartUploadRequest(t, "cover.jpg", largeJPEG)
			h.UploadCover(c)
		}()

		var reparsed *models.Book
		var reparseErr *reparseBookError
		reparseDone := make(chan struct{})
		go func() {
			defer close(reparseDone)
			reparsed, reparseErr = h.reparseBook(context.Background(), reparseBook.ID, storage.ReparseForce, nil)
		}()

		var prepCover bookCover
		var prepCoverErr error
		prepCoverDone := make(chan struct{})
		go func() {
			defer close(prepCoverDone)
			prepCover, prepCoverErr = h.prepareCover("stop-prep-cover", ".jpg", bytes.NewReader(largeJPEG))
		}()

		var prepExtracted bookCover
		var prepExtractedErr error
		prepExtractedDone := make(chan struct{})
		go func() {
			defer close(prepExtractedDone)
			prepExtracted, prepExtractedErr = h.prepareExtractedCover("stop-prep-extracted", largeJPEG, "image/jpeg")
		}()

		cacheDone := make(chan struct{})
		go func() {
			defer close(cacheDone)
			h.cacheExtractedCover(cacheBook, largeJPEG, "image/jpeg")
		}()

		var thumbResult *models.Book
		var thumbErr error
		thumbDone := make(chan struct{})
		go func() {
			defer close(thumbDone)
			thumbResult, thumbErr = h.cacheCoverThumbnail(context.Background(), thumbBook)
		}()

		for _, id := range []string{uploadBook.ID, reparseBook.ID, "stop-prep-cover", "stop-prep-extracted", cacheBook.ID} {
			waitForCoverFilePrefix(t, uploadDir, id)
		}
		deadline := time.Now().Add(2 * time.Second)
		for h.coverThumbFlights.Waiters(thumbBook.ID+":"+thumbBook.CoverPath) < 1 {
			if time.Now().After(deadline) {
				t.Fatal("timed out waiting for cacheCoverThumbnail waiter")
			}
			time.Sleep(5 * time.Millisecond)
		}

		// Trigger stopCoverCache while all 4 held slots remain active.
		stopDone := h.stopCoverCache()

		for _, item := range []struct {
			name string
			done chan struct{}
		}{
			{"UploadCover", uploadDone},
			{"reparseBook", reparseDone},
			{"prepareCover", prepCoverDone},
			{"prepareExtractedCover", prepExtractedDone},
			{"cacheExtractedCover", cacheDone},
			{"cacheCoverThumbnail", thumbDone},
		} {
			select {
			case <-item.done:
			case <-time.After(2 * time.Second):
				t.Fatalf("%s hung after stopCoverCache()", item.name)
			}
		}

		// Verify graceful fallback without thumbnail generation (leaving CoverThumbChecked=false).
		if uploadRec.Code != http.StatusOK {
			t.Fatalf("UploadCover on stopCoverCache = %d %s", uploadRec.Code, uploadRec.Body.String())
		}
		if stored, err := h.db.GetBookForUser(uploadBook.ID, uploadBook.UserID); err != nil || stored == nil ||
			stored.CoverPath == "" || stored.CoverThumbPath != "" || stored.CoverThumbChecked {
			t.Fatalf("UploadCover persisted unexpected state on stopCoverCache: %+v, err=%v", stored, err)
		}
		if reparseErr != nil || reparsed == nil || reparsed.CoverPath == "" || reparsed.CoverThumbPath != "" || reparsed.CoverThumbChecked {
			t.Fatalf("reparseBook on stopCoverCache = (%+v, %v), want cover without thumb", reparsed, reparseErr)
		}
		if prepCoverErr != nil || prepCover.path == "" || prepCover.thumb != "" || prepCover.thumbChecked {
			t.Fatalf("prepareCover on stopCoverCache = (%+v, %v), want path without thumb", prepCover, prepCoverErr)
		}
		if prepExtractedErr != nil || prepExtracted.path == "" || prepExtracted.thumb != "" || prepExtracted.thumbChecked {
			t.Fatalf("prepareExtractedCover on stopCoverCache = (%+v, %v), want path without thumb", prepExtracted, prepExtractedErr)
		}
		if stored, err := h.db.GetBookForUser(cacheBook.ID, cacheBook.UserID); err != nil || stored == nil ||
			stored.CoverPath == "" || stored.CoverThumbPath != "" || stored.CoverThumbChecked {
			t.Fatalf("cacheExtractedCover persisted unexpected state on stopCoverCache: %+v, err=%v", stored, err)
		}
		if thumbErr != nil || thumbResult != thumbBook || thumbResult.CoverThumbPath != "" || thumbResult.CoverThumbChecked {
			t.Fatalf("cacheCoverThumbnail on stopCoverCache = (%+v, %v), want fallback snapshot", thumbResult, thumbErr)
		}

		// stopDone must still wait for the 4 active tasks to drain.
		select {
		case <-stopDone:
			t.Fatal("stopCoverCache done closed while held tasks were still active")
		case <-time.After(25 * time.Millisecond):
		}

		releaseHeld()
		select {
		case <-stopDone:
		case <-time.After(2 * time.Second):
			t.Fatal("stopCoverCache timed out waiting for held tasks to drain")
		}
		if got := len(h.coverCacheSem); got != 0 {
			t.Fatalf("semaphore occupancy after drain = %d, want 0", got)
		}
	})

	t.Run("Close drains active cover tasks while unblocking waiting processor and thumbnail callers", func(t *testing.T) {
		gin.SetMode(gin.TestMode)
		db := openHandlerTestDB(t)
		uploadDir := t.TempDir()
		h := NewBooksHandler(&config.Config{UploadDir: uploadDir, MaxUploadBytes: 10 << 20}, db)
		h.processor.recoveryWG.Wait()

		releaseHeld := holdCoverCacheTasks(t, h, coverCacheMaxConcurrency)

		pendingBook := &models.Book{
			ID:              "close-pending",
			UserID:          storage.PersonalLibrary,
			Title:           "close-pending",
			Filename:        "close-pending.epub",
			Format:          "epub",
			ProcessingState: models.BookProcessingPending,
			ContentHash:     "hash-close-pending",
			CreatedAt:       time.Now().UTC(),
		}
		if err := os.WriteFile(filepath.Join(uploadDir, pendingBook.Filename), epubBytes, 0644); err != nil {
			t.Fatal(err)
		}
		if err := h.db.CreateBook(pendingBook); err != nil {
			t.Fatal(err)
		}

		thumbCoverName := "close-thumb.existing.cover.jpg"
		if err := os.WriteFile(filepath.Join(uploadDir, thumbCoverName), largeJPEG, 0644); err != nil {
			t.Fatal(err)
		}
		thumbBook := &models.Book{
			ID:        "close-thumb",
			UserID:    storage.PersonalLibrary,
			Title:     "Close Thumb",
			Filename:  "close-thumb.epub",
			Format:    "epub",
			CoverPath: thumbCoverName,
			CreatedAt: time.Now().UTC(),
		}
		if err := h.db.CreateBook(thumbBook); err != nil {
			t.Fatal(err)
		}

		// Enqueue pending book into bookProcessor and wait until it blocks on acquireCoverCacheSlot.
		h.enqueueBookProcessing(pendingBook)
		waitForCoverFilePrefix(t, uploadDir, pendingBook.ID)

		var thumbResult *models.Book
		var thumbErr error
		thumbDone := make(chan struct{})
		go func() {
			defer close(thumbDone)
			thumbResult, thumbErr = h.cacheCoverThumbnail(context.Background(), thumbBook)
		}()
		deadline := time.Now().Add(2 * time.Second)
		for h.coverThumbFlights.Waiters(thumbBook.ID+":"+thumbBook.CoverPath) < 1 {
			if time.Now().After(deadline) {
				t.Fatal("timed out waiting for cacheCoverThumbnail waiter before Close")
			}
			time.Sleep(5 * time.Millisecond)
		}

		closeErrCh := make(chan error, 1)
		go func() {
			closeErrCh <- h.Close(context.Background())
		}()

		// Both waiting callers (bookProcessor worker and cacheCoverThumbnail) must unblock promptly
		// before the 4 active cover cache tasks finish.
		select {
		case <-thumbDone:
		case <-time.After(2 * time.Second):
			t.Fatal("cacheCoverThumbnail hung during Close()")
		}
		if thumbErr != nil || thumbResult != thumbBook {
			t.Fatalf("cacheCoverThumbnail during Close = (%+v, %v), want fallback snapshot", thumbResult, thumbErr)
		}

		select {
		case <-h.processor.done:
		case <-time.After(2 * time.Second):
			t.Fatal("bookProcessor worker hung on coverCacheSem during Close()")
		}

		select {
		case err := <-closeErrCh:
			t.Fatalf("Close() returned (%v) while 4 cover cache tasks were still active", err)
		case <-time.After(25 * time.Millisecond):
		}

		releaseHeld()

		select {
		case err := <-closeErrCh:
			if err != nil {
				t.Fatalf("Close() returned error: %v", err)
			}
		case <-time.After(3 * time.Second):
			t.Fatal("Close() timed out after held cover cache tasks finished")
		}

		if got := len(h.coverCacheSem); got != 0 {
			t.Fatalf("semaphore occupancy after Close = %d, want 0", got)
		}
		stored, err := h.db.GetBookForUser(pendingBook.ID, pendingBook.UserID)
		if err != nil || stored == nil || stored.ProcessingState != models.BookProcessingPending || stored.CoverPath != "" {
			t.Fatalf("expected pendingBook left pending without cover after shutdown cancel, got %+v, err=%v", stored, err)
		}
		assertNoCoverFilesForBook(t, uploadDir, pendingBook.ID)
	})

	t.Run("lazy initialization of nil coverCacheSem and coverCacheStop is race-free across all paths", func(t *testing.T) {
		gin.SetMode(gin.TestMode)
		db := openHandlerTestDB(t)
		uploadDir := t.TempDir()
		h := NewBooksHandler(&config.Config{UploadDir: uploadDir, MaxUploadBytes: 10 << 20}, db)
		h.coverCacheSem = nil
		h.coverCacheStop = nil

		books := make([]*models.Book, 4)
		for i := range books {
			id := fmt.Sprintf("lazy-book-%d", i)
			b := &models.Book{
				ID:        id,
				UserID:    storage.PersonalLibrary,
				Title:     id,
				Filename:  id + ".epub",
				Format:    "epub",
				CreatedAt: time.Now().UTC(),
			}
			if i == 3 {
				coverName := id + ".existing.cover.jpg"
				if err := os.WriteFile(filepath.Join(uploadDir, coverName), largeJPEG, 0644); err != nil {
					t.Fatal(err)
				}
				b.CoverPath = coverName
			}
			if err := h.db.CreateBook(b); err != nil {
				t.Fatal(err)
			}
			books[i] = b
		}

		var wg sync.WaitGroup
		wg.Add(4)
		go func() {
			defer wg.Done()
			h.enqueueCoverCache(books[0], largeJPEG, "image/jpeg")
		}()
		go func() {
			defer wg.Done()
			_, _ = h.prepareCover(books[1].ID, ".jpg", bytes.NewReader(largeJPEG))
		}()
		go func() {
			defer wg.Done()
			h.cacheExtractedCover(books[2], largeJPEG, "image/jpeg")
		}()
		go func() {
			defer wg.Done()
			_, _ = h.cacheCoverThumbnail(context.Background(), books[3])
		}()
		wg.Wait()

		if err := h.Close(context.Background()); err != nil {
			t.Fatalf("Close after lazy init: %v", err)
		}
		if h.coverCacheSem == nil || cap(h.coverCacheSem) != coverCacheMaxConcurrency || len(h.coverCacheSem) != 0 {
			t.Fatalf("unexpected lazy coverCacheSem: cap=%d len=%d", cap(h.coverCacheSem), len(h.coverCacheSem))
		}
	})
}
