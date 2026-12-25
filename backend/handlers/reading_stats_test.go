package handlers

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"

	"z-reader/backend/storage"
)

func TestReadingStatsRoutes(t *testing.T) {
	db, _ := setupProgressTestDB(t)
	router := gin.New()
	RegisterReadingStats(router.Group("/api"), db)
	send := func(method string, body string, status int) []byte {
		t.Helper()
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(method, "/api/reading-stats", strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		router.ServeHTTP(rec, req)
		if rec.Code != status {
			t.Fatalf("%s: expected %d, got %d: %s", method, status, rec.Code, rec.Body)
		}
		return rec.Body.Bytes()
	}
	day := time.Now().UTC().Format(time.DateOnly)
	point := `{"book_id":"book-progress","session_id":"tab","day":"` + day + `","duration_ms":15000}`
	send(http.MethodPost, `{"checkpoints":[]}`, http.StatusBadRequest)
	send(http.MethodPost, `{"checkpoints":[{}]}`, http.StatusBadRequest)
	send(http.MethodPost, `{"checkpoints":[`+strings.Repeat(point+",", 64)+point+`]}`, http.StatusBadRequest)
	send(http.MethodPost, strings.Repeat(" ", 65537), http.StatusRequestEntityTooLarge)
	for range 2 {
		send(http.MethodPost, `{"checkpoints":[`+point+`]}`, http.StatusNoContent)
	}
	var got storage.ReadingStats
	if err := json.Unmarshal(send(http.MethodGet, "", http.StatusOK), &got); err != nil {
		t.Fatal(err)
	}
	if got.TotalMS != 15000 || len(got.Books) != 1 || got.Books[0].Title != "Test Book" ||
		got.Days[day] != 15000 {
		t.Fatalf("unexpected stats: %+v", got)
	}
}
