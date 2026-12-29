package handlers

import (
	"bytes"
	"encoding/json"
	"fmt"
	"image"
	"image/jpeg"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"

	"github.com/gin-gonic/gin"

	"z-reader/backend/bookrender"
	"z-reader/backend/models"
)

func TestCBZUploadAndPages(t *testing.T) {
	r, handler, _, _, _ := newRenderTestRouter(t)
	r.GET("/api/books/:id/file", handler.GetFile)
	r.GET("/api/books/:id/cover", handler.GetCover)
	upload := func(data []byte) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		ctx, _ := gin.CreateTestContext(rec)
		ctx.Request = newMultipartUploadRequest(t, "Vol 1.CBZ", data)
		handler.Upload(ctx)
		return rec
	}
	if rec := upload(buildRenderHandlerTestEPUB(t)); rec.Code != http.StatusBadRequest {
		t.Fatalf("renamed EPUB returned %d", rec.Code)
	}
	var first bytes.Buffer
	if err := jpeg.Encode(&first, image.NewGray(image.Rect(0, 0, 11, 12)), nil); err != nil {
		t.Fatal(err)
	}
	raw := zipBytes(t, map[string][]byte{
		"book/10.png":   buildRenderHandlerTestPNG(t),
		"book/2.jpg":    first.Bytes(),
		"ComicInfo.xml": []byte("<ComicInfo>"),
	})
	rec := upload(raw)
	var uploaded models.Book
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &uploaded) != nil ||
		uploaded.Format != "cbz" || uploaded.Title != "Vol 1" {
		t.Fatalf("upload %d: %s", rec.Code, rec.Body.String())
	}
	get := func(path, tag string, status int) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest(http.MethodGet, "/api/books/"+uploaded.ID+"/"+path, nil)
		if tag != "" {
			req.Header.Set("If-None-Match", tag)
		}
		result := httptest.NewRecorder()
		r.ServeHTTP(result, req)
		if result.Code != status {
			t.Fatalf("GET %s returned %d: %s", path, result.Code, result.Body.String())
		}
		return result
	}
	download := get("file", "", 200)
	if download.Header().Get("Content-Type") != "application/vnd.comicbook+zip" || !bytes.Equal(download.Body.Bytes(), raw) {
		t.Fatal("original download changed")
	}
	for _, path := range []string{"pages/0/image", "cover"} {
		page := get(path, "", 200)
		if page.Header().Get("Content-Type") != "image/jpeg" || !bytes.Equal(page.Body.Bytes(), first.Bytes()) {
			t.Fatalf("wrong first page at %s", path)
		}
		if path == "pages/0/image" {
			get(path+"?w=600", page.Header().Get("ETag"), 304)
		}
	}
	var text bookrender.RenderedPDFPageText
	if err := json.Unmarshal(get("pages/0/text", "", 200).Body.Bytes(), &text); err != nil ||
		text.Width != 11 || text.Height != 12 || text.Spans == nil || len(text.Spans) != 0 {
		t.Fatalf("text layer %+v, %v", text, err)
	}
	get("pages/2/image", "", 404)
	get("pages/2/text", "", 404)
}

func TestCBZMultiPageTurningAndConcurrentHandlerReads(t *testing.T) {
	r, handler, _, _, _ := newRenderTestRouter(t)

	const pageCount = 12
	files := make(map[string][]byte, pageCount)
	want := make([][]byte, pageCount)
	for i := range pageCount {
		var buf bytes.Buffer
		img := image.NewGray(image.Rect(0, 0, 10+i, 12+i))
		for p := range img.Pix {
			img.Pix[p] = uint8(i*17 + 3)
		}
		if err := jpeg.Encode(&buf, img, nil); err != nil {
			t.Fatal(err)
		}
		want[i] = buf.Bytes()
		files[fmt.Sprintf("vol1/page_%d.jpg", i+1)] = want[i]
	}

	rec := httptest.NewRecorder()
	ctx, _ := gin.CreateTestContext(rec)
	ctx.Request = newMultipartUploadRequest(t, "MultiPage.cbz", zipBytes(t, files))
	handler.Upload(ctx)
	var uploaded models.Book
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &uploaded) != nil {
		t.Fatalf("upload %d: %s", rec.Code, rec.Body.String())
	}

	// Sequential page turns across the full comic volume.
	for i := range pageCount {
		req := httptest.NewRequest(http.MethodGet, fmt.Sprintf("/api/books/%s/pages/%d/image", uploaded.ID, i), nil)
		res := httptest.NewRecorder()
		r.ServeHTTP(res, req)
		if res.Code != http.StatusOK || res.Header().Get("Content-Type") != "image/jpeg" || !bytes.Equal(res.Body.Bytes(), want[i]) {
			t.Fatalf("page %d: code=%d type=%q match=%v", i, res.Code, res.Header().Get("Content-Type"), bytes.Equal(res.Body.Bytes(), want[i]))
		}
	}

	// Concurrent handler reads across pages under -race.
	var wg sync.WaitGroup
	errCh := make(chan error, pageCount*2)
	for worker := range pageCount * 2 {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			page := idx % pageCount
			req := httptest.NewRequest(http.MethodGet, fmt.Sprintf("/api/books/%s/pages/%d/image", uploaded.ID, page), nil)
			res := httptest.NewRecorder()
			r.ServeHTTP(res, req)
			if res.Code != http.StatusOK || res.Header().Get("Content-Type") != "image/jpeg" || !bytes.Equal(res.Body.Bytes(), want[page]) {
				errCh <- fmt.Errorf("concurrent page %d: code=%d type=%q", page, res.Code, res.Header().Get("Content-Type"))
			}
		}(worker)
	}
	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Fatal(err)
	}
}
