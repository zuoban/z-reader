package handlers

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"go.etcd.io/bbolt"

	"z-reader/backend/config"
	"z-reader/backend/models"
	"z-reader/backend/storage"
)

func TestBookCategoryCursorAndSearchFilters(t *testing.T) {
	gin.SetMode(gin.TestMode)
	db := openHandlerTestDB(t)
	handler := newBooksHandler(t, &config.Config{UploadDir: t.TempDir()}, db)
	category := "Fiction"
	for _, book := range []models.Book{
		{ID: "a", UserID: storage.PersonalLibrary, Title: "Shared Alpha", Category: &category},
		{ID: "b", UserID: storage.PersonalLibrary, Title: "Shared Beta"},
		{ID: "c", UserID: "v", Title: "Shared Another", Category: &category},
		{ID: "d", UserID: storage.PersonalLibrary, Title: "Shared Delta", Category: &category},
	} {
		if err := db.CreateBook(&book); err != nil {
			t.Fatal(err)
		}
	}
	cases := []struct {
		url    string
		search bool
		want   string
		more   bool
	}{
		{"/books?limit=1&sort=title&category=Fiction", false, "a", true},
		{"/books?limit=1&sort=title&category=Fiction&cursor=", false, "d", false},
		{"/books?limit=10&sort=title&uncategorized=true", false, "b", false},
		{"/books/search?q=Shared&limit=10&sort=title&uncategorized=true", true, "b", false},
		{"/books/search?q=Shared&limit=1&sort=title&category=Fiction&cursor=", true, "d", false},
	}
	var cursor string
	for _, tc := range cases {
		t.Run(tc.url, func(t *testing.T) {
			rec := httptest.NewRecorder()
			ctx, _ := gin.CreateTestContext(rec)

			path := tc.url
			if strings.HasSuffix(path, "&cursor=") {
				path += cursor
			}
			ctx.Request = httptest.NewRequest("GET", path, nil)
			if tc.search {
				handler.Search(ctx)
			} else {
				handler.List(ctx)
			}
			var page bookCursorPageResponse
			if err := json.Unmarshal(rec.Body.Bytes(), &page); err != nil {
				t.Fatal(err)
			}
			if rec.Code != 200 || len(page.Books) != 1 || page.Books[0].ID != tc.want || (page.NextCursor != "") != tc.more {
				t.Fatalf("response = %d %s", rec.Code, rec.Body.String())
			}
			if tc.more {
				cursor = page.NextCursor
			}
		})
	}
	for _, path := range []string{"/books?cursor=invalid", "/books/search?q=missing&cursor=invalid"} {
		rec := httptest.NewRecorder()
		ctx, _ := gin.CreateTestContext(rec)
		ctx.Request = httptest.NewRequest("GET", path, nil)
		if strings.HasPrefix(path, "/books/search") {
			handler.Search(ctx)
		} else {
			handler.List(ctx)
		}
		if rec.Code != 400 {
			t.Errorf("invalid cursor: %s returned %d", path, rec.Code)
		}
	}
}

func TestBookStatusBatchesOnlyOwnedIDs(t *testing.T) {
	db := openHandlerTestDB(t)
	handler := newBooksHandler(t, &config.Config{UploadDir: t.TempDir()}, db)
	for _, book := range []models.Book{
		{ID: "a", UserID: storage.PersonalLibrary, ProcessingState: models.BookProcessingPending},
		{ID: "b", UserID: "v", ProcessingState: models.BookProcessingReady},
	} {
		if err := db.CreateBook(&book); err != nil {
			t.Fatal(err)
		}
	}
	rec := httptest.NewRecorder()
	ctx, _ := gin.CreateTestContext(rec)

	ctx.Request = httptest.NewRequest("GET", "/books/status?book_ids=a,b,a,missing", nil)
	handler.Status(ctx)
	var page bookCursorPageResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &page); err != nil {
		t.Fatal(err)
	}
	if rec.Code != 200 || len(page.Books) != 1 || page.Books[0].ID != "a" {
		t.Fatalf("status response = %d %s", rec.Code, rec.Body.String())
	}
}

func TestDuplicateMissDoesNotReadKnownHashLibraryRecords(t *testing.T) {
	db := openHandlerTestDB(t)
	handler := newBooksHandler(t, &config.Config{UploadDir: t.TempDir()}, db)
	if err := db.CreateBook(&models.Book{ID: "known", UserID: storage.PersonalLibrary, ContentHash: "known"}); err != nil {
		t.Fatal(err)
	}
	if err := db.Update(func(tx *bbolt.Tx) error {
		return tx.Bucket(storage.BooksBucket).Put([]byte("known"), []byte("invalid"))
	}); err != nil {
		t.Fatal(err)
	}
	book, err := handler.findDuplicateBook(context.Background(), "new-hash")
	if err != nil || book != nil {
		t.Fatalf("duplicate miss = %+v, %v", book, err)
	}
}

func TestLegacyHashBackfillStartsFromDurableBacklogAndRetriesMissingFiles(t *testing.T) {
	db := openHandlerTestDB(t)
	uploadDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(uploadDir, "legacy.epub"), []byte("legacy content"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, book := range []models.Book{
		{ID: "a", UserID: storage.PersonalLibrary, Filename: "legacy.epub"},
		{ID: "b", UserID: storage.PersonalLibrary, Filename: "restored.epub"},
	} {
		if err := db.CreateBook(&book); err != nil {
			t.Fatal(err)
		}
	}
	// The constructor resumes the durable backlog without an upload request.
	handler := newBooksHandler(t, &config.Config{UploadDir: uploadDir}, db)
	deadline := time.Now().Add(3 * time.Second)
	for {
		book, err := db.GetBookForUser("a", storage.PersonalLibrary)
		if err != nil || book == nil {
			t.Fatalf("legacy book = %+v, %v", book, err)
		}
		if book.ContentHash != "" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("startup backfill did not resume")
		}
		time.Sleep(10 * time.Millisecond)
	}
	owner := storage.PersonalLibrary
	pending, _, err := db.ListBooksMissingHash(&owner, "", 16)
	if err != nil || len(pending) != 1 || pending[0].ID != "b" {
		t.Fatalf("retry backlog = %+v, %v", pending, err)
	}
	if err := os.WriteFile(filepath.Join(uploadDir, "restored.epub"), []byte("restored content"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := handler.legacyHashes.catchUp(context.Background(), storage.PersonalLibrary); err != nil {
		t.Fatal(err)
	}
	pending, _, err = db.ListBooksMissingHash(&owner, "", 16)
	if err != nil || len(pending) != 0 {
		t.Fatalf("restored backlog = %+v, %v", pending, err)
	}
}

func TestRenameCategoryUsesWholeOwnedCategoryBeyondFirstPage(t *testing.T) {
	db := openHandlerTestDB(t)
	source, other := "Source", "Other"
	for i := 0; i < 61; i++ {
		book := &models.Book{ID: fmt.Sprintf("owned-%03d", i), UserID: storage.PersonalLibrary, Title: fmt.Sprintf("Book %03d", i), Category: &source, ContentHash: fmt.Sprintf("hash-%d", i)}
		if err := db.CreateBook(book); err != nil {
			t.Fatal(err)
		}
	}
	for _, book := range []models.Book{
		{ID: "foreign", UserID: "v", Title: "Foreign", Category: &source, ContentHash: "foreign"},
		{ID: "unrelated", UserID: storage.PersonalLibrary, Title: "Unrelated", Category: &other, ContentHash: "other"},
	} {
		if err := db.CreateBook(&book); err != nil {
			t.Fatal(err)
		}
	}
	// A different category must not be decoded while renaming this one.
	if err := db.Update(func(tx *bbolt.Tx) error {
		return tx.Bucket(storage.BooksBucket).Put([]byte("unrelated"), []byte("invalid"))
	}); err != nil {
		t.Fatal(err)
	}
	handler := newBooksHandler(t, &config.Config{UploadDir: t.TempDir()}, db)
	call := func(body string) []string {
		t.Helper()
		rec := httptest.NewRecorder()
		ctx, _ := gin.CreateTestContext(rec)

		ctx.Request = httptest.NewRequest("PATCH", "/api/books/categories", strings.NewReader(body))
		ctx.Request.Header.Set("Content-Type", "application/json")
		handler.RenameCategory(ctx)
		var result struct {
			UpdatedIDs []string `json:"updated_ids"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &result); err != nil {
			t.Fatal(err)
		}
		if rec.Code != 200 || len(result.UpdatedIDs) != 61 {
			t.Fatalf("category response = %d %s", rec.Code, rec.Body.String())
		}
		for _, id := range result.UpdatedIDs {
			if !strings.HasPrefix(id, "owned-") {
				t.Fatalf("updated unowned or unrelated ID %q", id)
			}
		}
		return result.UpdatedIDs
	}
	call(`{"from":" Source ","to":" Destination "}`)
	summary, err := db.GetBookLibrarySummary(storage.PersonalLibrary)
	if err != nil || summary.Categories["Destination"] != 61 || summary.Categories["Source"] != 0 || summary.Categories[other] != 1 {
		t.Fatalf("renamed summary = %+v, %v", summary, err)
	}
	call(`{"from":"Destination","to":null}`)
	summary, err = db.GetBookLibrarySummary(storage.PersonalLibrary)
	if err != nil || summary.Uncategorized != 61 || summary.Categories["Destination"] != 0 {
		t.Fatalf("removed summary = %+v, %v", summary, err)
	}
	foreign, err := db.GetBookForUser("foreign", "v")
	if err != nil || foreign == nil || foreign.Category == nil || *foreign.Category != source {
		t.Fatalf("foreign category changed: %+v, %v", foreign, err)
	}
}

func TestRenameCategoryValidatesSourceAndDestination(t *testing.T) {
	db := openHandlerTestDB(t)
	handler := newBooksHandler(t, &config.Config{UploadDir: t.TempDir()}, db)
	for _, body := range []string{
		`{"from":" ","to":null}`,
		`{"from":"Source"}`,
		fmt.Sprintf(`{"from":"%s","to":null}`, strings.Repeat("x", 51)),
		fmt.Sprintf(`{"from":"Source","to":"%s"}`, strings.Repeat("x", 51)),
	} {
		rec := httptest.NewRecorder()
		ctx, _ := gin.CreateTestContext(rec)

		ctx.Request = httptest.NewRequest("PATCH", "/api/books/categories", strings.NewReader(body))
		ctx.Request.Header.Set("Content-Type", "application/json")
		handler.RenameCategory(ctx)
		if rec.Code != 400 {
			t.Fatalf("invalid request %s: %d %s", body, rec.Code, rec.Body.String())
		}
	}
}
