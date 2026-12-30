package handlers

import (
	"bytes"
	"encoding/json"
	"image"
	"image/color"
	"image/jpeg"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/gin-gonic/gin"

	"z-reader/backend/models"
	"z-reader/backend/storage"
)

func buildReparseCacheTestCover(t *testing.T) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 8, 8))
	for y := range 8 {
		for x := range 8 {
			img.Set(x, y, color.RGBA{R: 40, G: 110, B: 180, A: 255})
		}
	}
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: 85}); err != nil {
		t.Fatalf("encode jpeg cover: %v", err)
	}
	return buf.Bytes()
}

func TestBatchReparseInvalidatesSummaryAndReadingStatsCache(t *testing.T) {
	h, dir := newReparseTestHandler(t)
	router := gin.New()
	api := router.Group("/api")
	api.GET("/books/summary", h.Summary)
	RegisterReadingStats(api, h.db)

	book := seedReparseBook(t, h.db, dir, "reparse-cache-book", buildReparseCacheTestCover(t))
	now := time.Now().UTC()
	if err := h.db.SaveProgressIfCurrent(&models.Progress{
		BookID:     book.ID,
		CFI:        "epubcfi(/6/2!/4/2)",
		Percentage: 35,
		DeviceID:   "web",
		UpdatedAt:  now,
	}, storage.PersonalLibrary, nil); err != nil {
		t.Fatalf("SaveProgressIfCurrent failed: %v", err)
	}
	if err := h.db.RecordReadingTime([]storage.ReadingCheckpoint{
		{
			BookID:     book.ID,
			SessionID:  "sess-1",
			Day:        now.Format(time.DateOnly),
			DurationMS: 30000,
		},
	}, now); err != nil {
		t.Fatalf("RecordReadingTime failed: %v", err)
	}

	get := func(path, ifNoneMatch string) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, path, nil)
		if ifNoneMatch != "" {
			req.Header.Set("If-None-Match", ifNoneMatch)
		}
		router.ServeHTTP(rec, req)
		return rec
	}

	type summaryPayload struct {
		storage.BookLibrarySummary
		ResumeBook *storage.ResumeBook `json:"resume_book"`
	}

	// Prime /api/books/summary cache and verify ETag 304 behavior.
	summaryRec1 := get("/api/books/summary", "")
	if summaryRec1.Code != http.StatusOK {
		t.Fatalf("initial /api/books/summary = %d %s", summaryRec1.Code, summaryRec1.Body)
	}
	summaryETag1 := summaryRec1.Header().Get("ETag")
	if summaryETag1 == "" {
		t.Fatal("initial /api/books/summary missing ETag")
	}
	var summary1 summaryPayload
	if err := json.Unmarshal(summaryRec1.Body.Bytes(), &summary1); err != nil {
		t.Fatalf("decode initial summary: %v", err)
	}
	if summary1.ResumeBook == nil || summary1.ResumeBook.Title != "Original" || summary1.ResumeBook.CoverPath != "" {
		t.Fatalf("unexpected initial resume_book: %+v", summary1.ResumeBook)
	}
	if rec := get("/api/books/summary", summaryETag1); rec.Code != http.StatusNotModified {
		t.Fatalf("cached /api/books/summary with matching ETag = %d, want 304", rec.Code)
	}

	// Prime /api/reading-stats cache and verify ETag 304 behavior.
	statsRec1 := get("/api/reading-stats", "")
	if statsRec1.Code != http.StatusOK {
		t.Fatalf("initial /api/reading-stats = %d %s", statsRec1.Code, statsRec1.Body)
	}
	statsETag1 := statsRec1.Header().Get("ETag")
	if statsETag1 == "" {
		t.Fatal("initial /api/reading-stats missing ETag")
	}
	var stats1 storage.ReadingStats
	if err := json.Unmarshal(statsRec1.Body.Bytes(), &stats1); err != nil {
		t.Fatalf("decode initial stats: %v", err)
	}
	if len(stats1.Books) != 1 || stats1.Books[0].Title != "Original" {
		t.Fatalf("unexpected initial reading stats books: %+v", stats1.Books)
	}
	if rec := get("/api/reading-stats", statsETag1); rec.Code != http.StatusNotModified {
		t.Fatalf("cached /api/reading-stats with matching ETag = %d, want 304", rec.Code)
	}

	summaryRevBefore := h.db.SummaryRevision()
	statsRevBefore := h.db.StatsRevision()

	// Run batch reparse to update title, author, and cover via FinishReparseItem.
	job := submitReparseJob(t, h, []string{book.ID}, storage.ReparseForce)
	done := awaitReparseJob(t, h, job.ID)
	if len(done.UpdatedIDs) != 1 || done.UpdatedIDs[0] != book.ID {
		t.Fatalf("unexpected reparse completion: %+v", done)
	}

	// /api/books/summary must invalidate its cached payload and ETag immediately
	// once reparse completes (even during bbolt's fdatasync window) instead of
	// returning a stale 304.
	summaryRec2 := get("/api/books/summary", summaryETag1)
	if summaryRec2.Code != http.StatusOK {
		t.Fatalf("post-reparse /api/books/summary with old ETag = %d, want 200 (rev %d->%d, statsRev %d->%d, etag=%q->%q, body=%s)",
			summaryRec2.Code, summaryRevBefore, h.db.SummaryRevision(), statsRevBefore, h.db.StatsRevision(),
			summaryETag1, summaryRec2.Header().Get("ETag"), summaryRec2.Body)
	}
	summaryETag2 := summaryRec2.Header().Get("ETag")
	if summaryETag2 == "" || summaryETag2 == summaryETag1 {
		t.Fatalf("post-reparse /api/books/summary ETag did not change: old=%q new=%q", summaryETag1, summaryETag2)
	}
	var summary2 summaryPayload
	if err := json.Unmarshal(summaryRec2.Body.Bytes(), &summary2); err != nil {
		t.Fatalf("decode post-reparse summary: %v", err)
	}
	if summary2.ResumeBook == nil ||
		summary2.ResumeBook.Title != "Extracted" ||
		summary2.ResumeBook.Author != "Writer" ||
		summary2.ResumeBook.CoverPath == "" {
		t.Fatalf("post-reparse resume_book not refreshed: %+v", summary2.ResumeBook)
	}

	// /api/reading-stats must likewise return fresh data and a new ETag immediately.
	statsRec2 := get("/api/reading-stats", statsETag1)
	if statsRec2.Code != http.StatusOK {
		t.Fatalf("post-reparse /api/reading-stats with old ETag = %d, want 200 (body=%s)", statsRec2.Code, statsRec2.Body)
	}
	statsETag2 := statsRec2.Header().Get("ETag")
	if statsETag2 == "" || statsETag2 == statsETag1 {
		t.Fatalf("post-reparse /api/reading-stats ETag did not change: old=%q new=%q", statsETag1, statsETag2)
	}
	var stats2 storage.ReadingStats
	if err := json.Unmarshal(statsRec2.Body.Bytes(), &stats2); err != nil {
		t.Fatalf("decode post-reparse stats: %v", err)
	}
	if len(stats2.Books) != 1 || stats2.Books[0].Title != "Extracted" {
		t.Fatalf("post-reparse reading stats title not refreshed: %+v", stats2.Books)
	}

	// Once FinishReparseItem's synchronous commit finishes, revisions must be
	// strictly higher and steady-state caching must resume with 304 on new ETags.
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if h.db.SummaryRevision() > summaryRevBefore && h.db.StatsRevision() > statsRevBefore {
			break
		}
		time.Sleep(time.Millisecond)
	}
	if h.db.SummaryRevision() <= summaryRevBefore || h.db.StatsRevision() <= statsRevBefore {
		t.Fatalf("revisions did not settle above pre-reparse values: summary %d->%d, stats %d->%d",
			summaryRevBefore, h.db.SummaryRevision(), statsRevBefore, h.db.StatsRevision())
	}

	summaryStable := get("/api/books/summary", summaryETag1)
	if summaryStable.Code != http.StatusOK {
		t.Fatalf("settled /api/books/summary with old ETag = %d, want 200", summaryStable.Code)
	}
	if rec := get("/api/books/summary", summaryStable.Header().Get("ETag")); rec.Code != http.StatusNotModified {
		t.Fatalf("settled /api/books/summary with new ETag = %d, want 304", rec.Code)
	}

	statsStable := get("/api/reading-stats", statsETag1)
	if statsStable.Code != http.StatusOK {
		t.Fatalf("settled /api/reading-stats with old ETag = %d, want 200", statsStable.Code)
	}
	if rec := get("/api/reading-stats", statsStable.Header().Get("ETag")); rec.Code != http.StatusNotModified {
		t.Fatalf("settled /api/reading-stats with new ETag = %d, want 304", rec.Code)
	}
}
