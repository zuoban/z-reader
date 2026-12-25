package handlers

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"

	"z-reader/backend/models"
	"z-reader/backend/storage"
	"z-reader/backend/telemetry"
)

func metricCounts(t *testing.T) map[string]int {
	t.Helper()
	var output strings.Builder
	telemetry.AppendPrometheus(&output)
	counts := map[string]int{}
	for line := range strings.SplitSeq(output.String(), "\n") {
		if strings.Contains(line, "private-text") {
			t.Fatal("metric includes client input")
		}
		name, raw, ok := strings.Cut(line, " ")
		if ok && !strings.HasPrefix(line, "#") {
			if count, err := strconv.Atoi(raw); err == nil {
				counts[name] = count
			}
		}
	}
	return counts
}

func TestClientMetricValidation(t *testing.T) {
	r := gin.New()
	r.POST("/", ReportClientMetric)
	before := metricCounts(t)
	post := func(body string, want int) {
		t.Helper()
		req := httptest.NewRequest(http.MethodPost, "/", strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, req)
		if rec.Code != want {
			t.Fatalf("%q returned %d, want %d", body, rec.Code, want)
		}
	}
	for _, body := range []string{
		`{"reader_open":null}`, `{"reader_open":"private-text"}`, `{"private-text":true}`,
		`{"reader_open":true,"book":"private-text"}`, `{"reader_open":true,"reader_open":false}`,
		`{"tts_first_audio_ms":-1}`, `{"tts_first_audio_ms":180001}`, `{"tts_first_audio_ms":null}`,
		`{"tts_first_audio_ms":0.5}`, `{"reader_open":false} {}`,
		`{"reader_ready_ms":-1}`, `{"reader_interaction_ms":180001}`, `{"reader_long_task_ms":null}`,
		`{"private-text":123}`, `{"reader_ready_ms":1,"reader_open":true}`,
	} {
		post(body, http.StatusBadRequest)
	}
	post(strings.Repeat(" ", 129), http.StatusRequestEntityTooLarge)
	post(`{"reader_open":false}`, http.StatusNoContent)
	post(`{"reader_open":true}`, http.StatusNoContent)
	post(`{"tts_first_audio_ms":350}`, http.StatusNoContent)
	post(`{"reader_ready_ms":180000}`, http.StatusNoContent)
	post(`{"reader_interaction_ms":40}`, http.StatusNoContent)
	post(`{"reader_long_task_ms":80}`, http.StatusNoContent)
	after := metricCounts(t)
	for _, name := range []string{
		`z_reader_reader_opens_total{result="success"}`, `z_reader_reader_opens_total{result="failure"}`,
		`z_reader_operation_duration_seconds_count{operation="tts_first_audio"}`,
		`z_reader_operation_duration_seconds_bucket{operation="reader_ready",le="180"}`,
		`z_reader_operation_duration_seconds_bucket{operation="reader_interaction",le="0.05"}`,
		`z_reader_operation_duration_seconds_bucket{operation="reader_long_task",le="0.1"}`,
		`z_reader_operation_duration_seconds_bucket{operation="tts_first_audio",le="0.5"}`,
	} {
		if delta := after[name] - before[name]; delta != 1 {
			t.Fatalf("%s increased by %d, want 1", name, delta)
		}
	}
}

func TestTaskBacklogIncludesOverflowAndCommittedResults(t *testing.T) {
	h := &BooksHandler{db: openHandlerTestDB(t)}
	h.processor = newBookProcessor(h)
	defer h.processor.cancelRun()
	for i := range bookProcessingQueueSize + 2 {
		job := bookProcessingJob{bookID: fmt.Sprint(i)}
		h.processor.enqueue(job)
		h.processor.enqueue(job)
	}
	job, err := h.db.CreateReparseJob([]string{"one", "two"}, storage.ReparseMissing)
	if err != nil {
		t.Fatal(err)
	}
	check := func(want int) {
		t.Helper()
		p, r, err := h.TaskBacklog()
		if err != nil || p != bookProcessingQueueSize+2 || r != want {
			t.Fatalf("preview=%d reparse=%d want reparse=%d error=%v", p, r, want, err)
		}
	}
	check(2)
	if _, err := h.db.SetReparseStatus(job.ID, storage.ReparseRunning, ""); err != nil {
		t.Fatal(err)
	}
	if _, err := h.db.FinishReparseItem(job.ID, 0, nil); err != nil {
		t.Fatal(err)
	}
	check(1)
	if _, err := h.db.SetReparseStatus(job.ID, storage.ReparseCancelled, ""); err != nil {
		t.Fatal(err)
	}
	check(0)
}

func TestRenderMetricsSkipConditionalReads(t *testing.T) {
	r, _, db, dir, _ := newRenderTestRouter(t)
	data := buildRenderHandlerTestEPUB(t)
	if err := os.WriteFile(filepath.Join(dir, "book.epub"), data, 0600); err != nil {
		t.Fatal(err)
	}
	before := metricCounts(t)
	for id, hash := range map[string]string{"a": hashBytes(data), "b": ""} {
		if err := db.CreateBook(&models.Book{
			ID: id, UserID: storage.PersonalLibrary, Filename: "book.epub", Format: "epub",
			ContentHash: hash, Size: int64(len(data)),
		}); err != nil {
			t.Fatal(err)
		}
		path := "/api/books/" + id
		var etag string
		for _, want := range []int{200, 304} {
			req := httptest.NewRequest(http.MethodGet, path+"/sections/0", nil)
			req.Header.Set("If-None-Match", etag)
			rec := httptest.NewRecorder()
			r.ServeHTTP(rec, req)
			if rec.Code != want {
				t.Fatalf("section returned %d, want %d", rec.Code, want)
			}
			etag = rec.Header().Get("ETag")
		}
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path+"/content-search?q=private-text", nil))
		if rec.Code != 200 {
			t.Fatal(rec.Code)
		}
	}
	after := metricCounts(t)
	for _, op := range []string{"chapter_render", "book_content_search"} {
		name := `z_reader_operation_duration_seconds_count{operation="` + op + `"}`
		if delta := after[name] - before[name]; delta != 2 {
			t.Fatalf("%s samples = %d, want 2", op, delta)
		}
	}
}
