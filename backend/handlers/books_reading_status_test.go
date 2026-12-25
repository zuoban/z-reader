package handlers

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"

	"z-reader/backend/config"
	"z-reader/backend/models"
	"z-reader/backend/storage"
)

func readingShelf(t *testing.T) (*storage.DB, *gin.Engine) {
	t.Helper()
	db := openHandlerTestDB(t)
	h := newBooksHandler(t, &config.Config{UploadDir: t.TempDir()}, db)
	router := gin.New()
	router.GET("/books", h.List)
	router.GET("/books/search", h.Search)
	router.PATCH("/books/:id", h.Update)
	return db, router
}

func TestReadingShelfPaginationAndSearch(t *testing.T) {
	db, router := readingShelf(t)
	const owner = storage.PersonalLibrary
	category := "Fiction"
	for i, item := range []struct {
		id       string
		percent  float64
		favorite bool
		status   string
	}{
		{"partial", 0.1, true, ""},
		{"manual", 42, true, "finished"},
		{"end", 100, true, ""},
		{"other-category", 37, true, ""},
		{"almost", 99.9, true, ""},
		{"zero", 0, true, ""},
		{"no-progress", -1, false, ""},
		{"not-favorite", 22, false, ""},
		{"other-owner", 45, true, ""},
	} {
		book := models.Book{
			ID: item.id, UserID: owner, Category: &category, Title: "Needle " + item.id,
			CreatedAt: time.Unix(int64(i+1), 0), Favorite: item.favorite, ReadingStatus: item.status,
		}
		if item.id == "other-category" {
			book.Category = nil
		}
		if item.id == "other-owner" {
			book.UserID = "other"
		}
		if err := db.CreateBook(&book); err != nil {
			t.Fatal(err)
		}
		if item.percent >= 0 {
			p := &models.Progress{BookID: book.ID, CFI: "saved", Percentage: item.percent,
				UpdatedAt: time.Unix(int64(100-i), 0)}
			if err := db.CreateProgress(p, book.UserID); err != nil {
				t.Fatal(err)
			}
		}
	}
	get := func(path string, want int) bookCursorPageResponse {
		t.Helper()
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
		if rec.Code != want {
			t.Fatalf("%s: %d %s", path, rec.Code, rec.Body.String())
		}
		var page bookCursorPageResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &page); err != nil {
			t.Fatal(err)
		}
		return page
	}
	for _, endpoint := range []string{"/books?", "/books/search?q=n&", "/books/search?q=needle&"} {
		for _, tc := range []struct{ sort, first, last string }{
			{"recent_read", "partial", "almost"},
			{"recent_added", "almost", "partial"},
		} {
			base := endpoint + "limit=1&category=Fiction&sort=" + tc.sort
			path := base + "&reading_status=reading&favorite=true"
			first := get(path, 200)
			if len(first.Books) != 1 || first.Books[0].ID != tc.first || first.NextCursor == "" {
				t.Fatalf("%s: first page = %+v", path, first)
			}
			cursor := "&cursor=" + url.QueryEscape(first.NextCursor)
			second := get(path+cursor, 200)
			if len(second.Books) != 1 || second.Books[0].ID != tc.last || second.NextCursor != "" {
				t.Fatalf("%s: last page = %+v", path, second)
			}
			get(base+"&reading_status=finished&favorite=true"+cursor, 400)
			get(base+"&reading_status=reading"+cursor, 400)
		}
	}
	for filter, want := range map[string]string{
		"reading_status=unread":                     "no-progress,zero",
		"reading_status=finished":                   "end,manual",
		"reading_status=reading&uncategorized=true": "other-category",
		"favorite=true":                             "almost,end,manual,other-category,partial,zero",
	} {
		var ids []string
		for _, book := range get("/books?sort=title&"+filter, 200).Books {
			ids = append(ids, book.ID)
		}
		if strings.Join(ids, ",") != want {
			t.Errorf("%s returned %v, want %s", filter, ids, want)
		}
	}
	get("/books?reading_status=invalid", 400)
	get("/books/search?q=needle&favorite=invalid", 400)

	// Removing a favorite must not invalidate its existing cursor or skip the
	// next matching result. A progress write also changes the automatic status.
	path := "/books?limit=1&category=Fiction&sort=recent_read&reading_status=reading&favorite=true"
	cursor := get(path, 200).NextCursor
	if _, err := db.UpdateBook("partial", owner, func(book *models.Book) bool {
		book.Favorite = false
		return true
	}); err != nil {
		t.Fatal(err)
	}
	next := get(path+"&cursor="+url.QueryEscape(cursor), 200)
	if len(next.Books) != 1 || next.Books[0].ID != "almost" || next.NextCursor != "" {
		t.Fatalf("page after removing anchor = %+v", next)
	}
	if err := db.SaveProgressIfCurrent(&models.Progress{
		BookID: "almost", CFI: "end", Percentage: 100,
	}, owner, nil); err != nil {
		t.Fatal(err)
	}
	if page := get(path, 200); len(page.Books) != 0 || page.NextCursor != "" {
		t.Fatalf("finished book remained in reading results: %+v", page)
	}
	finished := get(strings.Replace(path, "=reading", "=finished", 1), 200)
	if len(finished.Books) != 1 || finished.Books[0].ID != "almost" {
		t.Fatalf("finished results missing newly completed favorite: %+v", finished)
	}
}

func TestReadingShelfPatchPreservesProgressAndUpdatesResume(t *testing.T) {
	db, router := readingShelf(t)
	const owner = storage.PersonalLibrary
	for i, id := range []string{"older", "current"} {
		book := &models.Book{ID: id, UserID: owner, Title: id}
		if err := db.CreateBook(book); err != nil {
			t.Fatal(err)
		}
		p := &models.Progress{BookID: id, CFI: "saved", Percentage: 42, UpdatedAt: time.Unix(int64(i+1), 0)}
		if err := db.CreateProgress(p, owner); err != nil {
			t.Fatal(err)
		}
	}
	patch := func(body string, code int, status string, favorite bool, resumeID string) {
		t.Helper()
		req := httptest.NewRequest(http.MethodPatch, "/books/current", strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != code {
			t.Fatalf("%s: %d %s", body, rec.Code, rec.Body.String())
		}
		book, err := db.GetBookForUser("current", owner)
		if err != nil || book == nil || book.ReadingStatus != status || book.Favorite != favorite ||
			book.LastReadAt == nil || !book.LastReadAt.Equal(time.Unix(2, 0)) {
			t.Fatalf("%s: saved book = %+v, %v", body, book, err)
		}
		progress, err := db.GetProgress("current", owner)
		if err != nil || progress == nil || progress.Percentage != 42 || progress.CFI != "saved" {
			t.Fatalf("%s: saved position = %+v, %v", body, progress, err)
		}
		summary, resume, err := db.GetBookLibrarySummaryAndResume(owner)
		if err != nil || summary.Total != 2 || summary.Uncategorized != 2 || resume == nil || resume.ID != resumeID {
			t.Fatalf("%s: summary = %+v, resume = %+v, %v", body, summary, resume, err)
		}
	}
	patch(`{"reading_status":"finished","favorite":true}`, 200, "finished", true, "older")
	patch(`{"reading_status":"invalid","favorite":false}`, 400, "finished", true, "older")
	patch(`{"favorite":false}`, 200, "finished", false, "older")
	patch(`{"reading_status":"reading"}`, 200, "reading", false, "current")
	patch(`{"reading_status":"unread"}`, 200, "unread", false, "older")
	patch(`{"reading_status":null}`, 200, "", false, "current")
}
