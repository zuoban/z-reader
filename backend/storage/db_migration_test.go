package storage

import (
	"encoding/json"
	"fmt"
	"path/filepath"
	"strconv"
	"testing"
	"time"

	"go.etcd.io/bbolt"

	"z-reader/backend/models"
)

func TestDBMigrationsAndHashedSessions(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "test_migration.db")

	// 1. Open database to trigger migrations
	db, err := Open(dbPath)
	if err != nil {
		t.Fatalf("failed to open db: %v", err)
	}

	// 2. Verify schema version in system_meta
	err = db.View(func(tx *bbolt.Tx) error {
		metaB := tx.Bucket(SystemMetaBucket)
		if metaB == nil {
			t.Fatal("system_meta bucket not found")
		}
		versionBytes := metaB.Get([]byte("schema_version"))
		if versionBytes == nil {
			t.Fatal("schema_version key not found")
		}
		version, err := strconv.Atoi(string(versionBytes))
		if err != nil {
			t.Fatalf("failed to parse schema version: %v", err)
		}
		if version < 4 {
			t.Fatalf("expected schema version >= 4, got %d", version)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}

	// 3. Save a session via SessionDB and verify it is hashed
	token := "my-secret-session-token-12345"
	session := &models.Session{
		Token:     token,
		CreatedAt: time.Now().UTC(),
		ExpiresAt: time.Now().UTC().Add(24 * time.Hour),
	}

	if err := db.SaveSession(session); err != nil {
		t.Fatalf("failed to save session: %v", err)
	}

	// Verify plaintext token is NOT the key in session DB
	sdb := db.SessionDB()
	err = sdb.View(func(tx *bbolt.Tx) error {
		b := tx.Bucket(SessionsBucket)
		if b.Get([]byte(token)) != nil {
			t.Fatal("security breach: plaintext token was stored directly as key")
		}

		// Verify it is stored under the hashed key
		expectedHashed := hashToken(token)
		val := b.Get([]byte(expectedHashed))
		if val == nil {
			t.Fatal("session not found under hashed key")
		}

		// Verify token inside value is also hashed
		var savedSession models.Session
		if err := json.Unmarshal(val, &savedSession); err != nil {
			t.Fatalf("failed to unmarshal session: %v", err)
		}
		if savedSession.Token == token {
			t.Fatal("security breach: plaintext token was stored inside the value payload")
		}
		if savedSession.Token != expectedHashed {
			t.Fatalf("expected saved session Token to be hashed %q, got %q", expectedHashed, savedSession.Token)
		}

		return nil
	})
	if err != nil {
		t.Fatal(err)
	}

	// Verify we can retrieve it correctly via GetSession with plaintext token
	retrieved, err := db.GetSession(token)
	if err != nil {
		t.Fatalf("GetSession failed: %v", err)
	}
	if retrieved == nil {
		t.Fatal("GetSession returned nil for valid active session")
	}
	if !retrieved.ExpiresAt.Equal(session.ExpiresAt) || !retrieved.CreatedAt.Equal(session.CreatedAt) {
		t.Fatalf("mismatched session details: %+v", retrieved)
	}

	// 4. Save a book and verify user_books_index uses flat keys (userID:bookID)
	userID := "user-abc"
	book1 := &models.Book{
		ID:        "book-1",
		UserID:    userID,
		Title:     "Book 1",
		Filename:  "b1.epub",
		Format:    "epub",
		CreatedAt: time.Now().UTC(),
	}
	book2 := &models.Book{
		ID:        "book-2",
		UserID:    userID,
		Title:     "Book 2",
		Filename:  "b2.epub",
		Format:    "epub",
		CreatedAt: time.Now().UTC(),
	}

	if err := db.CreateBook(book1); err != nil {
		t.Fatalf("failed to save book 1: %v", err)
	}
	if err := db.CreateBook(book2); err != nil {
		t.Fatalf("failed to save book 2: %v", err)
	}

	// Verify flat keys exist in UserBooksIndex in Bolt
	err = db.View(func(tx *bbolt.Tx) error {
		idxB := tx.Bucket(UserBooksIndex)
		if idxB == nil {
			t.Fatal("user_books_index bucket not found")
		}

		// Old style key check
		oldVal := idxB.Get([]byte(userID))
		if oldVal != nil {
			t.Fatal("user_books_index is still using old JSON array style mapping")
		}

		// New style flat keys check
		key1 := []byte(userID + ":book-1")
		key2 := []byte(userID + ":book-2")

		if idxB.Get(key1) == nil {
			t.Fatal("flat key userID:book-1 not found in index")
		}
		if idxB.Get(key2) == nil {
			t.Fatal("flat key userID:book-2 not found in index")
		}

		return nil
	})
	if err != nil {
		t.Fatal(err)
	}

	// Verify ListBooksPaginated still returns correct records
	books, err := db.ListBooksPaginated(userID, 0, 0)
	if err != nil {
		t.Fatalf("failed to list books: %v", err)
	}
	if len(books) != 2 {
		t.Fatalf("expected 2 books, got %d", len(books))
	}
	if (books[0].ID == "book-1" && books[1].ID == "book-2") || (books[0].ID == "book-2" && books[1].ID == "book-1") {
		// Pass
	} else {
		t.Fatalf("unexpected books returned: %+v", books)
	}

	// 5. Delete a book and check flat key is removed
	if _, err := db.DeleteBook("book-1", userID); err != nil {
		t.Fatalf("failed to delete book: %v", err)
	}

	err = db.View(func(tx *bbolt.Tx) error {
		idxB := tx.Bucket(UserBooksIndex)
		key1 := []byte(userID + ":book-1")
		key2 := []byte(userID + ":book-2")

		if idxB.Get(key1) != nil {
			t.Fatal("flat key userID:book-1 was not deleted from index")
		}
		if idxB.Get(key2) == nil {
			t.Fatal("flat key userID:book-2 was incorrectly deleted")
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}

	// Clean up db
	db.Close()
}

func TestMergeLegacyLibraries(t *testing.T) {
	db := openTestDB(t)
	owners := []string{"alice", "bob", ""}
	for index, owner := range owners {
		id := strconv.Itoa(index)
		book := models.Book{ID: id, UserID: owner, Title: id, Filename: id + ".epub", ContentHash: "shared"}
		if err := db.CreateBook(&book); err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Update(func(tx *bbolt.Tx) error {
		for index, owner := range owners[:2] {
			progress := models.Progress{UserID: owner, BookID: "0", UpdatedAt: time.Unix(int64(2-index), 0)}
			data, err := json.Marshal(progress)
			if err != nil {
				return err
			}
			if err := tx.Bucket(ProgressBucket).Put(progressKey(owner, "0"), data); err != nil {
				return err
			}
			bookmark := models.Bookmark{UserID: owner, BookID: "0", ID: "same-id", Note: owner}
			data, err = json.Marshal(bookmark)
			if err != nil {
				return err
			}
			if err := tx.Bucket(BookmarksBucket).Put(bookmarkKey(owner, "0", bookmark.ID), data); err != nil {
				return err
			}
		}
		return tx.Bucket(SystemMetaBucket).Put([]byte("schema_version"), []byte("10"))
	}); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := db.runMigrations(); err != nil {
			t.Fatal(err)
		}
		books, err := db.ListBooksPaginated(PersonalLibrary, 0, 0)
		if err != nil || len(books) != len(owners) {
			t.Fatalf("merged books = %+v, err = %v", books, err)
		}
		for _, book := range books {
			if book.UserID != PersonalLibrary || book.Filename != book.ID+".epub" {
				t.Fatalf("unexpected migrated book %+v", book)
			}
		}
		progress, err := db.GetProgress("0", PersonalLibrary)
		if err != nil || progress == nil || progress.UpdatedAt.Unix() != 2 {
			t.Fatalf("merged progress = %+v, err = %v", progress, err)
		}
		bookmarks, err := db.ListBookmarks("0", PersonalLibrary)
		if err != nil || len(bookmarks) != 2 || bookmarks[0].ID == bookmarks[1].ID ||
			bookmarks[0].Note == bookmarks[1].Note {
			t.Fatalf("merged bookmarks = %+v, err = %v", bookmarks, err)
		}
	}
}

func TestOpenMigratesLegacyV4Indexes(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "legacy.db")
	legacyDB, err := bbolt.Open(dbPath, 0600, nil)
	if err != nil {
		t.Fatal(err)
	}

	updatedAt := time.Now().UTC().Truncate(time.Second)
	book := &models.Book{
		ID:          "legacy-book",
		UserID:      "legacy-user",
		Title:       "Legacy title",
		Author:      "Legacy author",
		Filename:    "legacy.epub",
		Format:      "epub",
		ContentHash: "legacy-content-hash",
		CreatedAt:   updatedAt,
	}
	bookData, err := book.MarshalDB()
	if err != nil {
		legacyDB.Close()
		t.Fatal(err)
	}
	progress := &models.Progress{
		BookID:     book.ID,
		UserID:     book.UserID,
		CFI:        "epubcfi(/6/2)",
		Percentage: 25,
		UpdatedAt:  updatedAt,
	}
	progressData, err := json.Marshal(progress)
	if err != nil {
		legacyDB.Close()
		t.Fatal(err)
	}

	err = legacyDB.Update(func(tx *bbolt.Tx) error {
		for _, bucket := range [][]byte{
			BooksBucket,
			ProgressBucket,
			BookmarksBucket,
			[]byte("users"),
			UserBooksIndex,
			[]byte("username_index"),
			BookSortIndex,
			SystemMetaBucket,
		} {
			if _, err := tx.CreateBucket(bucket); err != nil {
				return err
			}
		}
		if err := tx.Bucket(BooksBucket).Put([]byte(book.ID), bookData); err != nil {
			return err
		}
		if err := tx.Bucket(UserBooksIndex).Put([]byte(book.UserID+":"+book.ID), []byte{}); err != nil {
			return err
		}
		if err := tx.Bucket(ProgressBucket).Put(progressKey(book.UserID, book.ID), progressData); err != nil {
			return err
		}
		return tx.Bucket(SystemMetaBucket).Put([]byte("schema_version"), []byte("4"))
	})
	if err != nil {
		legacyDB.Close()
		t.Fatal(err)
	}
	if err := legacyDB.Close(); err != nil {
		t.Fatal(err)
	}

	db, err := Open(dbPath)
	if err != nil {
		t.Fatalf("Open returned error: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	book.UserID = PersonalLibrary
	progress.UserID = PersonalLibrary
	books, err := db.ListBooksPaginated(PersonalLibrary, 0, 0)
	if err != nil || len(books) != 1 || books[0].ID != book.ID {
		t.Fatalf("migrated books = %+v, err = %v", books, err)
	}
	if err := db.View(func(tx *bbolt.Tx) error {
		if tx.Bucket(BookSearchIndex).Get(bookSearchIndexKey(book.UserID, book.ID)) == nil {
			t.Fatal("expected book search index to be rebuilt")
		}
		if got := tx.Bucket(BookContentIndex).Get(bookContentIndexKey(book.UserID, book.ContentHash)); string(got) != book.ID {
			t.Fatalf("content index = %q, want %q", got, book.ID)
		}
		if tx.Bucket(ProgressTimeIndex).Get(progressTimeIndexKey(progress)) == nil {
			t.Fatal("expected progress time index to be rebuilt")
		}
		version, err := strconv.Atoi(string(tx.Bucket(SystemMetaBucket).Get([]byte("schema_version"))))
		if err != nil || version <= 4 {
			t.Fatalf("schema version = %d, err = %v; want a newer version", version, err)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}

func TestRunMigrationsRejectsCorruptNegativeOrFutureSchemaVersion(t *testing.T) {
	for _, rawVersion := range []string{"corrupt", "-1", "9999"} {
		t.Run(rawVersion, func(t *testing.T) {
			dbPath := filepath.Join(t.TempDir(), "bad-schema-"+rawVersion+".db")
			rawDB, err := bbolt.Open(dbPath, 0600, nil)
			if err != nil {
				t.Fatal(err)
			}
			if err := rawDB.Update(func(tx *bbolt.Tx) error {
				metaB, err := tx.CreateBucketIfNotExists(SystemMetaBucket)
				if err != nil {
					return err
				}
				return metaB.Put([]byte("schema_version"), []byte(rawVersion))
			}); err != nil {
				rawDB.Close()
				t.Fatal(err)
			}
			if err := rawDB.Close(); err != nil {
				t.Fatal(err)
			}

			db, err := Open(dbPath)
			if db != nil {
				_ = db.Close()
			}
			if err == nil {
				t.Fatalf("expected Open to reject schema_version %q", rawVersion)
			}
		})
	}
}

func TestMigrateBookCategoriesNormalizesMultipleBooksOutsideCursor(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "categories.db")
	legacyDB, err := bbolt.Open(dbPath, 0600, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := legacyDB.Update(func(tx *bbolt.Tx) error {
		booksB, err := tx.CreateBucket(BooksBucket)
		if err != nil {
			return err
		}
		for i, cat := range []string{"  Sci-Fi ", "   ", "\tHistory\n"} {
			c := cat
			book := models.Book{ID: fmt.Sprintf("book-%d", i), Title: fmt.Sprintf("Book %d", i), Category: &c}
			data, err := book.MarshalDB()
			if err != nil {
				return err
			}
			if err := booksB.Put([]byte(book.ID), data); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		legacyDB.Close()
		t.Fatal(err)
	}

	if err := legacyDB.Update(migrateBookCategories); err != nil {
		legacyDB.Close()
		t.Fatal(err)
	}
	if err := legacyDB.View(func(tx *bbolt.Tx) error {
		booksB := tx.Bucket(BooksBucket)
		want := map[string]*string{
			"book-0": strPtr("Sci-Fi"),
			"book-1": nil,
			"book-2": strPtr("History"),
		}
		for id, expected := range want {
			var got models.Book
			if err := got.UnmarshalDB(booksB.Get([]byte(id))); err != nil {
				return err
			}
			if (got.Category == nil) != (expected == nil) || (got.Category != nil && *got.Category != *expected) {
				t.Fatalf("%s category = %v, want %v", id, got.Category, expected)
			}
		}
		return nil
	}); err != nil {
		legacyDB.Close()
		t.Fatal(err)
	}
	_ = legacyDB.Close()
}

func strPtr(s string) *string {
	return &s
}

func TestMigrationV12ToV14RebuildsStatusIndexAndImportDedup(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "legacy_v12.db")
	db, err := Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}

	fiction := "Fiction"
	scifi := "SciFi"
	base := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)

	seedBooks := []struct {
		book     models.Book
		progress *models.Progress
	}{
		{
			book: models.Book{
				ID: "unread-no-progress", UserID: PersonalLibrary, Title: "Alpha",
				Author: "Author A", Category: &fiction, Favorite: true, CreatedAt: base.Add(1 * time.Hour),
			},
		},
		{
			book: models.Book{
				ID: "unread-zero", UserID: PersonalLibrary, Title: "Beta",
				Author: "Author B", Category: &fiction, Favorite: false, CreatedAt: base.Add(2 * time.Hour),
			},
			progress: &models.Progress{
				BookID: "unread-zero", CFI: "cfi-0", Percentage: 0, UpdatedAt: base.Add(10 * time.Hour),
			},
		},
		{
			book: models.Book{
				ID: "reading-progress", UserID: PersonalLibrary, Title: "Gamma",
				Author: "Author C", Category: &fiction, Favorite: true, CreatedAt: base.Add(3 * time.Hour),
			},
			progress: &models.Progress{
				BookID: "reading-progress", CFI: "cfi-42", Percentage: 42, UpdatedAt: base.Add(11 * time.Hour),
			},
		},
		{
			book: models.Book{
				ID: "finished-progress", UserID: PersonalLibrary, Title: "Delta",
				Author: "Author D", Category: &scifi, Favorite: false, CreatedAt: base.Add(4 * time.Hour),
			},
			progress: &models.Progress{
				BookID: "finished-progress", CFI: "cfi-100", Percentage: 100, UpdatedAt: base.Add(12 * time.Hour),
			},
		},
		{
			book: models.Book{
				ID: "manual-finished-over-reading", UserID: PersonalLibrary, Title: "Epsilon",
				Author: "Author E", Category: &scifi, Favorite: true, ReadingStatus: ReadingStatusFinished,
				CreatedAt: base.Add(5 * time.Hour),
			},
			progress: &models.Progress{
				BookID: "manual-finished-over-reading", CFI: "cfi-25", Percentage: 25, UpdatedAt: base.Add(13 * time.Hour),
			},
		},
		{
			book: models.Book{
				ID: "manual-unread-over-finished", UserID: PersonalLibrary, Title: "Zeta",
				Author: "Author F", Category: &scifi, Favorite: false, ReadingStatus: ReadingStatusUnread,
				CreatedAt: base.Add(6 * time.Hour),
			},
			progress: &models.Progress{
				BookID: "manual-unread-over-finished", CFI: "cfi-100", Percentage: 100, UpdatedAt: base.Add(14 * time.Hour),
			},
		},
		{
			book: models.Book{
				ID: "manual-reading-no-progress", UserID: PersonalLibrary, Title: "Eta",
				Author: "Author G", Favorite: true, ReadingStatus: ReadingStatusReading,
				CreatedAt: base.Add(7 * time.Hour),
			},
		},
	}

	for _, item := range seedBooks {
		book := item.book
		if err := db.CreateBook(&book); err != nil {
			t.Fatal(err)
		}
		if item.progress != nil {
			p := *item.progress
			if err := db.CreateProgress(&p, PersonalLibrary); err != nil {
				t.Fatal(err)
			}
		}
	}

	// Downgrade DB to pre-v13 state by deleting the new buckets and setting schema_version=12.
	if err := db.Update(func(tx *bbolt.Tx) error {
		for _, bucket := range [][]byte{BookStatusSortIndex, ImportDedupBucket} {
			if err := tx.DeleteBucket(bucket); err != nil && err != bbolt.ErrBucketNotFound {
				return err
			}
		}
		return tx.Bucket(SystemMetaBucket).Put([]byte("schema_version"), []byte("12"))
	}); err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	// Re-open to trigger v13 + v14 migrations.
	db, err = Open(dbPath)
	if err != nil {
		t.Fatalf("Open pre-v13 db failed: %v", err)
	}
	defer db.Close()

	if err := db.View(func(tx *bbolt.Tx) error {
		ver := string(tx.Bucket(SystemMetaBucket).Get([]byte("schema_version")))
		if ver != "14" {
			t.Fatalf("schema_version = %q, want 14", ver)
		}
		statusB := tx.Bucket(BookStatusSortIndex)
		if statusB == nil {
			t.Fatal("BookStatusSortIndex bucket not created by migration")
		}
		if tx.Bucket(ImportDedupBucket) == nil {
			t.Fatal("ImportDedupBucket not created by migration")
		}
		if got := getStatusCount(statusB, bookFavoriteCountKey(PersonalLibrary)); got != 4 {
			t.Fatalf("favorite count = %d, want 4", got)
		}
		if got := getStatusCount(statusB, bookStatusCountKey(PersonalLibrary, ReadingStatusUnread)); got != 3 {
			t.Fatalf("unread count = %d, want 3", got)
		}
		if got := getStatusCount(statusB, bookStatusCountKey(PersonalLibrary, ReadingStatusReading)); got != 2 {
			t.Fatalf("reading count = %d, want 2", got)
		}
		if got := getStatusCount(statusB, bookStatusCountKey(PersonalLibrary, ReadingStatusFinished)); got != 2 {
			t.Fatalf("finished count = %d, want 2", got)
		}
		if got := getStatusCount(statusB, bookFavStatusCountKey(PersonalLibrary, ReadingStatusReading)); got != 2 {
			t.Fatalf("fav+reading count = %d, want 2", got)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}

	// Verify migrated queries across all filters and sort orders.
	checkIDs := func(name string, sortKey string, filter BookFilter, want []string) {
		t.Helper()
		books, _, err := db.ListBooksBySortedCursor(PersonalLibrary, "", 20, sortKey, filter)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		got := make([]string, len(books))
		for i, b := range books {
			got[i] = b.ID
		}
		if fmt.Sprint(got) != fmt.Sprint(want) {
			t.Fatalf("%s: got %v, want %v", name, got, want)
		}
	}

	checkIDs("favorite title", "title", BookFilter{Favorite: true},
		[]string{"unread-no-progress", "manual-finished-over-reading", "manual-reading-no-progress", "reading-progress"})
	checkIDs("unread title", "title", BookFilter{ReadingStatus: ReadingStatusUnread},
		[]string{"unread-no-progress", "unread-zero", "manual-unread-over-finished"})
	checkIDs("reading title", "title", BookFilter{ReadingStatus: ReadingStatusReading},
		[]string{"manual-reading-no-progress", "reading-progress"})
	checkIDs("finished title", "title", BookFilter{ReadingStatus: ReadingStatusFinished},
		[]string{"finished-progress", "manual-finished-over-reading"})
	checkIDs("fav+finished", "title", BookFilter{Favorite: true, ReadingStatus: ReadingStatusFinished},
		[]string{"manual-finished-over-reading"})
	checkIDs("fav+reading+fiction", "title", BookFilter{Favorite: true, ReadingStatus: ReadingStatusReading, Category: &fiction},
		[]string{"reading-progress"})
	empty := ""
	checkIDs("uncategorized+reading", "title", BookFilter{Category: &empty, ReadingStatus: ReadingStatusReading},
		[]string{"manual-reading-no-progress"})

	// Verify ImportDedupBucket persists across re-open.
	rec := ImportDedupRecord{
		Format: "epub", Size: 1234, ModTimeUnixNano: 5678, SourceHash: "src-1", ContentHash: "cnt-1",
	}
	if err := db.PutImportDedupRecord("/imports", "sub/a.epub", rec); err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	db, err = Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	gotRec, err := db.GetImportDedupRecord("/imports", "sub/a.epub")
	if err != nil || gotRec == nil || *gotRec != rec {
		t.Fatalf("persisted import record after reopen = %+v, %v", gotRec, err)
	}
}
