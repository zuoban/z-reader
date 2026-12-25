package handlers

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"

	"z-reader/backend/config"
	"z-reader/backend/models"
	"z-reader/backend/storage"
)

func submitReparseJob(t *testing.T, h *BooksHandler, ids []string, mode string) batchReparseResponse {
	t.Helper()
	payload, err := json.Marshal(batchReparseRequest{IDs: ids, Mode: mode})
	if err != nil {
		t.Fatal(err)
	}
	rec := performBatchReparse(h, payload, 0)
	var job batchReparseResponse
	if rec.Code != http.StatusAccepted || json.Unmarshal(rec.Body.Bytes(), &job) != nil ||
		job.ID == "" || job.Status != "queued" || job.FailedIDs == nil || job.UpdatedIDs == nil {
		t.Fatalf("submit = %d %s", rec.Code, rec.Body)
	}
	return job
}

func performReparseJob(h *BooksHandler, id string, cancel bool) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	path := "/api/books/batch/reparse"
	if id != "" {
		path += "/" + id
		c.Params = gin.Params{{Key: "jobID", Value: id}}
	}
	if cancel {
		c.Request = httptest.NewRequest(http.MethodPost, path+"/cancel", nil)
		h.CancelBatchReparse(c)
	} else {
		c.Request = httptest.NewRequest(http.MethodGet, path, nil)
		h.GetBatchReparse(c)
	}
	return rec
}

func readReparseJob(t *testing.T, h *BooksHandler, id string, cancel bool) batchReparseResponse {
	t.Helper()
	rec := performReparseJob(h, id, cancel)
	var job batchReparseResponse
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &job) != nil ||
		job.ID == "" || (id != "" && job.ID != id) {
		t.Fatalf("job %s = %d %s", id, rec.Code, rec.Body)
	}
	return job
}

func awaitReparseJob(t *testing.T, h *BooksHandler, id string) batchReparseResponse {
	t.Helper()
	deadline := time.After(5 * time.Second)
	tick := time.NewTicker(5 * time.Millisecond)
	defer tick.Stop()
	for {
		job := readReparseJob(t, h, id, false)
		if job.Status == "completed" {
			return job
		}
		if job.Status != "queued" && job.Status != "running" {
			t.Fatalf("job stopped: %+v", job)
		}
		select {
		case <-deadline:
			t.Fatalf("job did not finish: %+v", job)
		case <-tick.C:
		}
	}
}

func waitForReparseExtraction(t *testing.T, entered <-chan struct{}) {
	t.Helper()
	select {
	case <-entered:
	case <-time.After(3 * time.Second):
		t.Fatal("extraction did not start")
	}
}

func seedReparseBook(t *testing.T, db *storage.DB, dir, id string, cover []byte) *models.Book {
	t.Helper()
	book := &models.Book{
		ID: id, UserID: storage.PersonalLibrary, Filename: id + ".epub", Format: "epub",
		Title: "Original", CreatedAt: time.Now(), ProcessingState: models.BookProcessingReady,
	}
	content := buildReparseTestEPUB(t, "Extracted", "Writer", cover)
	if err := os.WriteFile(filepath.Join(dir, book.Filename), content, 0600); err != nil {
		t.Fatal(err)
	}
	if err := db.CreateBook(book); err != nil {
		t.Fatal(err)
	}
	return book
}

func TestBatchReparseMetadataStatusAndRetry(t *testing.T) {
	h, dir := newReparseTestHandler(t)
	if rec := performReparseJob(h, "", false); rec.Code != http.StatusOK || rec.Body.String() != "null" {
		t.Fatalf("initial job = %d %s", rec.Code, rec.Body)
	}
	if got := performSingleReparse(h, "missing", "invalid"); got.Code != http.StatusBadRequest {
		t.Fatalf("single invalid mode = %d", got.Code)
	}
	if got := performBatchReparse(h, []byte(`{"ids":["b"],"mode":"invalid"}`), 0); got.Code != http.StatusBadRequest {
		t.Fatalf("batch invalid mode = %d", got.Code)
	}
	seedReparseBook(t, h.db, dir, "existing", nil)
	job := submitReparseJob(t, h, []string{"existing", "later"}, "auto")
	got := awaitReparseJob(t, h, job.ID)
	if !slices.Equal(got.FailedIDs, []string{"later"}) || !slices.Equal(got.UpdatedIDs, []string{"existing"}) {
		t.Fatalf("mixed results: %+v", got)
	}
	if current := readReparseJob(t, h, "", false); current.ID != job.ID || current.Status != "completed" {
		t.Fatalf("current job: %+v", current)
	}
	if done := readReparseJob(t, h, job.ID, true); done.Status != "completed" {
		t.Fatalf("cancel after completion: %+v", done)
	}
	seedReparseBook(t, h.db, dir, "later", nil)
	retry := submitReparseJob(t, h, got.FailedIDs, got.Mode)
	for _, cancel := range []bool{false, true} {
		if rec := performReparseJob(h, job.ID, cancel); rec.Code != http.StatusNotFound {
			t.Fatalf("superseded job = %d %s", rec.Code, rec.Body)
		}
	}
	got = awaitReparseJob(t, h, retry.ID)
	if !slices.Equal(got.UpdatedIDs, []string{"later"}) || len(got.FailedIDs) != 0 {
		t.Fatalf("retry: %+v", got)
	}
}

func TestBatchReparseMetadataCancelKeepsOnlyCommittedResults(t *testing.T) {
	h, dir := newReparseTestHandler(t)
	ids := []string{"good", "missing", "a", "b", "c", "d", "e"}
	for _, id := range ids {
		if id != "missing" {
			seedReparseBook(t, h.db, dir, id, nil)
		}
	}
	entered := make(chan struct{}, len(ids))
	release := make(chan struct{})
	unblock := sync.OnceFunc(func() { close(release) })
	t.Cleanup(unblock)
	h.extractBookPreviewFn = func(file *os.File, format string) (*epubMetadata, []byte, string, error) {
		if filepath.Base(file.Name()) != "good.epub" {
			entered <- struct{}{}
			<-release
		}
		return extractBookPreview(file, format)
	}
	job := submitReparseJob(t, h, ids, "")
	// All workers blocked on later books means both leading results committed.
	for range batchReparseMaxWorkers {
		waitForReparseExtraction(t, entered)
	}
	active := readReparseJob(t, h, "", false)
	if active.Status != "running" || !slices.Equal(active.UpdatedIDs, []string{"good"}) ||
		!slices.Equal(active.FailedIDs, []string{"missing"}) {
		t.Fatalf("running: %+v", active)
	}
	got := readReparseJob(t, h, job.ID, true)
	if got.Status != "cancelled" || !slices.Equal(got.UpdatedIDs, active.UpdatedIDs) ||
		!slices.Equal(got.FailedIDs, active.FailedIDs) {
		t.Fatalf("cancelled: %+v", got)
	}
	next := submitReparseJob(t, h, []string{"good"}, "force")
	if current := readReparseJob(t, h, next.ID, false); current.Status != "queued" {
		t.Fatalf("started before cancelled workers drained: %+v", current)
	}
	unblock()
	awaitReparseJob(t, h, next.ID)
	for _, id := range ids[2:] {
		if book, err := h.db.GetBookForUser(id, storage.PersonalLibrary); err != nil || book == nil || book.Author != "" {
			t.Fatalf("cancelled book %s: %+v, %v", id, book, err)
		}
	}
}

func TestBatchReparseMetadataShutdownAndResume(t *testing.T) {
	h, dir := newReparseTestHandler(t)
	seedReparseBook(t, h.db, dir, "todo", nil)
	entered := make(chan struct{}, 1)
	release := make(chan struct{})
	unblock := sync.OnceFunc(func() { close(release) })
	t.Cleanup(unblock)
	h.extractBookPreviewFn = func(file *os.File, format string) (*epubMetadata, []byte, string, error) {
		entered <- struct{}{}
		<-release
		return extractBookPreview(file, format)
	}
	job := submitReparseJob(t, h, []string{"todo"}, "force")
	waitForReparseExtraction(t, entered)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := h.Close(ctx); !errors.Is(err, context.Canceled) {
		t.Fatalf("timed close: %v", err)
	}
	unblock()
	if err := h.Close(context.Background()); err != nil {
		t.Fatal(err)
	}
	got := readReparseJob(t, h, job.ID, false)
	if got.Status != "running" || len(got.UpdatedIDs)+len(got.FailedIDs) != 0 {
		t.Fatalf("shutdown must keep unfinished work resumable: %+v", got)
	}
	restarted := newBooksHandler(t, &config.Config{UploadDir: dir}, h.db)
	got = awaitReparseJob(t, restarted, job.ID)
	if !slices.Equal(got.UpdatedIDs, []string{"todo"}) {
		t.Fatalf("resumed: %+v", got)
	}
}

func TestBatchReparseMetadataResumesQueuedAndPartialAfterReopen(t *testing.T) {
	for _, status := range []string{"queued", "running"} {
		t.Run(status, func(t *testing.T) {
			dir := t.TempDir()
			path := filepath.Join(dir, "library.db")
			open := func() *storage.DB {
				db, err := storage.Open(path)
				if err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() { _ = db.Close() })
				return db
			}
			db := open()
			seedReparseBook(t, db, dir, "first", nil)
			seedReparseBook(t, db, dir, "last", nil)
			patch := func(body string) {
				c, _ := gin.CreateTestContext(httptest.NewRecorder())
				c.Params = gin.Params{{Key: "id", Value: "last"}}
				c.Request = httptest.NewRequest(http.MethodPatch, "/books/last", strings.NewReader(body))
				(&BooksHandler{db: db}).Update(c)
				if c.Writer.Status() != http.StatusOK {
					t.Fatalf("PATCH %s = %d", body, c.Writer.Status())
				}
			}
			patch(`{"title":"Before queue","author":"Before queue"}`)
			job, err := db.CreateReparseJob([]string{"first", "absent", "last"}, "force")
			if err != nil {
				t.Fatal(err)
			}
			if status == "running" {
				if _, err := db.SetReparseStatus(job.ID, status, ""); err != nil {
					t.Fatal(err)
				}
				_, err := db.FinishReparseItem(job.ID, 0, func(b *models.Book) bool {
					b.Title = "Already processed"
					return true
				})
				if err != nil {
					t.Fatal(err)
				}
			}
			patch(`{"title":"After queue"}`)
			if err := db.Close(); err != nil {
				t.Fatal(err)
			}
			db = open()
			h := newBooksHandler(t, &config.Config{UploadDir: dir}, db)
			got := awaitReparseJob(t, h, job.ID)
			if !slices.Equal(got.UpdatedIDs, []string{"first", "last"}) || !slices.Equal(got.FailedIDs, []string{"absent"}) {
				t.Fatalf("recovered job: %+v", got)
			}
			first, err := db.GetBookForUser("first", storage.PersonalLibrary)
			if err != nil || first == nil || (status == "running" && first.Title != "Already processed") ||
				(status == "queued" && first.Title != "Extracted") {
				t.Fatalf("wrong checkpoint: %+v, %v", first, err)
			}
			last, err := db.GetBookForUser("last", storage.PersonalLibrary)
			if err != nil || last == nil || last.Title != "After queue" || last.Author != "Writer" {
				t.Fatalf("force did not respect edit order: %+v, %v", last, err)
			}
		})
	}
}
