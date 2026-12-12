package handlers

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"

	"z-reader/backend/config"
	"z-reader/backend/models"
	"z-reader/backend/storage"
)

func TestReportRequiresOneUnambiguousJSONObject(t *testing.T) {
	router := gin.New()
	router.POST("/report", NewClientErrorHandler().Report)
	for _, sample := range []struct {
		body string
		want int
	}{
		{`{"message":"ok","extra":{"a":1}}` + "\r\n", 202},
		{`{"message":"ok"} {}`, 400},
		{`{"message":"ok"} junk`, 400},
		{`{"message":"ok"`, 400},
		{`null`, 400},
		{`[]`, 400},
		{`{"message":"ok","MESSAGE":"other"}`, 400},
		{`{"message":"ok","mess\u0061ge":"other"}`, 400},
		{`{"message":"ok","extra":`, 400},
		{`{"message":"ok",3}`, 400},
		{`{"message":" "}`, 400},
		{`{"message":"` + "\xff" + `"}`, 400},
		{`{"message":"ok"}` + strings.Repeat(" ", maxClientErrorBodyBytes), 413},
	} {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/report", strings.NewReader(sample.body))
		req.ContentLength = -1
		router.ServeHTTP(rec, req)
		if rec.Code != sample.want {
			t.Errorf("report %.55q: got %d, want %d", sample.body, rec.Code, sample.want)
		}
	}
}

func TestProgressAcceptsOnlyBodyFields(t *testing.T) {
	db, owner := setupProgressTestDB(t)
	router := gin.New()
	router.POST("/progress/:id", NewProgressHandler(db).Save)
	for _, sample := range []struct {
		kind string
		body string
	}{
		{gin.MIMEJSON, `{"cfi":"a","CFI":"b"}`},
		{gin.MIMEJSON, `{"cfi":"a"}null`},
		{gin.MIMEPOSTForm, "percentage=2"},
		{gin.MIMEPOSTForm, "cfi=a&cfi=b"},
		{gin.MIMEPOSTForm, "cfi=%ff"},
		{gin.MIMEPOSTForm, "cfi=good&%ff=bad"},
		{gin.MIMEPOSTForm, "cfi=%zz"},
		{"text/plain", "cfi=plain"},
		{"application/json;broken", `{"cfi":"a"}`},
	} {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest("POST", "/progress/book-progress?cfi=query",
			strings.NewReader(sample.body))
		req.Header.Set("Content-Type", sample.kind)
		router.ServeHTTP(rec, req)
		if rec.Code != 400 {
			t.Errorf("progress %q: got %d", sample.body, rec.Code)
		}
	}
	if saved, err := db.GetProgress("book-progress", owner); err != nil || saved != nil {
		t.Fatalf("rejected request changed storage: %v %v", saved, err)
	}
	rec := httptest.NewRecorder()
	req := httptest.NewRequest("POST", "/progress/book-progress?percentage=99",
		strings.NewReader("cfi=body"))
	req.Header.Set("Content-Type", gin.MIMEPOSTForm+";charset=UTF-8")
	router.ServeHTTP(rec, req)
	var progress models.Progress
	if rec.Code != 200 || json.Unmarshal(rec.Body.Bytes(), &progress) != nil ||
		progress.CFI != "body" || progress.Percentage != 0 {
		t.Fatalf("unexpected progress: %d %s", rec.Code, rec.Body)
	}
}

func TestShelfQueryBoundaries(t *testing.T) {
	db := openHandlerTestDB(t)
	handler := newBooksHandler(t, &config.Config{UploadDir: t.TempDir()}, db)
	for _, id := range []string{"a", "b"} {
		if err := db.CreateBook(&models.Book{ID: id, UserID: storage.PersonalLibrary}); err != nil {
			t.Fatal(err)
		}
	}
	router := gin.New()
	router.GET("/books", handler.List)
	router.GET("/search", handler.Search)
	router.GET("/content", handler.SearchBookContent)
	router.GET("/status", handler.Status)
	router.GET("/progress", NewProgressHandler(db).List)
	get := func(path string, want int) *httptest.ResponseRecorder {
		t.Helper()
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequest("GET", path, nil))
		if rec.Code != want {
			t.Fatalf("%.65s: got %d, want %d: %s", path, rec.Code, want, rec.Body)
		}
		return rec
	}
	for _, path := range []string{
		"/books?page=bad", "/books?page=-1", "/books?page_size=1.5",
		"/books?page=9999999999999999999999", "/books?page_size=9999999999999999999999",
		"/books?page_size=-1", "/search?q=%ff", "/content?q=%00", "/progress?book_ids=,,",
	} {
		get(path, 400)
	}
	for path, count := range map[string]int{"/books": 2, "/books?page_size=1": 1, "/books?page=1": 2} {
		var books []models.Book
		if err := json.Unmarshal(get(path, 200).Body.Bytes(), &books); err != nil || len(books) != count {
			t.Errorf("%s: got %d books, err %v", path, len(books), err)
		}
	}
	get("/status?book_ids="+strings.Repeat("a,", 600)+"b", 200)
	ids := make([]string, maxBatchBookIDs+1)
	for index := range ids {
		ids[index] = fmt.Sprint(index)
	}
	get("/status?book_ids="+strings.Join(ids, ","), 400)
	got := uniqueTrimmed(strings.SplitSeq(" a , ,a,b,c", ","), 2)
	if !slices.Equal(got, []string{"a", "b"}) {
		t.Fatalf("unexpected unique values: %q", got)
	}
}

func TestWrappedStorageError(t *testing.T) {
	rec := httptest.NewRecorder()
	ctx, _ := gin.CreateTestContext(rec)
	err := fmt.Errorf("load: %w", storage.ErrNotFound)
	if !respondStorageError(ctx, err, "missing", "internal") || rec.Code != http.StatusNotFound {
		t.Fatalf("unexpected status: %d %s", rec.Code, rec.Body)
	}
}
