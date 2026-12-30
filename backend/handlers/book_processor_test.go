package handlers

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"image/jpeg"
	"image/png"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"

	"z-reader/backend/config"
	"z-reader/backend/models"
	"z-reader/backend/storage"
)

func TestBooksUploadReturnsBeforeEPUBPreviewCompletes(t *testing.T) {
	gin.SetMode(gin.TestMode)

	db := openHandlerTestDB(t)
	uploadDir := t.TempDir()
	handler := newBooksHandler(t, &config.Config{UploadDir: uploadDir}, db)
	content := zipBytes(t, map[string][]byte{
		"mimetype":               []byte("application/epub+zip"),
		"META-INF/container.xml": []byte("<container/>"),
		"OEBPS/content.opf": []byte(`<?xml version="1.0"?>
			<package><metadata><title>Background title</title><creator>Background author</creator></metadata></package>`),
	})

	recorder := httptest.NewRecorder()
	ctx, _ := gin.CreateTestContext(recorder)

	ctx.Request = newMultipartUploadRequest(t, "queued.epub", content)
	handler.Upload(ctx)

	if recorder.Code != http.StatusOK {
		t.Fatalf("expected upload status 200, got %d body=%s", recorder.Code, recorder.Body.String())
	}

	var uploaded models.Book
	if err := json.Unmarshal(recorder.Body.Bytes(), &uploaded); err != nil {
		t.Fatalf("failed to decode upload response: %v", err)
	}
	if uploaded.ProcessingState != models.BookProcessingPending {
		t.Fatalf("expected pending upload response, got %+v", uploaded)
	}

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		book, err := db.GetBookForUser(uploaded.ID, uploaded.UserID)
		if err != nil {
			t.Fatalf("failed to load queued book: %v", err)
		}
		if book != nil && book.ProcessingState == models.BookProcessingReady {
			if book.Title != "Background title" || book.Author != "Background author" {
				t.Fatalf("background preview did not update metadata: %+v", book)
			}
			if _, err := os.Stat(filepath.Join(uploadDir, book.Filename)); err != nil {
				t.Fatalf("expected uploaded file to remain available: %v", err)
			}
			return
		}
		time.Sleep(10 * time.Millisecond)
	}

	t.Fatal("timed out waiting for EPUB preview processing")
}

func TestSaveUploadedBookFileHashesWrittenBytes(t *testing.T) {
	content := []byte("book bytes written only once")
	dir := t.TempDir()
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	const name = "book.pdf"

	src, err := newMultipartFileHeader(t, "book.pdf", content).Open()
	if err != nil {
		t.Fatal(err)
	}
	defer src.Close()

	dst, err := root.OpenFile(name, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		t.Fatal(err)
	}
	contentHash, writtenSize, err := saveUploadedBookStream(
		src,
		nil,
		"",
		dst,
		maxEPUBExpandedBytes,
	)
	if err != nil {
		t.Fatalf("saveUploadedBookStream returned error: %v", err)
	}
	if writtenSize != int64(len(content)) {
		t.Fatalf("writtenSize = %d, want %d", writtenSize, len(content))
	}

	file, err := root.Open(name)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	storedHash, err := hashBook(file)
	if err != nil {
		t.Fatalf("failed to hash saved book: %v", err)
	}
	if contentHash != storedHash {
		t.Fatalf("expected write-time hash %q to match stored bytes %q", contentHash, storedHash)
	}
}

func TestBookProcessorRecoversPersistedPendingBooksOnStartup(t *testing.T) {
	db := openHandlerTestDB(t)
	uploadDir := t.TempDir()

	content := zipBytes(t, map[string][]byte{
		"mimetype":               []byte("application/epub+zip"),
		"META-INF/container.xml": []byte("<container/>"),
		"OEBPS/content.opf": []byte(`<?xml version="1.0"?>
			<package><metadata><title>Recovered Title</title><creator>Recovered Author</creator></metadata></package>`),
	})
	if err := os.WriteFile(filepath.Join(uploadDir, "pending-1.epub"), content, 0644); err != nil {
		t.Fatal(err)
	}

	pendingBook := &models.Book{
		ID:              "pending-1",
		UserID:          storage.PersonalLibrary,
		Title:           "pending-1",
		Filename:        "pending-1.epub",
		Format:          "epub",
		ProcessingState: models.BookProcessingPending,
		ContentHash:     "hash-pending-1",
		CreatedAt:       time.Now().UTC(),
	}
	readyBook := &models.Book{
		ID:              "ready-1",
		UserID:          storage.PersonalLibrary,
		Title:           "Already Ready",
		Filename:        "ready-1.epub",
		Format:          "epub",
		ProcessingState: models.BookProcessingReady,
		ContentHash:     "hash-ready-1",
		CreatedAt:       time.Now().UTC(),
	}
	for _, b := range []*models.Book{pendingBook, readyBook} {
		if err := db.CreateBook(b); err != nil {
			t.Fatal(err)
		}
	}

	_ = newBooksHandler(t, &config.Config{UploadDir: uploadDir}, db)

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		book, err := db.GetBookForUser(pendingBook.ID, storage.PersonalLibrary)
		if err != nil {
			t.Fatalf("failed to load recovered book: %v", err)
		}
		if book != nil && book.ProcessingState == models.BookProcessingReady {
			if book.Title != "Recovered Title" || book.Author != "Recovered Author" {
				t.Fatalf("recovered book metadata mismatch: %+v", book)
			}
			untouched, err := db.GetBookForUser(readyBook.ID, storage.PersonalLibrary)
			if err != nil || untouched == nil || untouched.Title != "Already Ready" {
				t.Fatalf("ready book should remain untouched: %+v, err=%v", untouched, err)
			}
			return
		}
		time.Sleep(10 * time.Millisecond)
	}

	t.Fatal("timed out waiting for startup recovery of pending book")
}

func TestBookProcessorNonBlockingOverflowEnqueueAndDrain(t *testing.T) {
	db := openHandlerTestDB(t)
	uploadDir := t.TempDir()
	handler := NewBooksHandler(&config.Config{UploadDir: uploadDir}, db)

	const totalBooks = 48
	books := make([]*models.Book, 0, totalBooks)
	for i := 0; i < totalBooks; i++ {
		id := fmt.Sprintf("bulk-%02d", i)
		filename := id + ".epub"
		content := zipBytes(t, map[string][]byte{
			"mimetype":               []byte("application/epub+zip"),
			"META-INF/container.xml": []byte("<container/>"),
			"OEBPS/content.opf": []byte(fmt.Sprintf(`<?xml version="1.0"?>
				<package><metadata><title>Title %02d</title><creator>Author %02d</creator></metadata></package>`, i, i)),
		})
		if err := os.WriteFile(filepath.Join(uploadDir, filename), content, 0644); err != nil {
			t.Fatal(err)
		}
		book := &models.Book{
			ID:              id,
			UserID:          storage.PersonalLibrary,
			Title:           id,
			Filename:        filename,
			Format:          "epub",
			ProcessingState: models.BookProcessingPending,
			ContentHash:     fmt.Sprintf("hash-%02d", i),
			CreatedAt:       time.Now().UTC(),
		}
		if err := db.CreateBook(book); err != nil {
			t.Fatal(err)
		}
		books = append(books, book)
	}

	start := time.Now()
	for _, book := range books {
		handler.enqueueBookProcessing(book)
	}
	if elapsed := time.Since(start); elapsed > 500*time.Millisecond {
		t.Fatalf("enqueueing %d books blocked for %v", totalBooks, elapsed)
	}

	deadline := time.Now().Add(5 * time.Second)
	for {
		readyCount := 0
		for _, b := range books {
			saved, err := db.GetBookForUser(b.ID, storage.PersonalLibrary)
			if err != nil {
				t.Fatalf("failed to load book %s: %v", b.ID, err)
			}
			if saved != nil && saved.ProcessingState == models.BookProcessingReady {
				readyCount++
			}
		}
		if readyCount == len(books) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for overflow books to process: %d/%d ready", readyCount, len(books))
		}
		time.Sleep(10 * time.Millisecond)
	}

	if err := handler.Close(context.Background()); err != nil {
		t.Fatalf("handler.Close returned error: %v", err)
	}
	// Repeated Close and post-Close enqueue must be safe no-ops.
	if err := handler.Close(context.Background()); err != nil {
		t.Fatalf("repeated handler.Close returned error: %v", err)
	}
	handler.enqueueBookProcessing(books[0])

	for i, b := range books {
		saved, err := db.GetBookForUser(b.ID, storage.PersonalLibrary)
		if err != nil {
			t.Fatalf("failed to load book %s: %v", b.ID, err)
		}
		wantTitle := fmt.Sprintf("Title %02d", i)
		if saved.Title != wantTitle {
			t.Fatalf("book %s title = %q, want %q", b.ID, saved.Title, wantTitle)
		}
	}
}

func TestMarkBookProcessingFailedDoesNotResurrectDeletedOrOverwriteEdits(t *testing.T) {
	db := openHandlerTestDB(t)
	uploadDir := t.TempDir()
	handler := newBooksHandler(t, &config.Config{UploadDir: uploadDir}, db)

	deletedBook := &models.Book{
		ID:              "deleted-epub",
		UserID:          storage.PersonalLibrary,
		Title:           "Will Be Deleted",
		Filename:        "deleted-epub.epub",
		Format:          "epub",
		ProcessingState: models.BookProcessingPending,
		ContentHash:     "hash-deleted",
		CreatedAt:       time.Now().UTC(),
	}
	editedBook := &models.Book{
		ID:              "edited-epub",
		UserID:          storage.PersonalLibrary,
		Title:           "Initial Title",
		Filename:        "edited-epub.epub",
		Format:          "epub",
		ProcessingState: models.BookProcessingPending,
		ContentHash:     "hash-edited",
		CreatedAt:       time.Now().UTC(),
	}
	for _, b := range []*models.Book{deletedBook, editedBook} {
		if err := db.CreateBook(b); err != nil {
			t.Fatal(err)
		}
	}

	// Simulate user deleting the first book and renaming/categorizing the second
	// while background preview extraction fails.
	if _, err := db.DeleteBook(deletedBook.ID, storage.PersonalLibrary); err != nil {
		t.Fatal(err)
	}
	category := "Sci-Fi"
	editedBook.Title = "User Renamed Title"
	editedBook.Category = &category
	if _, err := db.UpdateBook(editedBook.ID, editedBook.UserID, func(current *models.Book) bool {
		current.Title = editedBook.Title
		current.Category = editedBook.Category
		return true
	}); err != nil {
		t.Fatal(err)
	}

	lastRead := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	if err := db.SaveProgressIfCurrent(&models.Progress{BookID: editedBook.ID, UpdatedAt: lastRead}, editedBook.UserID, nil); err != nil {
		t.Fatal(err)
	}

	handler.markBookProcessingFailed(bookProcessingJob{
		bookID:       deletedBook.ID,
		userID:       deletedBook.UserID,
		initialTitle: deletedBook.Title,
	}, os.ErrNotExist)
	handler.markBookProcessingFailed(bookProcessingJob{
		bookID:       editedBook.ID,
		userID:       editedBook.UserID,
		initialTitle: "Initial Title",
	}, os.ErrInvalid)

	gotDeleted, err := db.GetBookForUser(deletedBook.ID, storage.PersonalLibrary)
	if err != nil {
		t.Fatal(err)
	}
	if gotDeleted != nil {
		t.Fatalf("expected deleted book not to be resurrected, got %+v", gotDeleted)
	}

	gotEdited, err := db.GetBookForUser(editedBook.ID, storage.PersonalLibrary)
	if err != nil {
		t.Fatal(err)
	}
	if gotEdited == nil {
		t.Fatal("expected edited book to exist")
	}
	if gotEdited.ProcessingState != models.BookProcessingFailed {
		t.Fatalf("expected failed processing state, got %q", gotEdited.ProcessingState)
	}
	if gotEdited.Title != "User Renamed Title" || gotEdited.Category == nil || *gotEdited.Category != "Sci-Fi" ||
		gotEdited.LastReadAt == nil || !gotEdited.LastReadAt.Equal(lastRead) {
		t.Fatalf("concurrent edits were overwritten on failure: %+v", gotEdited)
	}
	indexed, err := db.FindBookByContentHash(editedBook.UserID, editedBook.ContentHash)
	if err != nil || indexed == nil || indexed.ID != editedBook.ID {
		t.Fatalf("failed book content index = %+v, %v", indexed, err)
	}
}

func TestBookProcessorCloseStopsOverflowAndLeavesPendingForRecovery(t *testing.T) {
	db := openHandlerTestDB(t)
	uploadDir := t.TempDir()
	handler := NewBooksHandler(&config.Config{UploadDir: uploadDir}, db)

	// Enqueue invalid EPUB files directly so processing stays fast, then verify
	// Close does not block on overflow and leaves unstarted books pending.
	processor := handler.processor
	processor.mu.Lock()
	processor.overflow = append(processor.overflow, bookProcessingJob{
		bookID:       "overflow-pending",
		userID:       storage.PersonalLibrary,
		initialTitle: "overflow-pending",
	})
	processor.pendingSet["overflow-pending"] = struct{}{}
	processor.mu.Unlock()

	content := zipBytes(t, map[string][]byte{
		"mimetype":               []byte("application/epub+zip"),
		"META-INF/container.xml": []byte("<container/>"),
		"OEBPS/content.opf": []byte(`<?xml version="1.0"?>
			<package><metadata><title>Recovered After Shutdown</title></metadata></package>`),
	})
	if err := os.WriteFile(filepath.Join(uploadDir, "overflow-pending.epub"), content, 0644); err != nil {
		t.Fatal(err)
	}
	if err := db.CreateBook(&models.Book{
		ID:              "overflow-pending",
		UserID:          storage.PersonalLibrary,
		Title:           "overflow-pending",
		Filename:        "overflow-pending.epub",
		Format:          "epub",
		ProcessingState: models.BookProcessingPending,
		ContentHash:     "hash-overflow-pending",
		CreatedAt:       time.Now().UTC(),
	}); err != nil {
		t.Fatal(err)
	}

	if err := handler.Close(context.Background()); err != nil {
		t.Fatalf("handler.Close returned error: %v", err)
	}

	// Next startup recovers any book left pending during shutdown.
	restarted := newBooksHandler(t, &config.Config{UploadDir: uploadDir}, db)
	_ = restarted

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		saved, err := db.GetBookForUser("overflow-pending", storage.PersonalLibrary)
		if err != nil {
			t.Fatal(err)
		}
		if saved != nil && saved.ProcessingState == models.BookProcessingReady && saved.Title == "Recovered After Shutdown" {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("timed out waiting for restarted handler to recover pending book")
}

func TestBookProcessorMarksCoverlessMOBIAndAZW3CoverMissing(t *testing.T) {
	for _, format := range []string{"mobi", "azw3"} {
		t.Run(format, func(t *testing.T) {
			db := openHandlerTestDB(t)
			uploadDir := t.TempDir()
			handler := newBooksHandler(t, &config.Config{UploadDir: uploadDir}, db)

			filename := "coverless." + format
			content := buildSyntheticMOBI(syntheticMOBIOptions{
				palmName: "Fallback Title",
				encoding: mobiEncodingUTF8,
				exthRecords: []syntheticEXTHRecord{
					{recType: exthTypeUpdatedTitle, data: []byte("Coverless " + format)},
					{recType: exthTypeAuthor, data: []byte("Kindle Author")},
				},
			})
			if err := os.WriteFile(filepath.Join(uploadDir, filename), content, 0644); err != nil {
				t.Fatal(err)
			}

			book := &models.Book{
				ID:              "book-" + format,
				UserID:          storage.PersonalLibrary,
				Title:           "coverless",
				Filename:        filename,
				Format:          format,
				ProcessingState: models.BookProcessingPending,
				ContentHash:     "hash-" + format,
				CreatedAt:       time.Now().UTC(),
			}
			if err := db.CreateBook(book); err != nil {
				t.Fatal(err)
			}

			handler.enqueueBookProcessing(book)

			deadline := time.Now().Add(3 * time.Second)
			for time.Now().Before(deadline) {
				saved, err := db.GetBookForUser(book.ID, storage.PersonalLibrary)
				if err != nil {
					t.Fatalf("failed to load processed %s book: %v", format, err)
				}
				if saved != nil && saved.ProcessingState == models.BookProcessingReady {
					if !saved.CoverMissing {
						t.Fatalf("expected CoverMissing=true for coverless %s, got %+v", format, saved)
					}
					if saved.CoverPath != "" {
						t.Fatalf("expected empty CoverPath for coverless %s, got %q", format, saved.CoverPath)
					}
					if saved.Title != "Coverless "+format || saved.Author != "Kindle Author" {
						t.Fatalf("unexpected extracted metadata for %s: %+v", format, saved)
					}
					return
				}
				time.Sleep(10 * time.Millisecond)
			}

			t.Fatalf("timed out waiting for %s background preview processing", format)
		})
	}
}

func TestBookProcessorDoesNotResurrectDeletedCover(t *testing.T) {
	gin.SetMode(gin.TestMode)

	db := openHandlerTestDB(t)
	uploadDir := t.TempDir()
	handler := newBooksHandler(t, &config.Config{UploadDir: uploadDir}, db)
	// Let startup recovery finish before inserting the fixture this test processes manually.
	handler.processor.recoveryWG.Wait()

	book := &models.Book{
		ID:              "pending-del-cover",
		UserID:          storage.PersonalLibrary,
		Title:           "pending-del-cover",
		Filename:        "pending-del-cover.epub",
		Format:          "epub",
		ProcessingState: models.BookProcessingPending,
		ContentHash:     "hash-pending-del-cover",
		CreatedAt:       time.Now().UTC(),
	}
	if err := db.CreateBook(book); err != nil {
		t.Fatal(err)
	}

	// Prepare candidate cover extracted by background processing.
	candidate, err := handler.prepareExtractedCover(book.ID, writebackCoverJPEG(t), "image/jpeg")
	if err != nil {
		t.Fatal(err)
	}
	if candidate.path == "" {
		t.Fatal("expected prepared candidate cover")
	}

	// User deletes the cover while background preview processing is in flight.
	rec := httptest.NewRecorder()
	ctx, _ := gin.CreateTestContext(rec)
	ctx.Params = gin.Params{{Key: "id", Value: book.ID}}
	ctx.Request = httptest.NewRequest(http.MethodDelete, "/api/books/"+book.ID+"/cover", nil)
	handler.DeleteCover(ctx)
	if rec.Code != http.StatusOK {
		t.Fatalf("DeleteCover = %d %s", rec.Code, rec.Body.String())
	}

	job := bookProcessingJob{
		bookID:       book.ID,
		userID:       book.UserID,
		initialTitle: book.Title,
	}
	handler.completeBookPreview(job, book.Filename, epubMetadata{Title: "Extracted Title", Author: "Extracted Author"}, candidate)

	saved, err := db.GetBookForUser(book.ID, book.UserID)
	if err != nil || saved == nil {
		t.Fatalf("GetBookForUser = %+v, err = %v", saved, err)
	}
	if saved.ProcessingState != models.BookProcessingReady {
		t.Fatalf("ProcessingState = %q, want ready", saved.ProcessingState)
	}
	if saved.Title != "Extracted Title" || saved.Author != "Extracted Author" {
		t.Fatalf("unexpected metadata after completeBookPreview: %+v", saved)
	}
	if saved.CoverPath != "" || saved.CoverThumbPath != "" || !saved.CoverMissing {
		t.Fatalf("completeBookPreview resurrected deleted cover: %+v", saved)
	}
	if _, err := os.Stat(filepath.Join(uploadDir, candidate.path)); !os.IsNotExist(err) {
		t.Fatalf("expected unused candidate cover %q to be deleted, stat err=%v", candidate.path, err)
	}
	if candidate.thumb != "" {
		if _, err := os.Stat(filepath.Join(uploadDir, candidate.thumb)); !os.IsNotExist(err) {
			t.Fatalf("expected unused candidate thumb %q to be deleted, stat err=%v", candidate.thumb, err)
		}
	}
}

func TestBookProcessorSanitizesOversizedAndWhitespaceEPUBMetadata(t *testing.T) {
	t.Run("oversized >32KiB title and author are bounded and reach ready state", func(t *testing.T) {
		db := openHandlerTestDB(t)
		uploadDir := t.TempDir()
		handler := newBooksHandler(t, &config.Config{UploadDir: uploadDir}, db)

		hugeTitle := strings.Repeat("A", 40*1024)
		hugeAuthor := strings.Repeat("B", 40*1024)
		content := zipBytes(t, map[string][]byte{
			"mimetype":               []byte("application/epub+zip"),
			"META-INF/container.xml": []byte("<container/>"),
			"OEBPS/content.opf": []byte(fmt.Sprintf(
				`<?xml version="1.0"?><package><metadata><title>%s</title><creator>%s</creator></metadata></package>`,
				hugeTitle, hugeAuthor,
			)),
		})
		if err := os.WriteFile(filepath.Join(uploadDir, "huge-meta.epub"), content, 0644); err != nil {
			t.Fatal(err)
		}

		book := &models.Book{
			ID:              "book-huge-meta",
			UserID:          storage.PersonalLibrary,
			Title:           "huge-meta",
			Filename:        "huge-meta.epub",
			Format:          "epub",
			ProcessingState: models.BookProcessingPending,
			ContentHash:     "hash-huge-meta",
			CreatedAt:       time.Now().UTC(),
		}
		if err := db.CreateBook(book); err != nil {
			t.Fatal(err)
		}

		handler.processBookPreview(bookProcessingJob{
			bookID:       book.ID,
			userID:       book.UserID,
			initialTitle: book.Title,
		})

		saved, err := db.GetBookForUser(book.ID, book.UserID)
		if err != nil || saved == nil {
			t.Fatalf("GetBookForUser = %+v, err = %v", saved, err)
		}
		if saved.ProcessingState != models.BookProcessingReady {
			t.Fatalf("ProcessingState = %q, want ready (must not stay pending on >32KiB title)", saved.ProcessingState)
		}
		if got := len([]rune(saved.Title)); got != maxBookTitleRunes {
			t.Fatalf("saved.Title rune len = %d, want %d", got, maxBookTitleRunes)
		}
		if got := len([]rune(saved.Author)); got != maxBookAuthorRunes {
			t.Fatalf("saved.Author rune len = %d, want %d", got, maxBookAuthorRunes)
		}
	})

	t.Run("whitespace-only title does not clobber filename fallback title", func(t *testing.T) {
		db := openHandlerTestDB(t)
		uploadDir := t.TempDir()
		handler := newBooksHandler(t, &config.Config{UploadDir: uploadDir}, db)

		content := zipBytes(t, map[string][]byte{
			"mimetype":               []byte("application/epub+zip"),
			"META-INF/container.xml": []byte("<container/>"),
			"OEBPS/content.opf":      []byte("<?xml version=\"1.0\"?><package><metadata><title>  \n\t  </title><creator> \t </creator></metadata></package>"),
		})
		if err := os.WriteFile(filepath.Join(uploadDir, "fallback-name.epub"), content, 0644); err != nil {
			t.Fatal(err)
		}

		book := &models.Book{
			ID:              "book-whitespace-title",
			UserID:          storage.PersonalLibrary,
			Title:           "fallback-name",
			Filename:        "fallback-name.epub",
			Format:          "epub",
			ProcessingState: models.BookProcessingPending,
			ContentHash:     "hash-whitespace-title",
			CreatedAt:       time.Now().UTC(),
		}
		if err := db.CreateBook(book); err != nil {
			t.Fatal(err)
		}

		handler.processBookPreview(bookProcessingJob{
			bookID:       book.ID,
			userID:       book.UserID,
			initialTitle: book.Title,
		})

		saved, err := db.GetBookForUser(book.ID, book.UserID)
		if err != nil || saved == nil {
			t.Fatalf("GetBookForUser = %+v, err = %v", saved, err)
		}
		if saved.ProcessingState != models.BookProcessingReady {
			t.Fatalf("ProcessingState = %q, want ready", saved.ProcessingState)
		}
		if saved.Title != "fallback-name" {
			t.Fatalf("whitespace-only <dc:title> clobbered fallback title: got %q", saved.Title)
		}
		if saved.Author != "" {
			t.Fatalf("whitespace-only <dc:creator> = %q, want empty", saved.Author)
		}
	})
}

func TestBooksHandlerCloseRespectsContextTimeout(t *testing.T) {
	db := openHandlerTestDB(t)
	uploadDir := t.TempDir()
	handler := NewBooksHandler(&config.Config{UploadDir: uploadDir}, db)

	started := make(chan struct{})
	release := make(chan struct{})
	if ok := handler.enqueueCoverCacheTask(func() {
		close(started)
		<-release
	}); !ok {
		t.Fatal("expected cover cache task to be accepted")
	}
	<-started

	shortCtx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
	defer cancel()

	start := time.Now()
	err := handler.Close(shortCtx)
	if !errors.Is(err, context.DeadlineExceeded) {
		close(release)
		t.Fatalf("Close(shortCtx) = %v, want context.DeadlineExceeded", err)
	}
	if elapsed := time.Since(start); elapsed > time.Second {
		close(release)
		t.Fatalf("Close(shortCtx) took %v, expected bounded return", elapsed)
	}

	close(release)

	drainCtx, drainCancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer drainCancel()
	if err := handler.Close(drainCtx); err != nil {
		t.Fatalf("Close(drainCtx) after task released = %v, want nil", err)
	}
}

func buildPhotoCoverTestPDF() []byte {
	const w, h = 64, 64
	rgb := make([]byte, w*h*3)
	for y := range h {
		for x := range w {
			off := (y*w + x) * 3
			rgb[off] = byte((x*4 + y) % 256)
			rgb[off+1] = byte((y*4 + x/2) % 256)
			rgb[off+2] = byte(((x + y) * 2) % 256)
		}
	}
	content := "q 612 0 0 792 0 0 cm /Im0 Do Q"
	objects := [][]byte{
		[]byte(`<< /Type /Catalog /Pages 2 0 R >>`),
		[]byte(`<< /Type /Pages /Kids [3 0 R] /Count 1 >>`),
		[]byte(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>`),
		append(
			append([]byte(fmt.Sprintf("<< /Type /XObject /Subtype /Image /Width %d /Height %d /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length %d >>\nstream\n", w, h, len(rgb))), rgb...),
			[]byte("\nendstream")...,
		),
		[]byte(fmt.Sprintf("<< /Length %d >>\nstream\n%s\nendstream", len(content), content)),
	}
	var buf bytes.Buffer
	buf.WriteString("%PDF-1.4\n")
	offsets := make([]int, len(objects))
	for i, obj := range objects {
		offsets[i] = buf.Len()
		fmt.Fprintf(&buf, "%d 0 obj\n", i+1)
		buf.Write(obj)
		buf.WriteString("\nendobj\n")
	}
	xref := buf.Len()
	fmt.Fprintf(&buf, "xref\n0 %d\n0000000000 65535 f \n", len(objects)+1)
	for _, off := range offsets {
		fmt.Fprintf(&buf, "%010d 00000 n \n", off)
	}
	fmt.Fprintf(&buf, "trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n", len(objects)+1, xref)
	return buf.Bytes()
}

func buildVectorTextCoverTestPDF() []byte {
	stream := "BT /F1 18 Tf 72 700 Td (Vector Text PDF Cover) ET"
	return buildSyntheticPDFWithXref([]string{
		`<< /Type /Catalog /Pages 2 0 R >>`,
		`<< /Type /Pages /Kids [3 0 R] /Count 1 >>`,
		`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>`,
		`<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>`,
		fmt.Sprintf("<< /Length %d >>\nstream\n%s\nendstream", len(stream), stream),
	}, "/Root 1 0 R")
}

func TestPDFCoverUsesDetectedContentTypeAndExtension(t *testing.T) {
	gin.SetMode(gin.TestMode)

	photoPDF := buildPhotoCoverTestPDF()
	vectorPDF := buildVectorTextCoverTestPDF()

	t.Run("extractPDFCover detects jpeg for photographic PDF and png for vector PDF", func(t *testing.T) {
		db := openHandlerTestDB(t)
		handler := newBooksHandler(t, &config.Config{UploadDir: t.TempDir()}, db)

		photoPath := filepath.Join(t.TempDir(), "photo.pdf")
		if err := os.WriteFile(photoPath, photoPDF, 0600); err != nil {
			t.Fatal(err)
		}
		photoFile, err := os.Open(photoPath)
		if err != nil {
			t.Fatal(err)
		}
		defer photoFile.Close()

		photoData, photoMIME := handler.extractPDFCover(context.Background(), photoFile)
		if photoMIME != "image/jpeg" {
			t.Fatalf("extractPDFCover(photo) MIME = %q, want image/jpeg", photoMIME)
		}
		if _, err := jpeg.DecodeConfig(bytes.NewReader(photoData)); err != nil {
			t.Fatalf("extractPDFCover(photo) did not return valid JPEG bytes: %v", err)
		}

		vectorPath := filepath.Join(t.TempDir(), "vector.pdf")
		if err := os.WriteFile(vectorPath, vectorPDF, 0600); err != nil {
			t.Fatal(err)
		}
		vectorFile, err := os.Open(vectorPath)
		if err != nil {
			t.Fatal(err)
		}
		defer vectorFile.Close()

		vectorData, vectorMIME := handler.extractPDFCover(context.Background(), vectorFile)
		if vectorMIME != "image/png" {
			t.Fatalf("extractPDFCover(vector) MIME = %q, want image/png", vectorMIME)
		}
		if _, err := png.DecodeConfig(bytes.NewReader(vectorData)); err != nil {
			t.Fatalf("extractPDFCover(vector) did not return valid PNG bytes: %v", err)
		}
	})

	for _, withRenderCache := range []bool{false, true} {
		name := "upload without render cache"
		if withRenderCache {
			name = "upload with render cache (PreparePDFUpload)"
		}
		t.Run(name, func(t *testing.T) {
			uploadDir := t.TempDir()
			cfg := &config.Config{UploadDir: uploadDir}
			if withRenderCache {
				cfg.RenderCacheDir = t.TempDir()
			}
			db := openHandlerTestDB(t)
			handler := newBooksHandler(t, cfg, db)

			cases := []struct {
				filename string
				data     []byte
				wantExt  string
				wantMIME string
			}{
				{"photo-cover.pdf", photoPDF, ".cover.jpg", "image/jpeg"},
				{"vector-cover.pdf", vectorPDF, ".cover.png", "image/png"},
			}
			for _, tc := range cases {
				rec := httptest.NewRecorder()
				ctx, _ := gin.CreateTestContext(rec)
				ctx.Request = newMultipartUploadRequest(t, tc.filename, tc.data)
				handler.Upload(ctx)
				if rec.Code != http.StatusOK {
					t.Fatalf("Upload(%s) = %d %s", tc.filename, rec.Code, rec.Body.String())
				}
				var uploaded models.Book
				if err := json.Unmarshal(rec.Body.Bytes(), &uploaded); err != nil {
					t.Fatal(err)
				}

				deadline := time.Now().Add(2 * time.Minute)
				var saved *models.Book
				for time.Now().Before(deadline) {
					b, err := db.GetBookForUser(uploaded.ID, uploaded.UserID)
					if err != nil {
						t.Fatal(err)
					}
					if b != nil && b.ProcessingState == models.BookProcessingReady {
						saved = b
						break
					}
					time.Sleep(10 * time.Millisecond)
				}
				if saved == nil {
					t.Fatalf("timed out waiting for %s processing", tc.filename)
				}
				if !strings.HasSuffix(saved.CoverPath, tc.wantExt) {
					t.Fatalf("%s CoverPath = %q, want suffix %q", tc.filename, saved.CoverPath, tc.wantExt)
				}
				coverBytes, err := os.ReadFile(filepath.Join(uploadDir, saved.CoverPath))
				if err != nil {
					t.Fatalf("read cover %q: %v", saved.CoverPath, err)
				}
				if tc.wantMIME == "image/jpeg" {
					if _, err := jpeg.DecodeConfig(bytes.NewReader(coverBytes)); err != nil {
						t.Fatalf("%s stored cover is not valid JPEG: %v", tc.filename, err)
					}
				} else {
					if _, err := png.DecodeConfig(bytes.NewReader(coverBytes)); err != nil {
						t.Fatalf("%s stored cover is not valid PNG: %v", tc.filename, err)
					}
				}

				// Verify GetCover serves the exact matching Content-Type.
				coverRec := httptest.NewRecorder()
				coverCtx, _ := gin.CreateTestContext(coverRec)
				coverCtx.Params = gin.Params{{Key: "id", Value: saved.ID}}
				coverCtx.Request = httptest.NewRequest(http.MethodGet, "/api/books/"+saved.ID+"/cover", nil)
				handler.GetCover(coverCtx)
				if coverRec.Code != http.StatusOK {
					t.Fatalf("GetCover(%s) = %d %s", tc.filename, coverRec.Code, coverRec.Body.String())
				}
				if gotCT := coverRec.Header().Get("Content-Type"); !strings.HasPrefix(gotCT, tc.wantMIME) {
					t.Fatalf("GetCover(%s) Content-Type = %q, want %q", tc.filename, gotCT, tc.wantMIME)
				}
			}
		})
	}
}
