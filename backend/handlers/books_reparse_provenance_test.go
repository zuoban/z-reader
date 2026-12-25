package handlers

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"

	"z-reader/backend/models"
	"z-reader/backend/storage"
)

func reparseStoredBook(t *testing.T, h *BooksHandler, id, mode string) *models.Book {
	t.Helper()
	rec := performSingleReparse(h, id, mode)
	var response models.Book
	if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &response) != nil || response.ID != id {
		t.Fatalf("reparse %s = %d %s", mode, rec.Code, rec.Body)
	}
	if strings.Contains(rec.Body.String(), "_origin") || strings.Contains(rec.Body.String(), "_edited") {
		t.Fatalf("exposed internal edit history: %s", rec.Body)
	}
	book, err := h.db.GetBookForUser(id, storage.PersonalLibrary)
	if err != nil || book == nil {
		t.Fatalf("load book: %+v, %v", book, err)
	}
	return book
}

func editReparseBook(t *testing.T, id string, req *http.Request, action gin.HandlerFunc) {
	t.Helper()
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	c.Params = gin.Params{{Key: "id", Value: id}}
	c.Request = req
	action(c)
	if rec.Code != http.StatusOK {
		t.Fatalf("edit %s = %d %s", id, rec.Code, rec.Body)
	}
}

func TestReparseMetadataPreservesLegacyValuesAndAmbiguousCoverDeletion(t *testing.T) {
	h, dir := newReparseTestHandler(t)
	data := writebackCoverJPEG(t)
	for _, id := range []string{"existing", "removed"} {
		book := seedReparseBook(t, h.db, dir, id, data)
		_, err := h.db.UpdateBook(id, book.UserID, func(b *models.Book) bool {
			if id == "existing" {
				b.CoverPath = "legacy.jpg"
				b.Author = "Existing author"
			} else {
				b.CoverMissing = true
			}
			return true
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(dir, "legacy.jpg"), data, 0600); err != nil {
		t.Fatal(err)
	}
	for _, mode := range []string{"", "missing", "auto"} {
		book := reparseStoredBook(t, h, "existing", mode)
		if book.Title != "Original" || book.Author != "Existing author" || book.CoverPath != "legacy.jpg" {
			t.Fatalf("%q replaced legacy values: %+v", mode, book)
		}
		removed := reparseStoredBook(t, h, "removed", mode)
		if removed.Author != "Writer" || !removed.AuthorOrigin.Automatic || !removed.CoverMissing || removed.CoverPath != "" {
			t.Fatalf("%q did not fill just missing values: %+v", mode, removed)
		}
	}
	assertWritebackFiles(t, h, "legacy.jpg", "existing.epub", "removed.epub")
}

func TestReparseMetadataOriginsFromPreviewAndManualEdits(t *testing.T) {
	h, dir := newReparseTestHandler(t)
	h.processor.recoveryWG.Wait()
	data := writebackCoverJPEG(t)
	book := seedReparseBook(t, h.db, dir, "preview", data)
	if _, err := h.db.UpdateBook(book.ID, book.UserID, func(b *models.Book) bool {
		b.ProcessingState = models.BookProcessingPending
		return true
	}); err != nil {
		t.Fatal(err)
	}
	job := bookProcessingJob{bookID: book.ID, userID: book.UserID, initialTitle: book.Title}
	cover := prepareWritebackCover(t, h, book.ID, data)
	h.completeBookPreview(job, book.Filename, epubMetadata{Title: "Preview", Author: "First"}, cover)
	got := reparseStoredBook(t, h, book.ID, "")
	if got.Title != "Preview" || got.Author != "First" || got.CoverPath != cover.path {
		t.Fatalf("missing replaced preview: %+v", got)
	}
	got = reparseStoredBook(t, h, book.ID, "auto")
	if got.Title != "Extracted" || got.Author != "Writer" || got.CoverPath == "" || got.CoverPath == cover.path {
		t.Fatalf("auto did not replace preview: %+v", got)
	}
	assertWritebackFiles(t, h, book.Filename, got.CoverPath, got.CoverThumbPath)
	editReparseBook(t, book.ID, httptest.NewRequest(http.MethodPatch, "/books/preview",
		strings.NewReader(`{"title":"My title","author":""}`)), h.Update)
	editReparseBook(t, book.ID, newMultipartUploadRequest(t, "cover.jpg", data), h.UploadCover)
	manual, err := h.db.GetBookForUser(book.ID, book.UserID)
	if err != nil || manual == nil || manual.CoverPath == "" {
		t.Fatalf("manual cover: %+v, %v", manual, err)
	}
	for _, mode := range []string{"", "auto"} {
		got = reparseStoredBook(t, h, book.ID, mode)
		if got.Title != "My title" || got.Author != "" || got.CoverPath != manual.CoverPath {
			t.Fatalf("%q replaced manual values: %+v", mode, got)
		}
	}
	editReparseBook(t, book.ID, httptest.NewRequest(http.MethodDelete, "/books/preview/cover", nil), h.DeleteCover)
	for _, mode := range []string{"", "auto"} {
		got = reparseStoredBook(t, h, book.ID, mode)
		if got.CoverPath != "" || !got.CoverMissing || !got.CoverOrigin.Manual() {
			t.Fatalf("%q resurrected deleted cover: %+v", mode, got)
		}
	}
	assertWritebackFiles(t, h, book.Filename)
	got = reparseStoredBook(t, h, book.ID, "force")
	if got.Title != "Extracted" || got.Author != "Writer" || got.CoverMissing || got.CoverPath == "" ||
		!got.TitleOrigin.Automatic || !got.AuthorOrigin.Automatic || !got.CoverOrigin.Automatic {
		t.Fatalf("force did not restore extracted values: %+v", got)
	}
}

func TestReparseMetadataForceRespectsInFlightEdits(t *testing.T) {
	h, dir := newReparseTestHandler(t)
	data := writebackCoverJPEG(t)
	book := seedReparseBook(t, h.db, dir, "edited", data)
	h.extractBookPreviewFn = func(file *os.File, format string) (*epubMetadata, []byte, string, error) {
		// These values are identical to the ones seen by the parser, including the
		// empty author and cover. Comparing strings alone would lose all three edits.
		editReparseBook(t, book.ID, httptest.NewRequest(http.MethodPatch, "/books/edited",
			strings.NewReader(`{"title":"Original","author":""}`)), h.Update)
		editReparseBook(t, book.ID, httptest.NewRequest(http.MethodDelete, "/books/edited/cover", nil), h.DeleteCover)
		return extractBookPreview(file, format)
	}
	got := reparseStoredBook(t, h, book.ID, "force")
	if got.Title != "Original" || got.Author != "" || got.CoverPath != "" || !got.CoverMissing {
		t.Fatalf("concurrent edits lost: %+v", got)
	}
	assertWritebackFiles(t, h, book.Filename)
}

func TestReparseMetadataAutomaticCoverMissVersusDeletion(t *testing.T) {
	h, dir := newReparseTestHandler(t)
	book := seedReparseBook(t, h.db, dir, "coverless", nil)
	first := reparseStoredBook(t, h, book.ID, "")
	if !first.CoverMissing || !first.CoverOrigin.Automatic {
		t.Fatalf("negative cache: %+v", first)
	}
	content := buildReparseTestEPUB(t, "Title", "Author", writebackCoverJPEG(t))
	if err := os.WriteFile(filepath.Join(dir, book.Filename), content, 0600); err != nil {
		t.Fatal(err)
	}
	got := reparseStoredBook(t, h, book.ID, "")
	if got.CoverMissing || got.CoverPath == "" {
		t.Fatalf("a cached miss must be retried: %+v", got)
	}
}
