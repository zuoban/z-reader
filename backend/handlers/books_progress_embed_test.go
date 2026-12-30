package handlers

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"go.etcd.io/bbolt"

	"z-reader/backend/config"
	"z-reader/backend/models"
	"z-reader/backend/storage"
)

func requestBooksPageRaw(
	t *testing.T,
	handler *BooksHandler,
	path string,
	search bool,
) (int, map[string]json.RawMessage, bookCursorPageResponse) {
	t.Helper()
	rec := httptest.NewRecorder()
	ctx, _ := gin.CreateTestContext(rec)
	ctx.Request = httptest.NewRequest(http.MethodGet, path, nil)
	if search {
		handler.Search(ctx)
	} else {
		handler.List(ctx)
	}
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(rec.Body.Bytes(), &raw); err != nil {
		t.Fatalf("failed to decode raw response (%s): %v body=%s", path, err, rec.Body.String())
	}
	var page bookCursorPageResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &page); err != nil {
		t.Fatalf("failed to decode page (%s): %v body=%s", path, err, rec.Body.String())
	}
	return rec.Code, raw, page
}

func TestBooksPageEmbedsEmptyProgressMapWhenNoProgress(t *testing.T) {
	gin.SetMode(gin.TestMode)
	db := openHandlerTestDB(t)
	handler := newBooksHandler(t, &config.Config{UploadDir: t.TempDir()}, db)

	t.Run("empty library returns authoritative empty progress object", func(t *testing.T) {
		for _, tc := range []struct {
			name   string
			path   string
			search bool
		}{
			{"list", "/api/books?limit=50", false},
			{"search", "/api/books/search?q=Shared&limit=50", true},
		} {
			t.Run(tc.name, func(t *testing.T) {
				code, raw, page := requestBooksPageRaw(t, handler, tc.path, tc.search)
				if code != http.StatusOK {
					t.Fatalf("status = %d, want 200", code)
				}
				progressJSON, ok := raw["progress"]
				if !ok {
					t.Fatalf("expected progress key to be present, got keys=%v", raw)
				}
				if string(progressJSON) != "{}" {
					t.Fatalf("progress JSON = %s, want {}", string(progressJSON))
				}
				if page.Progress == nil || len(*page.Progress) != 0 {
					t.Fatalf("decoded progress = %+v, want non-nil empty map", page.Progress)
				}
			})
		}
	})

	for _, book := range []models.Book{
		{ID: "unread-a", UserID: storage.PersonalLibrary, Title: "Shared Alpha"},
		{ID: "unread-b", UserID: storage.PersonalLibrary, Title: "Shared Beta"},
	} {
		if err := db.CreateBook(&book); err != nil {
			t.Fatal(err)
		}
	}

	t.Run("page with zero saved progress returns authoritative empty progress object", func(t *testing.T) {
		for _, tc := range []struct {
			name   string
			path   string
			search bool
		}{
			{"list", "/api/books?limit=50", false},
			{"unread filter", "/api/books?limit=50&reading_status=unread", false},
			{"search", "/api/books/search?q=Shared&limit=50", true},
		} {
			t.Run(tc.name, func(t *testing.T) {
				code, raw, page := requestBooksPageRaw(t, handler, tc.path, tc.search)
				if code != http.StatusOK || len(page.Books) != 2 {
					t.Fatalf("status=%d books=%d", code, len(page.Books))
				}
				progressJSON, ok := raw["progress"]
				if !ok {
					t.Fatalf("expected progress key to be present, got keys=%v", raw)
				}
				if string(progressJSON) != "{}" {
					t.Fatalf("progress JSON = %s, want {}", string(progressJSON))
				}
				if page.Progress == nil || len(*page.Progress) != 0 {
					t.Fatalf("decoded progress = %+v, want non-nil empty map", page.Progress)
				}
			})
		}
	})
}

func TestBooksPageEmbedsMatchingProgress(t *testing.T) {
	gin.SetMode(gin.TestMode)
	db := openHandlerTestDB(t)
	handler := newBooksHandler(t, &config.Config{UploadDir: t.TempDir()}, db)

	for _, book := range []models.Book{
		{ID: "book-a", UserID: storage.PersonalLibrary, Title: "Shared Alpha"},
		{ID: "book-b", UserID: storage.PersonalLibrary, Title: "Shared Beta"},
		{ID: "foreign", UserID: "other-user", Title: "Shared Foreign"},
	} {
		if err := db.CreateBook(&book); err != nil {
			t.Fatal(err)
		}
	}
	if err := db.SaveProgressIfCurrent(&models.Progress{
		BookID:     "book-a",
		CFI:        "zr:v1:sec=2&blk=0&off=0",
		Percentage: 68,
		UpdatedAt:  time.Unix(100, 0).UTC(),
	}, storage.PersonalLibrary, nil); err != nil {
		t.Fatal(err)
	}
	if err := db.SaveProgressIfCurrent(&models.Progress{
		BookID:     "foreign",
		CFI:        "zr:v1:sec=1&blk=0&off=0",
		Percentage: 25,
		UpdatedAt:  time.Unix(200, 0).UTC(),
	}, "other-user", nil); err != nil {
		t.Fatal(err)
	}

	for _, tc := range []struct {
		name   string
		path   string
		search bool
	}{
		{"list", "/api/books?limit=50", false},
		{"search", "/api/books/search?q=Shared&limit=50", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			code, raw, page := requestBooksPageRaw(t, handler, tc.path, tc.search)
			if code != http.StatusOK || len(page.Books) != 2 {
				t.Fatalf("status=%d books=%d", code, len(page.Books))
			}
			if _, ok := raw["progress"]; !ok {
				t.Fatalf("expected progress key to be present")
			}
			if page.Progress == nil || len(*page.Progress) != 1 {
				t.Fatalf("decoded progress = %+v, want 1 entry", page.Progress)
			}
			got := (*page.Progress)["book-a"]
			if got == nil || got.BookID != "book-a" ||
				got.CFI != "zr:v1:sec=2&blk=0&off=0" || got.Percentage != 68 {
				t.Fatalf("embedded progress for book-a = %+v", got)
			}
			if _, exists := (*page.Progress)["book-b"]; exists {
				t.Fatalf("unexpected progress entry for unread book-b")
			}
			if _, exists := (*page.Progress)["foreign"]; exists {
				t.Fatalf("unexpected foreign user progress leaked")
			}
		})
	}
}

func TestBooksPageOmitsProgressWhenProgressReadFails(t *testing.T) {
	gin.SetMode(gin.TestMode)
	db := openHandlerTestDB(t)
	handler := newBooksHandler(t, &config.Config{UploadDir: t.TempDir()}, db)

	for _, book := range []models.Book{
		{ID: "book-a", UserID: storage.PersonalLibrary, Title: "Shared Alpha"},
		{ID: "book-b", UserID: storage.PersonalLibrary, Title: "Shared Beta"},
	} {
		if err := db.CreateBook(&book); err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Update(func(tx *bbolt.Tx) error {
		key := []byte(storage.PersonalLibrary + ":book-a")
		return tx.Bucket(storage.ProgressBucket).Put(key, []byte("invalid"))
	}); err != nil {
		t.Fatal(err)
	}

	for _, tc := range []struct {
		name   string
		path   string
		search bool
	}{
		{"list", "/api/books?limit=50", false},
		{"search", "/api/books/search?q=Shared&limit=50", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			code, raw, page := requestBooksPageRaw(t, handler, tc.path, tc.search)
			if code != http.StatusOK || len(page.Books) != 2 {
				t.Fatalf("status=%d books=%d, want 200 with 2 books", code, len(page.Books))
			}
			if progressJSON, ok := raw["progress"]; ok {
				t.Fatalf("expected progress key to be omitted on read error, got %s", string(progressJSON))
			}
			if page.Progress != nil {
				t.Fatalf("decoded progress = %+v, want nil", page.Progress)
			}
		})
	}
}
