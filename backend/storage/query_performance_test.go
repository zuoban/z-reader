package storage

import (
	"encoding/json"
	"fmt"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"go.etcd.io/bbolt"

	"z-reader/backend/models"
)

func TestGetResumeBookUsesNewestUnfinishedProgress(t *testing.T) {
	db := openTestDB(t)
	start := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	entries := []struct {
		id, user string
		percent  float64
	}{
		{"first-pages", "u", 0.4},
		{"nearly-finished", "u", 99.6},
		{"finished", "u", 100},
		{"not-started", "u", 0},
		{"another-library", "v", 20},
	}
	for index, entry := range entries {
		book := &models.Book{ID: entry.id, UserID: entry.user, Filename: entry.id + ".epub"}
		if err := db.CreateBook(book); err != nil {
			t.Fatal(err)
		}
		progress := &models.Progress{
			BookID: book.ID, CFI: "saved-position", Percentage: entry.percent,
			UpdatedAt: start.Add(time.Duration(index) * time.Minute),
		}
		if err := db.CreateProgress(progress, entry.user); err != nil {
			t.Fatal(err)
		}
	}

	resume, err := db.GetResumeBook("u")
	if err != nil || resume == nil || resume.ID != "nearly-finished" ||
		resume.Title != "nearly-finished.epub" || resume.Percentage != 99.6 {
		t.Fatalf("resume = %+v, %v", resume, err)
	}
	if _, err := db.DeleteBook("nearly-finished", "u"); err != nil {
		t.Fatal(err)
	}
	resume, err = db.GetResumeBook("u")
	if err != nil || resume == nil || resume.ID != "first-pages" || resume.Percentage != 0.4 {
		t.Fatalf("resume after deletion = %+v, %v", resume, err)
	}
}

func TestUpdateBookKeepsPreviousPointerFields(t *testing.T) {
	db := openTestDB(t)
	oldCategory, newCategory := "旧书目", "新目录"
	oldReadAt := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	newReadAt := oldReadAt.Add(time.Hour)
	original := &models.Book{ID: "a", UserID: "u", Category: &oldCategory, LastReadAt: &oldReadAt}
	if err := db.CreateBook(original); err != nil {
		t.Fatal(err)
	}
	update := func(commit bool) {
		t.Helper()
		book, err := db.UpdateBook(original.ID, original.UserID, func(book *models.Book) bool {
			*book.Category = newCategory
			*book.LastReadAt = newReadAt
			return commit
		})
		wantCategory, wantReadAt := oldCategory, oldReadAt
		if commit {
			wantCategory, wantReadAt = newCategory, newReadAt
		}
		if err != nil || book == nil || book.Category == nil || *book.Category != wantCategory ||
			book.LastReadAt == nil || !book.LastReadAt.Equal(wantReadAt) {
			t.Errorf("update(commit=%t) returned %+v, %v", commit, book, err)
		}
	}
	update(false)
	update(true)

	updated := *original
	updated.Category, updated.LastReadAt = &newCategory, &newReadAt
	books, _, err := db.SearchBooks(original.UserID, newCategory, "", 10, "recent_read")
	if err != nil || len(books) != 1 || books[0].ID != original.ID {
		t.Errorf("search after update returned %+v, %v", books, err)
	}

	summary, err := db.GetBookLibrarySummary(original.UserID)
	if err != nil || summary.Total != 1 || len(summary.Categories) != 1 || summary.Categories[newCategory] != 1 {
		t.Errorf("summary after update = %+v, %v", summary, err)
	}
	if err := db.View(func(tx *bbolt.Tx) error {
		for _, entry := range []struct{ bucket, key []byte }{
			{BookSortIndex, bookSortIndexKey(original, "recent_read")},
			{BookCategorySortIndex, bookCategorySortIndexKey(original, "recent_read")},
			{BookSearchGramIndex, []byte("u\x00旧书\x00a")},
			{BookSearchGramCounts, []byte("u\x00旧书\x00")},
		} {
			if tx.Bucket(entry.bucket).Get(entry.key) != nil {
				t.Errorf("old index entry survived in %s: %q", entry.bucket, entry.key)
			}
		}
		if string(tx.Bucket(BookSortIndex).Get(bookSortIndexKey(&updated, "recent_read"))) != original.ID ||
			string(tx.Bucket(BookCategorySortIndex).Get(bookCategorySortIndexKey(&updated, "recent_read"))) != original.ID {
			t.Error("new recent-read index entries are missing")
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}

func TestCoverUpdateRepairsSortIndexes(t *testing.T) {
	db := openTestDB(t)
	category := "科幻"
	book := &models.Book{ID: "a", UserID: "u", Title: "三体", Category: &category}
	if err := db.CreateBook(book); err != nil {
		t.Fatal(err)
	}
	titleKey := bookSortIndexKey(book, "title")
	categoryKey := bookCategorySortIndexKey(book, "title")
	if err := db.Update(func(tx *bbolt.Tx) error {
		if err := tx.Bucket(BookSortIndex).Delete(titleKey); err != nil {
			return err
		}
		return tx.Bucket(BookCategorySortIndex).Put(categoryKey, []byte("wrong"))
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := db.UpdateBook(book.ID, book.UserID, func(book *models.Book) bool {
		book.CoverPath = "cover.png"
		return true
	}); err != nil {
		t.Fatal(err)
	}
	if err := db.View(func(tx *bbolt.Tx) error {
		if string(tx.Bucket(BookSortIndex).Get(titleKey)) != book.ID ||
			string(tx.Bucket(BookCategorySortIndex).Get(categoryKey)) != book.ID {
			t.Error("cover update did not repair sort indexes")
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}

func TestCoverUpdateRepairsContentIndexes(t *testing.T) {
	t.Run("hashed", func(t *testing.T) {
		db := openTestDB(t)
		book := &models.Book{ID: "a", UserID: "u", Title: "三体", ContentHash: "hash-a"}
		if err := db.CreateBook(book); err != nil {
			t.Fatal(err)
		}
		canonicalKey := bookContentIndexKey(book.UserID, book.ContentHash)
		membershipKey := bookContentMembershipKey(book)
		missingKey := bookSearchIndexKey(book.UserID, book.ID)
		if err := db.Update(func(tx *bbolt.Tx) error {
			if err := tx.Bucket(BookContentIndex).Delete(canonicalKey); err != nil {
				return err
			}
			if err := tx.Bucket(BookContentIndex).Put(membershipKey, []byte("wrong")); err != nil {
				return err
			}
			return tx.Bucket(BookMissingHashIndex).Put(missingKey, []byte(book.ID))
		}); err != nil {
			t.Fatal(err)
		}
		if _, err := db.UpdateBook(book.ID, book.UserID, func(book *models.Book) bool {
			book.CoverPath = "cover.png"
			return true
		}); err != nil {
			t.Fatal(err)
		}
		if err := db.View(func(tx *bbolt.Tx) error {
			if string(tx.Bucket(BookContentIndex).Get(canonicalKey)) != book.ID ||
				string(tx.Bucket(BookContentIndex).Get(membershipKey)) != book.ID ||
				tx.Bucket(BookMissingHashIndex).Get(missingKey) != nil {
				t.Error("cover update did not repair hashed content indexes")
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}
	})

	t.Run("unhashed", func(t *testing.T) {
		db := openTestDB(t)
		book := &models.Book{ID: "a", UserID: "u", Title: "三体"}
		if err := db.CreateBook(book); err != nil {
			t.Fatal(err)
		}
		missingKey := bookSearchIndexKey(book.UserID, book.ID)
		if err := db.Update(func(tx *bbolt.Tx) error {
			return tx.Bucket(BookMissingHashIndex).Put(missingKey, []byte("wrong"))
		}); err != nil {
			t.Fatal(err)
		}
		if _, err := db.UpdateBook(book.ID, book.UserID, func(book *models.Book) bool {
			book.CoverPath = "cover.png"
			return true
		}); err != nil {
			t.Fatal(err)
		}
		if err := db.View(func(tx *bbolt.Tx) error {
			if string(tx.Bucket(BookMissingHashIndex).Get(missingKey)) != book.ID {
				t.Error("cover update did not repair missing-hash index")
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}
	})

	t.Run("duplicate_keeps_canonical", func(t *testing.T) {
		db := openTestDB(t)
		snapshots := []models.Book{
			{ID: "a", UserID: "u", Filename: "a.epub"},
			{ID: "b", UserID: "u", Filename: "b.epub"},
		}
		for i := range snapshots {
			if err := db.CreateBook(&snapshots[i]); err != nil {
				t.Fatal(err)
			}
			snapshots[i].ContentHash = "same-hash"
		}
		if err := db.BackfillBookContentHashes(snapshots); err != nil {
			t.Fatal(err)
		}
		for _, id := range []string{"a", "b"} {
			if _, err := db.UpdateBook(id, "u", func(book *models.Book) bool {
				book.CoverPath = "cover-" + id + ".png"
				return true
			}); err != nil {
				t.Fatal(err)
			}
		}
		got, err := db.FindBookByContentHash("u", "same-hash")
		if err != nil || got == nil || got.ID != "a" {
			t.Fatalf("canonical duplicate after cover update = %+v, %v", got, err)
		}
		if _, err := db.DeleteBook("a", "u"); err != nil {
			t.Fatal(err)
		}
		remaining, err := db.FindBookByContentHash("u", "same-hash")
		if err != nil || remaining == nil || remaining.ID != "b" {
			t.Fatalf("promoted duplicate after deletion = %+v, %v", remaining, err)
		}
	})

	t.Run("hash_change", func(t *testing.T) {
		db := openTestDB(t)
		book := &models.Book{ID: "a", UserID: "u", Title: "三体", ContentHash: "old-hash"}
		if err := db.CreateBook(book); err != nil {
			t.Fatal(err)
		}
		oldMembership := bookContentMembershipKey(book)
		if _, err := db.UpdateBook(book.ID, book.UserID, func(book *models.Book) bool {
			book.ContentHash = "new-hash"
			return true
		}); err != nil {
			t.Fatal(err)
		}
		if got, err := db.FindBookByContentHash("u", "old-hash"); err != nil || got != nil {
			t.Fatalf("old hash still indexed: %+v, %v", got, err)
		}
		if err := db.View(func(tx *bbolt.Tx) error {
			if tx.Bucket(BookContentIndex).Get(oldMembership) != nil {
				t.Error("old membership key was not removed")
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}
		if got, err := db.FindBookByContentHash("u", "new-hash"); err != nil || got == nil || got.ID != "a" {
			t.Fatalf("new hash lookup = %+v, %v", got, err)
		}
		if _, err := db.UpdateBook(book.ID, book.UserID, func(book *models.Book) bool {
			book.ContentHash = ""
			return true
		}); err != nil {
			t.Fatal(err)
		}
		missingKey := bookSearchIndexKey(book.UserID, book.ID)
		if err := db.View(func(tx *bbolt.Tx) error {
			if string(tx.Bucket(BookMissingHashIndex).Get(missingKey)) != book.ID {
				t.Error("cleared hash was not tracked in missing-hash index")
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}
	})
}

func TestCategoryMutationUpdatesSummaryAndSearch(t *testing.T) {
	db := openTestDB(t)
	oldCategory, newCategory := "Old unique category", "New distinct category"
	book := &models.Book{ID: "a", UserID: "u", Title: "Reading", Category: &oldCategory}
	if err := db.CreateBook(book); err != nil {
		t.Fatal(err)
	}
	// Simulate a missing posting with a consistent count for a retained gram.
	if err := db.Update(func(tx *bbolt.Tx) error {
		key := appendBookSearchGramIndexKey(nil, book.UserID, "re", book.ID)
		if err := tx.Bucket(BookSearchGramIndex).Delete(key); err != nil {
			return err
		}
		return adjustBookSearchGramCount(tx, bookSearchGramIndexPrefix(book.UserID, "re"), -1)
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := db.UpdateBooksCategory([]string{"a"}, "u", &newCategory); err != nil {
		t.Fatal(err)
	}
	if err := db.View(func(tx *bbolt.Tx) error {
		postings, counts := tx.Bucket(BookSearchGramIndex), tx.Bucket(BookSearchGramCounts)
		for gram, want := range map[string]int{"re": 1, "ad": 1, "g ": 1, "ol": 0, "ne": 1} {
			key := appendBookSearchGramIndexKey(nil, book.UserID, gram, book.ID)
			count := bookSearchGramCount(counts, bookSearchGramIndexPrefix(book.UserID, gram))
			if exists := postings.Get(key) != nil; exists != (want > 0) || count != want {
				t.Errorf("gram %q posting = %t, count = %d, want count %d", gram, exists, count, want)
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	summary, err := db.GetBookLibrarySummary("u")
	if err != nil || summary.Categories[newCategory] != 1 || summary.Categories[oldCategory] != 0 {
		t.Fatalf("summary = %+v, %v", summary, err)
	}
	books, _, err := db.SearchBooks("u", newCategory, "", 10, "title")
	if err != nil || len(books) != 1 {
		t.Fatalf("new category search = %+v, %v", books, err)
	}
	if _, err := db.UpdateBooksCategory([]string{"a"}, "u", nil); err != nil {
		t.Fatal(err)
	}
	summary, err = db.GetBookLibrarySummary("u")
	if err != nil || summary.Uncategorized != 1 || len(summary.Categories) != 0 {
		t.Fatalf("uncategorized summary = %+v, %v", summary, err)
	}
}

func TestBatchCategoryUpdateCountsEachBookOnce(t *testing.T) {
	db := openTestDB(t)
	source, destination := "Source", "Destination"
	for _, book := range []models.Book{
		{ID: "a", UserID: "u", Category: &source},
		{ID: "b", UserID: "u"},
		{ID: "c", UserID: "u", Category: &destination},
		{ID: "d", UserID: "other", Category: &source},
	} {
		if err := db.CreateBook(&book); err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Update(func(tx *bbolt.Tx) error {
		book := &models.Book{ID: "a", UserID: "u"}
		bucket := tx.Bucket(BookSortIndex)
		if err := bucket.Delete(bookSortIndexKey(book, "title")); err != nil {
			return err
		}
		return bucket.Put(bookSortIndexKey(book, "author"), []byte("d"))
	}); err != nil {
		t.Fatal(err)
	}
	books, err := db.UpdateBooksCategory([]string{"b", "a", "b", "", "c"}, "u", &destination)
	if err != nil || len(books) != 3 || books[0].ID != "b" || books[1].ID != "a" || books[2].ID != "c" {
		t.Fatalf("updated books = %+v, err = %v", books, err)
	}
	summary, err := db.GetBookLibrarySummary("u")
	if err != nil || summary.Total != 3 || summary.Uncategorized != 0 ||
		len(summary.Categories) != 1 || summary.Categories[destination] != 3 {
		t.Fatalf("updated summary = %+v, err = %v", summary, err)
	}
	other, err := db.GetBookLibrarySummary("other")
	if err != nil || other.Total != 1 || other.Categories[source] != 1 {
		t.Fatalf("other summary = %+v, err = %v", other, err)
	}
	if err := db.View(func(tx *bbolt.Tx) error {
		allBooks, byCategory := tx.Bucket(BookSortIndex), tx.Bucket(BookCategorySortIndex)
		for _, sortKey := range supportedBookSorts {
			for i := range books {
				book := &books[i]
				if got := string(allBooks.Get(bookSortIndexKey(book, sortKey))); got != book.ID {
					t.Errorf("all-books %s index has %q, want %q", sortKey, got, book.ID)
				}
				if got := string(byCategory.Get(bookCategorySortIndexKey(book, sortKey))); got != book.ID {
					t.Errorf("destination %s index has %q, want %q", sortKey, got, book.ID)
				}
			}
			for i, oldCategory := range []string{"", source} {
				previous := books[i]
				previous.Category = &oldCategory
				if byCategory.Get(bookCategorySortIndexKey(&previous, sortKey)) != nil {
					t.Errorf("old %s index entry for %q still exists", sortKey, previous.ID)
				}
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}

func TestBatchDeleteUpdatesSummaryOnlyOnCommit(t *testing.T) {
	db := openTestDB(t)
	source, remaining := "Source", "Remaining"
	for _, book := range []models.Book{
		{ID: "a", UserID: "u", Category: &source},
		{ID: "b", UserID: "u"},
		{ID: "c", UserID: "u", Category: &remaining},
		{ID: "d", UserID: "other", Category: &source},
	} {
		if err := db.CreateBook(&book); err != nil {
			t.Fatal(err)
		}
	}

	if _, err := db.DeleteBooksData([]string{"a", "d"}, "u"); err != ErrNotFound {
		t.Fatalf("cross-owner deletion error = %v, want ErrNotFound", err)
	}
	book, err := db.GetBookForUser("a", "u")
	if err != nil || book == nil {
		t.Fatalf("book disappeared after rollback: %+v, %v", book, err)
	}
	summary, err := db.GetBookLibrarySummary("u")
	if err != nil || summary.Total != 3 || summary.Uncategorized != 1 ||
		len(summary.Categories) != 2 || summary.Categories[source] != 1 || summary.Categories[remaining] != 1 {
		t.Fatalf("summary after rollback = %+v, err = %v", summary, err)
	}

	books, err := db.DeleteBooksData([]string{"b", "a", "b", ""}, "u")
	if err != nil || len(books) != 2 || books[0].ID != "b" || books[1].ID != "a" {
		t.Fatalf("deleted books = %+v, err = %v", books, err)
	}
	summary, err = db.GetBookLibrarySummary("u")
	if err != nil || summary.Total != 1 || summary.Uncategorized != 0 ||
		len(summary.Categories) != 1 || summary.Categories[remaining] != 1 {
		t.Fatalf("summary after deletion = %+v, err = %v", summary, err)
	}
	other, err := db.GetBookLibrarySummary("other")
	if err != nil || other.Total != 1 || other.Categories[source] != 1 {
		t.Fatalf("other summary = %+v, err = %v", other, err)
	}
}

func TestUpdateBookKeepsSearchConsistent(t *testing.T) {
	db := openTestDB(t)
	book := &models.Book{ID: "book", UserID: "reader", Title: "古典 Art", Author: "Alice"}
	if err := db.CreateBook(book); err != nil {
		t.Fatal(err)
	}
	if err := db.CreateBook(&models.Book{ID: "other", UserID: "reader", Author: "Alice"}); err != nil {
		t.Fatal(err)
	}
	assertMatches := func(query string, want bool) {
		t.Helper()
		books, _, err := db.SearchBooks(book.UserID, query, "", 10, "title")
		if err != nil || len(books) > 1 || (len(books) == 1) != want {
			t.Fatalf("query %q: got %d matches, want match %t, err %v", query, len(books), want, err)
		}
		if want && (books[0].ID != book.ID || books[0].CoverPath != "cover.png") {
			t.Fatalf("query %q returned %+v", query, books[0])
		}
	}
	if _, err := db.UpdateBook(book.ID, book.UserID, func(book *models.Book) bool {
		book.CoverPath = "cover.png"
		return true
	}); err != nil {
		t.Fatal(err)
	}
	assertMatches("古典 art", true)

	if _, err := db.UpdateBook(book.ID, book.UserID, func(book *models.Book) bool {
		book.Title = "当代 Design"
		return true
	}); err != nil {
		t.Fatal(err)
	}
	assertMatches("古典 art", false)
	assertMatches("当代 design", true)
	if err := db.View(func(tx *bbolt.Tx) error {
		text := tx.Bucket(BookSearchIndex).Get([]byte("reader\x00book"))
		if string(text) != "当代 design alice" {
			t.Errorf("stored search text = %q, want 当代 design alice", text)
		}
		postings := tx.Bucket(BookSearchGramIndex)
		counts := tx.Bucket(BookSearchGramCounts)
		if postings.Get([]byte("reader\x00古典\x00book")) != nil || counts.Get([]byte("reader\x00古典\x00")) != nil {
			t.Error("old title posting or count survived the update")
		}
		if postings.Get([]byte("reader\x00当代\x00book")) == nil ||
			string(counts.Get([]byte("reader\x00当代\x00"))) != "\x00\x00\x00\x00\x00\x00\x00\x01" {
			t.Error("new title posting or count is incorrect")
		}
		if postings.Get([]byte("reader\x00al\x00book")) == nil ||
			postings.Get([]byte("reader\x00al\x00other")) == nil ||
			bookSearchGramCount(counts, []byte("reader\x00al\x00")) != 2 {
			t.Error("shared author postings or count changed during the title update")
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}

func TestBroadSearchStopsBeforeDeserializingLaterPages(t *testing.T) {
	db := openTestDB(t)
	for i := 0; i < 80; i++ {
		if err := db.CreateBook(&models.Book{ID: fmt.Sprintf("b%03d", i), UserID: "u", Title: fmt.Sprintf("Common title %03d", i), CreatedAt: time.Now()}); err != nil {
			t.Fatal(err)
		}
	}
	// A damaged record beyond the requested page must not break an earlier page.
	if err := db.Update(func(tx *bbolt.Tx) error { return tx.Bucket(BooksBucket).Put([]byte("b079"), []byte("invalid")) }); err != nil {
		t.Fatal(err)
	}
	for _, q := range []string{"Common", "o"} {
		books, cursor, err := db.SearchBooks("u", q, "", 10, "title")
		if err != nil || len(books) != 10 || books[9].ID != "b009" || cursor == "" {
			t.Fatalf("query %q page = %d, %q, %v", q, len(books), cursor, err)
		}
	}
}

func TestSearchBooksReturnsEmptySliceWithoutMatches(t *testing.T) {
	db := openTestDB(t)
	if err := db.CreateBook(&models.Book{ID: "a", UserID: "u", Title: "ab bc"}); err != nil {
		t.Fatal(err)
	}
	for _, query := range []string{"absent", "星", "abc"} {
		books, cursor, err := db.SearchBooks("u", query, "", 50, "title")
		if err != nil || books == nil || len(books) != 0 || cursor != "" {
			t.Errorf("query %q = %#v, %q, %v; want an empty page", query, books, cursor, err)
		}
	}
}

func TestSelectiveSearchKeepsBestMatchesAcrossCandidateBatches(t *testing.T) {
	db := openTestDB(t)
	// The gram index yields IDs in ascending order, while titles sort in reverse.
	for i := range 9 {
		book := &models.Book{
			ID:     fmt.Sprintf("b%d", i),
			UserID: "u",
			Title:  fmt.Sprintf("Needle %d", 9-i),
		}
		if err := db.CreateBook(book); err != nil {
			t.Fatal(err)
		}
	}

	var cursor string
	for _, page := range []struct {
		ids  []string
		more bool
	}{
		{[]string{"b8", "b7"}, true},
		{[]string{"b6", "b5"}, true},
		{[]string{"b4", "b3"}, true},
		{[]string{"b2", "b1"}, true},
		{[]string{"b0"}, false},
	} {
		books, next, err := db.SearchBooks("u", "Needle", cursor, 2, "title")
		if err != nil {
			t.Fatal(err)
		}
		ids := make([]string, len(books))
		for i := range books {
			ids[i] = books[i].ID
		}
		if !slices.Equal(ids, page.ids) || (next != "") != page.more {
			t.Fatalf("page after %q = %v, next cursor = %q; want %v, more %t", cursor, ids, next, page.ids, page.more)
		}
		cursor = next
	}
}

func TestShelfCursorSurvivesAnchorChanges(t *testing.T) {
	for _, query := range []string{"", "m", "match"} {
		for _, change := range []string{"delete", "recategorize", "read"} {
			t.Run(query+"/"+change, func(t *testing.T) {
				db := openTestDB(t)
				category := "fiction"
				for i, id := range []string{"a", "b", "c", "d"} {
					book := &models.Book{ID: id, UserID: "u", Title: "match", Category: &category,
						CreatedAt: time.Unix(int64(4-i), 0)}
					if err := db.CreateBook(book); err != nil {
						t.Fatal(err)
					}
				}
				list := func(cursor string) ([]models.Book, string, error) {
					if query == "" {
						return db.ListBooksBySortedCursor("u", cursor, 2, "recent_read", BookFilter{Category: &category})
					}
					return db.SearchBooks("u", query, cursor, 2, "recent_read", BookFilter{Category: &category})
				}
				books, cursor, err := list("")
				if err != nil || len(books) != 2 || books[1].ID != "b" || cursor == "" {
					t.Fatalf("unexpected first page: %v, %q, %v", books, cursor, err)
				}
				if change == "delete" {
					_, err = db.DeleteBook("b", "u")
				} else {
					_, err = db.UpdateBook("b", "u", func(book *models.Book) bool {
						if change == "recategorize" {
							book.Category = nil
						} else {
							now := time.Unix(5, 0)
							book.LastReadAt = &now
						}
						return true
					})
				}
				if err != nil {
					t.Fatal(err)
				}
				books, next, err := list(cursor)
				if err != nil || len(books) != 2 || books[0].ID != "c" || books[1].ID != "d" || next != "" {
					t.Fatalf("unexpected continuation: %v, %q, %v", books, next, err)
				}
			})
		}
	}
}

func TestSelectiveSearchUsesShelfOrderForEverySort(t *testing.T) {
	db := openTestDB(t)
	category, uncategorized := "阅读 / 科幻", ""
	created := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	lastRead := created.Add(time.Hour)
	for _, book := range []models.Book{
		{ID: "a", Title: " Needle 三体 ", Author: "Äda", Category: &category, CreatedAt: created},
		{ID: "b", Title: "needle 三体", Author: "äda", Category: &category, CreatedAt: created},
		{ID: "c", Title: "Needle Alpha", Author: "Zoe", Category: &category, LastReadAt: &lastRead},
		{ID: "d", Title: "Needle Beta", Author: "Ada", LastReadAt: &lastRead},
		{ID: "e", Title: "Needle Alpha", CreatedAt: created},
	} {
		book.UserID = "u"
		if err := db.CreateBook(&book); err != nil {
			t.Fatal(err)
		}
	}

	for _, sortKey := range supportedBookSorts {
		for _, filter := range []*string{nil, &category, &uncategorized} {
			cursor := ""
			for range 5 {
				want, next, err := db.ListBooksBySortedCursor("u", cursor, 2, sortKey, BookFilter{Category: filter})
				if err != nil {
					t.Fatal(err)
				}
				got, gotNext, err := db.SearchBooks("u", "needle", cursor, 2, sortKey, BookFilter{Category: filter})
				if err != nil || gotNext != next || !slices.EqualFunc(got, want, func(a, b models.Book) bool {
					return a.ID == b.ID
				}) {
					t.Fatalf("sort %q cursor %q: search = %+v, %q, %v; shelf = %+v, %q", sortKey, cursor, got, gotNext, err, want, next)
				}
				if next == "" {
					break
				}
				cursor = next
			}
		}
	}
}

func TestMissingHashIndexTracksOnlyUnhashedBooks(t *testing.T) {
	db := openTestDB(t)
	book := &models.Book{ID: "legacy", UserID: "u", Title: "Legacy"}
	if err := db.CreateBook(book); err != nil {
		t.Fatal(err)
	}
	assertEntry := func(want bool) {
		t.Helper()
		if err := db.View(func(tx *bbolt.Tx) error {
			b := tx.Bucket([]byte("book_missing_hash_index"))
			if b == nil {
				t.Fatal("missing durable hash backlog index")
			}
			got := b.Get([]byte("u\x00legacy")) != nil
			if got != want {
				t.Fatalf("pending hash = %v, want %v", got, want)
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}
	}
	assertEntry(true)
	if _, err := db.UpdateBook(book.ID, book.UserID, func(book *models.Book) bool {
		book.ContentHash = "hashed"
		return true
	}); err != nil {
		t.Fatal(err)
	}
	assertEntry(false)
}

func TestCategoryIndexesFollowOwnershipDeleteAndProgress(t *testing.T) {
	db := openTestDB(t)
	category := "Fiction"
	created := time.Now().UTC()
	for _, book := range []models.Book{
		{ID: "a", UserID: "u", Title: "Alpha", Category: &category, CreatedAt: created},
		{ID: "b", UserID: "u", Title: "Beta", Category: &category, CreatedAt: created.Add(time.Hour)},
	} {
		if err := db.CreateBook(&book); err != nil {
			t.Fatal(err)
		}
	}
	if err := db.SaveProgressIfCurrent(&models.Progress{BookID: "a", UpdatedAt: created.Add(2 * time.Hour)}, "u", nil); err != nil {
		t.Fatal(err)
	}
	books, _, err := db.ListBooksBySortedCursor("u", "", 10, "recent_read", BookFilter{Category: &category})
	if err != nil || len(books) != 2 || books[0].ID != "a" {
		t.Fatalf("recent category page = %+v, %v", books, err)
	}
	if err := transferBookForTest(db, "a", "u", "v"); err != nil {
		t.Fatal(err)
	}
	books, _, err = db.SearchBooks("u", "Alpha", "", 10, "title", BookFilter{Category: &category})
	if err != nil || len(books) != 0 {
		t.Fatalf("old owner results = %+v, %v", books, err)
	}
	books, _, err = db.SearchBooks("v", "Alpha", "", 10, "title", BookFilter{Category: &category})
	if err != nil || len(books) != 1 {
		t.Fatalf("new owner results = %+v, %v", books, err)
	}
	if _, err := db.DeleteBook("a", "v"); err != nil {
		t.Fatal(err)
	}
	books, _, err = db.SearchBooks("v", "Alpha", "", 10, "title", BookFilter{Category: &category})
	if err != nil || len(books) != 0 {
		t.Fatalf("deleted user results = %+v, %v", books, err)
	}
	summary, err := db.GetBookLibrarySummary("v")
	if err != nil || summary.Total != 0 {
		t.Fatalf("deleted user summary = %+v, %v", summary, err)
	}
}

// transferBookForTest exercises the legacy ownership change without exposing
// it through UpdateBook, which only permits edits within the current owner.
func transferBookForTest(db *DB, id, from, to string) error {
	return db.Update(func(tx *bbolt.Tx) error {
		previous, err := getOwnedBookInTx(tx, id, from)
		if err != nil {
			return err
		}
		updated := *previous
		updated.UserID = to
		return saveBookInTx(tx, &updated, previous)
	})
}

func TestMissingHashBacklogSurvivesReopenAndPages(t *testing.T) {
	path := filepath.Join(t.TempDir(), "restart.db")
	db, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 35; i++ {
		if err := db.CreateBook(&models.Book{ID: fmt.Sprintf("a%02d", i), UserID: "u", Filename: "legacy.epub"}); err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	db, err = Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	owner := "u"
	cursor := ""
	total := 0
	for {
		books, next, err := db.ListBooksMissingHash(&owner, cursor, 16)
		if err != nil || len(books) > 16 {
			t.Fatalf("backlog page = %d, %v", len(books), err)
		}
		for i := range books {
			books[i].ContentHash = "hash-" + books[i].ID
		}
		if err := db.BackfillBookContentHashes(books); err != nil {
			t.Fatal(err)
		}
		total += len(books)
		if next == "" {
			break
		}
		cursor = next
	}
	if total != 35 {
		t.Fatalf("backfilled %d books, want 35", total)
	}
	books, _, err := db.ListBooksMissingHash(&owner, "", 1)
	if err != nil || len(books) != 0 {
		t.Fatalf("remaining backlog = %+v, %v", books, err)
	}
}

func TestBackfillDoesNotOverwriteConcurrentMetadata(t *testing.T) {
	db := openTestDB(t)
	book := &models.Book{ID: "a", UserID: "u", Title: "Original", Filename: "a.epub"}
	if err := db.CreateBook(book); err != nil {
		t.Fatal(err)
	}
	const editedTitle = "Edited while hashing"
	if _, err := db.UpdateBook(book.ID, book.UserID, func(book *models.Book) bool {
		book.Title = editedTitle
		return true
	}); err != nil {
		t.Fatal(err)
	}
	book.ContentHash = "hash"
	if err := db.BackfillBookContentHashes([]models.Book{*book}); err != nil {
		t.Fatal(err)
	}
	got, err := db.GetBookForUser(book.ID, book.UserID)
	if err != nil || got == nil || got.Title != editedTitle || got.ContentHash != "hash" {
		t.Fatalf("backfilled book = %+v, %v", got, err)
	}
}

func TestMigrationTenRebuildsCategoryCountsAndMissingHashIndexes(t *testing.T) {
	path := filepath.Join(t.TempDir(), "migration.db")
	db, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	category := "Fiction"
	book := &models.Book{ID: "legacy", UserID: "u", Title: "Migration title", Category: &category}
	if err := db.CreateBook(book); err != nil {
		t.Fatal(err)
	}
	if err := db.Update(func(tx *bbolt.Tx) error {
		for _, name := range [][]byte{BookCategorySortIndex, BookSearchGramCounts, BookMissingHashIndex} {
			if err := tx.DeleteBucket(name); err != nil {
				return err
			}
		}
		return tx.Bucket(SystemMetaBucket).Put([]byte("schema_version"), []byte("9"))
	}); err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	db, err = Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	books, _, err := db.ListBooksBySortedCursor(PersonalLibrary, "", 10, "title", BookFilter{Category: &category})
	if err != nil || len(books) != 1 {
		t.Fatalf("migrated category page = %+v, %v", books, err)
	}
	books, _, err = db.SearchBooks(PersonalLibrary, "Migration", "", 10, "title", BookFilter{Category: &category})
	if err != nil || len(books) != 1 {
		t.Fatalf("migrated search = %+v, %v", books, err)
	}
	owner := PersonalLibrary
	books, _, err = db.ListBooksMissingHash(&owner, "", 10)
	if err != nil || len(books) != 1 {
		t.Fatalf("migrated hash backlog = %+v, %v", books, err)
	}
}

func TestHashBatchRollsBackAllUpdatesOnStoredRecordError(t *testing.T) {
	db := openTestDB(t)
	for _, id := range []string{"a", "b"} {
		if err := db.CreateBook(&models.Book{ID: id, UserID: "u", Filename: id + ".epub"}); err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Update(func(tx *bbolt.Tx) error { return tx.Bucket(BooksBucket).Put([]byte("b"), []byte("invalid")) }); err != nil {
		t.Fatal(err)
	}
	err := db.BackfillBookContentHashes([]models.Book{
		{ID: "a", UserID: "u", Filename: "a.epub", ContentHash: "hash-a"},
		{ID: "b", UserID: "u", Filename: "b.epub", ContentHash: "hash-b"},
	})
	if err == nil {
		t.Fatal("expected invalid stored record to reject hash batch")
	}
	book, err := db.GetBookForUser("a", "u")
	if err != nil || book == nil || book.ContentHash != "" {
		t.Fatalf("partial hash update escaped rollback: %+v, %v", book, err)
	}
}

func TestLegacyDuplicateHashSurvivesDeletingIndexedCopy(t *testing.T) {
	db := openTestDB(t)
	snapshots := []models.Book{
		{ID: "a", UserID: "u", Filename: "a.epub"},
		{ID: "b", UserID: "u", Filename: "b.epub"},
	}
	for i := range snapshots {
		if err := db.CreateBook(&snapshots[i]); err != nil {
			t.Fatal(err)
		}
		snapshots[i].ContentHash = "same-content"
	}
	if err := db.BackfillBookContentHashes(snapshots); err != nil {
		t.Fatal(err)
	}
	indexed, err := db.FindBookByContentHash("u", "same-content")
	if err != nil || indexed == nil {
		t.Fatalf("initial duplicate = %+v, %v", indexed, err)
	}
	if _, err := db.DeleteBook(indexed.ID, "u"); err != nil {
		t.Fatal(err)
	}
	remaining, err := db.FindBookByContentHash("u", "same-content")
	if err != nil || remaining == nil || remaining.ID == indexed.ID {
		t.Fatalf("remaining legacy duplicate = %+v, %v", remaining, err)
	}
	if err := db.CreateBook(&models.Book{ID: "c", UserID: "u", ContentHash: "same-content"}); err != ErrDuplicateBookContent {
		t.Fatalf("new duplicate after deletion = %v", err)
	}
}

func TestMigrationTenRollsBackIndexesAndVersionOnInvalidRecord(t *testing.T) {
	path := filepath.Join(t.TempDir(), "rollback.db")
	db, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Update(func(tx *bbolt.Tx) error {
		for _, name := range [][]byte{BookCategorySortIndex, BookSearchGramCounts, BookMissingHashIndex} {
			if err := tx.DeleteBucket(name); err != nil {
				return err
			}
		}
		if err := tx.Bucket(BookSortIndex).Put([]byte("rollback-marker"), []byte("kept")); err != nil {
			return err
		}
		if err := tx.Bucket(BooksBucket).Put([]byte("invalid"), []byte("invalid")); err != nil {
			return err
		}
		return tx.Bucket(SystemMetaBucket).Put([]byte("schema_version"), []byte("9"))
	}); err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	migrated, err := Open(path)
	if err == nil {
		migrated.Close()
		t.Fatal("expected migration failure")
	}
	raw, err := bbolt.Open(path, 0600, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer raw.Close()
	if err := raw.View(func(tx *bbolt.Tx) error {
		if version := string(tx.Bucket(SystemMetaBucket).Get([]byte("schema_version"))); version != "9" {
			t.Fatalf("partial schema version persisted: %s", version)
		}
		for _, name := range [][]byte{BookCategorySortIndex, BookSearchGramCounts, BookMissingHashIndex} {
			if tx.Bucket(name) != nil {
				t.Fatalf("partially created bucket persisted: %s", name)
			}
		}
		if marker := string(tx.Bucket(BookSortIndex).Get([]byte("rollback-marker"))); marker != "kept" {
			t.Fatalf("original index changed: %q", marker)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}

func TestContentHashBackfillAndDeletionAreOwnerIsolated(t *testing.T) {
	db := openTestDB(t)
	books := []models.Book{
		{ID: "a", UserID: "u", Filename: "a.epub"},
		{ID: "b", UserID: "v", Filename: "b.epub"},
	}
	for i := range books {
		if err := db.CreateBook(&books[i]); err != nil {
			t.Fatal(err)
		}
		books[i].ContentHash = "shared-hash"
	}
	if err := db.BackfillBookContentHashes(books); err != nil {
		t.Fatal(err)
	}
	if _, err := db.DeleteBook("a", "u"); err != nil {
		t.Fatal(err)
	}
	got, err := db.FindBookByContentHash("u", "shared-hash")
	if err != nil || got != nil {
		t.Fatalf("deleted owner's content = %+v, %v", got, err)
	}
	got, err = db.FindBookByContentHash("v", "shared-hash")
	if err != nil || got == nil || got.ID != "b" {
		t.Fatalf("other owner's content = %+v, %v", got, err)
	}
}

func TestRenameCategoryRollsBackAllBooksOnRecordError(t *testing.T) {
	db := openTestDB(t)
	source, destination := "Source", "Destination"
	for _, id := range []string{"a", "b"} {
		if err := db.CreateBook(&models.Book{ID: id, UserID: "u", Title: id, Category: &source, ContentHash: id}); err != nil {
			t.Fatal(err)
		}
	}
	if err := db.Update(func(tx *bbolt.Tx) error { return tx.Bucket(BooksBucket).Put([]byte("b"), []byte("invalid")) }); err != nil {
		t.Fatal(err)
	}
	if _, err := db.RenameBookCategory("u", source, &destination); err == nil {
		t.Fatal("expected invalid record to roll back category rename")
	}
	book, err := db.GetBookForUser("a", "u")
	if err != nil || book == nil || book.Category == nil || *book.Category != source {
		t.Fatalf("partial category update escaped transaction: %+v, %v", book, err)
	}
	summary, err := db.GetBookLibrarySummary("u")
	if err != nil || summary.Categories[source] != 2 || summary.Categories[destination] != 0 {
		t.Fatalf("partial summary update escaped transaction: %+v, %v", summary, err)
	}
}

var sparseBenchmarkFixture benchmarkFixture

func openSparseBenchmarkLibrary10000(tb testing.TB) *DB {
	tb.Helper()
	sparseBenchmarkFixture.once.Do(func() {
		path := filepath.Join(benchmarkFixtureRoot, "library-sparse-10000.db")
		db, err := Open(path)
		if err != nil {
			sparseBenchmarkFixture.err = err
			return
		}
		if err := seedSparseBenchmarkLibrary(db, benchmarkLibrarySize10000); err != nil {
			_ = db.Close()
			sparseBenchmarkFixture.err = err
			return
		}
		if err := db.Close(); err != nil {
			sparseBenchmarkFixture.err = err
			return
		}
		sparseBenchmarkFixture.path = path
	})
	if sparseBenchmarkFixture.err != nil {
		tb.Fatal(sparseBenchmarkFixture.err)
	}
	dbPath := filepath.Join(tb.TempDir(), "sparse-benchmark.db")
	if err := copyBenchmarkFixture(sparseBenchmarkFixture.path, dbPath); err != nil {
		tb.Fatal(err)
	}
	db, err := Open(dbPath)
	if err != nil {
		tb.Fatal(err)
	}
	tb.Cleanup(func() { _ = db.Close() })
	return db
}

// seedSparseBenchmarkLibrary builds a realistic 10,000-book library with sparse
// favorite (50), reading (50: 40 progress-derived + 10 manual), finished (200:
// 150 progress-derived + 50 manual), and favorite+reading (10) subsets.
func seedSparseBenchmarkLibrary(db *DB, size int) error {
	userID := PersonalLibrary
	createdAt := time.Date(2025, 1, 1, 0, 0, 0, 0, time.UTC)
	return db.Update(func(tx *bbolt.Tx) error {
		booksBucket := tx.Bucket(BooksBucket)
		userBooksIndex := tx.Bucket(UserBooksIndex)
		progressBucket := tx.Bucket(ProgressBucket)

		readingProgressCount := 0
		finishedProgressCount := 0
		manualFinishedCount := 0

		for index := 0; index < size; index++ {
			category := fmt.Sprintf("分类-%02d", index%10)
			id := fmt.Sprintf("sparse-%05d", index)
			ts := createdAt.Add(time.Duration(index) * time.Second)
			book := &models.Book{
				ID:        id,
				UserID:    userID,
				Title:     fmt.Sprintf("书架测试书籍 %05d", index),
				Author:    fmt.Sprintf("作者 %02d", index%50),
				Filename:  id + ".epub",
				Format:    "epub",
				Category:  &category,
				CreatedAt: ts,
				Favorite:  index%200 == 0, // 50 favorites (0.5%)
			}
			var progress *models.Progress
			switch {
			case index%1000 == 0:
				// 10 manual reading books that are also favorites (0.1%).
				book.ReadingStatus = ReadingStatusReading
			case index%241 == 10 && readingProgressCount < 40:
				// 40 progress-derived reading books spread across all 10 categories (total reading = 50, 0.5%).
				readingProgressCount++
				readAt := ts.Add(24 * time.Hour)
				book.LastReadAt = &readAt
				progress = &models.Progress{
					BookID: id, UserID: userID, CFI: "epubcfi(/6/2)",
					Percentage: float64(15 + (readingProgressCount*7)%70),
					UpdatedAt:  readAt,
				}
			case index%66 == 3 && finishedProgressCount < 150:
				// 150 progress-derived finished books.
				finishedProgressCount++
				readAt := ts.Add(12 * time.Hour)
				book.LastReadAt = &readAt
				progress = &models.Progress{
					BookID: id, UserID: userID, CFI: "epubcfi(/6/99)",
					Percentage: 100,
					UpdatedAt:  readAt,
				}
			case index%200 == 50 && manualFinishedCount < 50:
				// 50 manual finished books (total finished = 200, 2%).
				manualFinishedCount++
				book.ReadingStatus = ReadingStatusFinished
			}

			data, err := book.MarshalDB()
			if err != nil {
				return err
			}
			if err := booksBucket.Put([]byte(book.ID), data); err != nil {
				return err
			}
			if err := userBooksIndex.Put([]byte(userID+":"+book.ID), []byte{}); err != nil {
				return err
			}
			if progress != nil {
				pData, err := json.Marshal(progress)
				if err != nil {
					return err
				}
				if err := progressBucket.Put(progressKey(userID, id), pData); err != nil {
					return err
				}
			}
		}

		for _, rebuild := range []func(*bbolt.Tx) error{
			rebuildBookSortIndex,
			rebuildBookSearchIndex,
			rebuildBookContentIndex,
			rebuildLibrarySummaryIndex,
			rebuildBookSearchGramIndex,
			rebuildProgressTimeIndex,
		} {
			if err := rebuild(tx); err != nil {
				return err
			}
		}
		return nil
	})
}

// legacyScanSortedBooks reproduces the pre-v13 query path (scanning BookSortIndex
// or BookCategorySortIndex and evaluating Favorite/ReadingStatus per row).
func legacyScanSortedBooks(
	db *DB, userID, sortKey string, limit int, filter BookFilter,
) ([]models.Book, int, error) {
	sortKey = NormalizeBookSort(sortKey)
	filter = selectedBookFilter([]BookFilter{filter})
	var books []models.Book
	candidates := 0
	err := db.View(func(tx *bbolt.Tx) error {
		indexKey, group := filter.indexGroup(sortKey)
		var bucket *bbolt.Bucket
		var prefix []byte
		if group != nil {
			bucket = tx.Bucket(BookCategorySortIndex)
			prefix = bookCategorySortPrefix(userID, *group, indexKey)
		} else {
			bucket = tx.Bucket(BookSortIndex)
			prefix = []byte(sortKey + bookSortSeparator + userID + bookSortSeparator)
		}
		page := bookPageRange{index: bucket, prefix: prefix, start: prefix}
		var err error
		books, err = scanSortedBooks(tx, userID, "", limit, page, filter, &candidates)
		return err
	})
	if err != nil {
		return nil, candidates, err
	}
	if len(books) > limit {
		books = books[:limit]
	}
	return books, candidates, nil
}

func TestSparseFilterIndexedMatchesFullScan(t *testing.T) {
	db := openTestDB(t)
	if err := seedSparseBenchmarkLibrary(db, benchmarkLibrarySize1000); err != nil {
		t.Fatal(err)
	}
	cat0 := "分类-00"
	scenarios := []struct {
		name          string
		sortKey       string
		filter        BookFilter
		maxCandidates int
	}{
		{"favorite", "recent_read", BookFilter{Favorite: true}, 10},
		{"reading", "recent_read", BookFilter{ReadingStatus: ReadingStatusReading}, 10},
		{"favorite+reading", "title", BookFilter{Favorite: true, ReadingStatus: ReadingStatusReading}, 5},
		{"category+reading", "title", BookFilter{Category: &cat0, ReadingStatus: ReadingStatusReading}, 10},
	}

	for _, sc := range scenarios {
		t.Run(sc.name, func(t *testing.T) {
			oldBooks, oldCandidates, err := legacyScanSortedBooks(db, PersonalLibrary, sc.sortKey, 50, sc.filter)
			if err != nil {
				t.Fatal(err)
			}
			newBooks, _, err := db.ListBooksBySortedCursor(PersonalLibrary, "", 50, sc.sortKey, sc.filter)
			if err != nil {
				t.Fatal(err)
			}
			if len(newBooks) == 0 {
				t.Fatalf("expected non-empty matches for %s", sc.name)
			}
			if !slices.EqualFunc(newBooks, oldBooks, func(a, b models.Book) bool { return a.ID == b.ID }) {
				t.Fatalf("indexed results differ from full-scan oracle")
			}

			// Verify indexed candidate count stays bounded.
			newCandidates := 0
			if err := db.View(func(tx *bbolt.Tx) error {
				page, err := newBookPageRange(tx, PersonalLibrary, sc.sortKey, selectedBookFilter([]BookFilter{sc.filter}), "")
				if err != nil {
					return err
				}
				_, err = scanSortedBooks(tx, PersonalLibrary, "", 50, page, selectedBookFilter([]BookFilter{sc.filter}), &newCandidates)
				return err
			}); err != nil {
				t.Fatal(err)
			}
			if newCandidates > sc.maxCandidates {
				t.Fatalf("indexed scanned %d candidates (want <= %d; legacy scanned %d)", newCandidates, sc.maxCandidates, oldCandidates)
			}
		})
	}
}

func BenchmarkSparseFilter10000(b *testing.B) {
	db := openSparseBenchmarkLibrary10000(b)
	cat0 := "分类-00"
	scenarios := []struct {
		name      string
		sortKey   string
		filter    BookFilter
		wantCount int
	}{
		{"Favorite", "recent_read", BookFilter{Favorite: true}, 50},
		{"ReadingStatus", "recent_read", BookFilter{ReadingStatus: ReadingStatusReading}, 50},
		{"FavoriteAndReading", "title", BookFilter{Favorite: true, ReadingStatus: ReadingStatusReading}, 10},
		{"CategoryAndReading", "title", BookFilter{Category: &cat0, ReadingStatus: ReadingStatusReading}, 14},
	}

	// Verify exact parity on the full 10,000-book dataset before timing.
	for _, sc := range scenarios {
		oldBooks, _, err := legacyScanSortedBooks(db, PersonalLibrary, sc.sortKey, 50, sc.filter)
		if err != nil || len(oldBooks) != sc.wantCount {
			b.Fatalf("%s legacy = %d, %v", sc.name, len(oldBooks), err)
		}
		newBooks, _, err := db.ListBooksBySortedCursor(PersonalLibrary, "", 50, sc.sortKey, sc.filter)
		if err != nil || len(newBooks) != sc.wantCount {
			b.Fatalf("%s indexed = %d, %v", sc.name, len(newBooks), err)
		}
		if !slices.EqualFunc(newBooks, oldBooks, func(a, b models.Book) bool { return a.ID == b.ID }) {
			b.Fatalf("%s indexed results differ from full scan", sc.name)
		}
	}

	for _, sc := range scenarios {
		b.Run(sc.name+"_OldFullScan", func(b *testing.B) {
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				books, _, err := legacyScanSortedBooks(db, PersonalLibrary, sc.sortKey, 50, sc.filter)
				if err != nil || len(books) != sc.wantCount {
					b.Fatalf("legacy = %d, %v", len(books), err)
				}
			}
		})
		b.Run(sc.name+"_NewIndexed", func(b *testing.B) {
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				books, _, err := db.ListBooksBySortedCursor(PersonalLibrary, "", 50, sc.sortKey, sc.filter)
				if err != nil || len(books) != sc.wantCount {
					b.Fatalf("indexed = %d, %v", len(books), err)
				}
			}
		})
	}
}

func BenchmarkWriteCost10000(b *testing.B) {
	b.Run("SaveProgressSteadyState", func(b *testing.B) {
		db := openSparseBenchmarkLibrary10000(b)
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			p := &models.Progress{
				BookID:     "sparse-00010",
				CFI:        "epubcfi(/6/2[chapter]!/4/1:123)",
				Percentage: float64(10 + i%80),
				DeviceID:   "bench-device",
				UpdatedAt:  benchmarkProgressStartAt.Add(time.Duration(i+1) * time.Millisecond),
			}
			if err := db.SaveProgressIfCurrent(p, PersonalLibrary, nil); err != nil {
				b.Fatal(err)
			}
		}
	})
	b.Run("SaveProgressStatusTransition", func(b *testing.B) {
		db := openSparseBenchmarkLibrary10000(b)
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			pct := 100.0
			if i%2 == 1 {
				pct = 50.0
			}
			p := &models.Progress{
				BookID:     "sparse-00010",
				CFI:        "epubcfi(/6/2[chapter]!/4/1:123)",
				Percentage: pct,
				DeviceID:   "bench-device",
				UpdatedAt:  benchmarkProgressStartAt.Add(time.Duration(i+1) * time.Millisecond),
			}
			if err := db.SaveProgressIfCurrent(p, PersonalLibrary, nil); err != nil {
				b.Fatal(err)
			}
		}
	})
	b.Run("UpdateBookToggleFavorite", func(b *testing.B) {
		db := openSparseBenchmarkLibrary10000(b)
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			if _, err := db.UpdateBook("sparse-00001", PersonalLibrary, func(book *models.Book) bool {
				book.Favorite = !book.Favorite
				return true
			}); err != nil {
				b.Fatal(err)
			}
		}
	})
	b.Run("UpdateBookTitle", func(b *testing.B) {
		db := openSparseBenchmarkLibrary10000(b)
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			if _, err := db.UpdateBook("sparse-00001", PersonalLibrary, func(book *models.Book) bool {
				book.Title = fmt.Sprintf("更新书名 %05d", i)
				return true
			}); err != nil {
				b.Fatal(err)
			}
		}
	})
	b.Run("CreateBook", func(b *testing.B) {
		db := openSparseBenchmarkLibrary10000(b)
		cat := "分类-00"
		createdAt := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			id := fmt.Sprintf("bench-new-%06d", i)
			if err := db.CreateBook(&models.Book{
				ID:          id,
				UserID:      PersonalLibrary,
				Title:       "新入库图书 " + id,
				Author:      "测试作者",
				Filename:    id + ".epub",
				Format:      "epub",
				ContentHash: "hash-" + id,
				Category:    &cat,
				CreatedAt:   createdAt.Add(time.Duration(i) * time.Second),
			}); err != nil {
				b.Fatal(err)
			}
		}
	})
}
