package storage

import (
	"path/filepath"
	"testing"
	"time"

	"go.etcd.io/bbolt"

	"z-reader/backend/models"
)

func TestSeriesIndexMigrationIncludesLegacyBooks(t *testing.T) {
	path := filepath.Join(t.TempDir(), "legacy.db")
	db, err := Open(path)
	if err != nil {
		t.Fatal(err)
	}
	category := "古典"
	book := &models.Book{ID: "legacy", UserID: PersonalLibrary, Title: "诗经", Category: &category}
	if err := db.CreateBook(book); err != nil {
		t.Fatal(err)
	}
	if err := db.Update(func(tx *bbolt.Tx) error {
		if err := tx.Bucket(BookSortIndex).Delete(bookSortIndexKey(book, "series")); err != nil {
			return err
		}
		if err := tx.Bucket(BookCategorySortIndex).Delete(bookCategorySortIndexKey(book, "series")); err != nil {
			return err
		}
		return tx.Bucket(SystemMetaBucket).Put([]byte("schema_version"), []byte("11"))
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
	for _, group := range []*string{nil, &category} {
		books, _, err := db.ListBooksBySortedCursor(PersonalLibrary, "", 1, "series", BookFilter{Category: group})
		if err != nil || len(books) != 1 || books[0].ID != book.ID || books[0].Series != "" {
			t.Fatalf("migrated page = %+v, %v", books, err)
		}
	}
}

func TestCollectionIndexesFollowProgressCategoryAndDelete(t *testing.T) {
	db := openTestDB(t)
	const owner = PersonalLibrary
	for i, id := range []string{"a", "b"} {
		book := &models.Book{
			ID: id, UserID: owner, CreatedAt: time.Unix(int64(i+1), 0), Series: "银河",
			SeriesIndex: i + 1, Tags: []string{"星际", "科幻"},
		}
		if err := db.CreateBook(book); err != nil {
			t.Fatal(err)
		}
	}
	if err := db.CreateProgress(&models.Progress{
		BookID: "a", CFI: "saved", Percentage: 20, UpdatedAt: time.Unix(50, 0),
	}, owner); err != nil {
		t.Fatal(err)
	}
	for _, filter := range []BookFilter{{Tag: "星际"}, {Series: "银河"}} {
		books, _, err := db.ListBooksBySortedCursor(owner, "", 10, "recent_read", filter)
		if err != nil || len(books) != 2 || books[0].ID != "a" || books[1].ID != "b" {
			t.Fatalf("recent_read after progress = %+v, %v", books, err)
		}
	}
	category := "小说"
	if _, err := db.UpdateBooksCategory([]string{"a", "b"}, owner, &category); err != nil {
		t.Fatal(err)
	}
	if _, err := db.UpdateBook("a", owner, func(book *models.Book) bool {
		book.Tags[0] = "太空"
		book.SeriesIndex = 10
		return true
	}); err != nil {
		t.Fatal(err)
	}
	filter := BookFilter{Series: "银河", Tag: "科幻", Category: &category}
	books, _, err := db.ListBooksBySortedCursor(owner, "", 10, "series", filter)
	if err != nil || len(books) != 2 || books[0].ID != "b" || books[1].ID != "a" {
		t.Fatalf("changed series order = %+v, %v", books, err)
	}
	for _, q := range []string{"银河", "太空"} {
		matches, _, err := db.SearchBooks(owner, q, "", 10, "series", BookFilter{Tag: "太空"})
		if err != nil || len(matches) != 1 || matches[0].ID != "a" {
			t.Fatalf("search %q = %+v, %v", q, matches, err)
		}
	}
	if _, err := db.DeleteBooksData([]string{"b"}, owner); err != nil {
		t.Fatal(err)
	}
	summary, err := db.GetBookLibrarySummary(owner)
	if err != nil || len(summary.Tags) != 2 || summary.Tags["太空"] != 1 || summary.Tags["科幻"] != 1 ||
		summary.Series["银河"] != 1 || summary.Categories[category] != 1 {
		t.Fatalf("updated summary = %+v, %v", summary, err)
	}
}

func TestShelfStatusFilterUsesProgressUnlessExplicit(t *testing.T) {
	db := openTestDB(t)
	for _, id := range []string{"unread", "reading", "finished", "manual"} {
		book := &models.Book{ID: id, UserID: PersonalLibrary, Favorite: true}
		if id == "manual" {
			book.ReadingStatus = "finished"
		}
		if err := db.CreateBook(book); err != nil {
			t.Fatal(err)
		}
		if id != "unread" {
			progress := &models.Progress{BookID: id, Percentage: 10, CFI: "saved"}
			if id == "finished" {
				progress.Percentage = 100
			}
			if err := db.CreateProgress(progress, PersonalLibrary); err != nil {
				t.Fatal(err)
			}
		}
	}
	for status, want := range map[string]int{"unread": 1, "reading": 1, "finished": 2} {
		filter := BookFilter{ReadingStatus: status, Favorite: true}
		got, _, err := db.ListBooksBySortedCursor(PersonalLibrary, "", 10, "title", filter)
		if err != nil || len(got) != want || (want == 1 && got[0].ID != status) {
			t.Fatalf("%s filter = %+v, %v", status, got, err)
		}
	}
}
