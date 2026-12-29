package storage

import (
	"bytes"
	"errors"
	"slices"
	"testing"
	"time"

	"go.etcd.io/bbolt"

	"z-reader/backend/models"
)

// fullScanOracle queries BookSortIndex directly without using BookStatusSortIndex,
// providing a ground-truth oracle for verifying ordered-index correctness.
func fullScanOracle(t *testing.T, db *DB, userID, sortKey string, filter BookFilter) []string {
	t.Helper()
	sortKey = NormalizeBookSort(sortKey)
	filter = selectedBookFilter([]BookFilter{filter})
	var ids []string
	err := db.View(func(tx *bbolt.Tx) error {
		prefix := []byte(sortKey + bookSortSeparator + userID + bookSortSeparator)
		page := bookPageRange{index: tx.Bucket(BookSortIndex), prefix: prefix, start: prefix}
		books, err := scanSortedBooks(tx, userID, "", 10000, page, filter, nil)
		if err != nil {
			return err
		}
		ids = make([]string, len(books))
		for i := range books {
			ids[i] = books[i].ID
		}
		return nil
	})
	if err != nil {
		t.Fatalf("oracle scan failed: %v", err)
	}
	return ids
}

func collectAllPagedIDs(t *testing.T, db *DB, userID, sortKey string, limit int, filter BookFilter) []string {
	t.Helper()
	var ids []string
	cursor := ""
	for step := 0; step < 200; step++ {
		books, next, err := db.ListBooksBySortedCursor(userID, cursor, limit, sortKey, filter)
		if err != nil {
			t.Fatalf("ListBooksBySortedCursor(sort=%q, filter=%+v, cursor=%q): %v", sortKey, filter, cursor, err)
		}
		for _, b := range books {
			ids = append(ids, b.ID)
		}
		if next == "" {
			return ids
		}
		cursor = next
	}
	t.Fatalf("pagination did not terminate for sort=%q filter=%+v", sortKey, filter)
	return nil
}

func assertStatusIndexMatchesOracle(t *testing.T, db *DB, userID string, categories []*string, seriesList, tagList []string) {
	t.Helper()
	// Verify counts in BookStatusSortIndex match actual books + progress.
	var wantFav int
	wantStatus := map[string]int{}
	wantFavStatus := map[string]int{}
	if err := db.View(func(tx *bbolt.Tx) error {
		if err := forEachBook(tx, func(book *models.Book) error {
			if book.UserID != userID {
				return nil
			}
			st, err := effectiveReadingStatusInTx(tx, book)
			if err != nil {
				return err
			}
			wantStatus[st]++
			if book.Favorite {
				wantFav++
				wantFavStatus[st]++
			}
			return nil
		}); err != nil {
			return err
		}
		sb := tx.Bucket(BookStatusSortIndex)
		if got := getStatusCount(sb, bookFavoriteCountKey(userID)); got != wantFav {
			t.Fatalf("favorite count = %d, want %d", got, wantFav)
		}
		for _, st := range []string{ReadingStatusUnread, ReadingStatusReading, ReadingStatusFinished} {
			if got := getStatusCount(sb, bookStatusCountKey(userID, st)); got != wantStatus[st] {
				t.Fatalf("status(%s) count = %d, want %d", st, got, wantStatus[st])
			}
			if got := getStatusCount(sb, bookFavStatusCountKey(userID, st)); got != wantFavStatus[st] {
				t.Fatalf("favstatus(%s) count = %d, want %d", st, got, wantFavStatus[st])
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}

	statuses := []string{"", ReadingStatusUnread, ReadingStatusReading, ReadingStatusFinished}
	for _, sortKey := range supportedBookSorts {
		for _, fav := range []bool{false, true} {
			for _, status := range statuses {
				for _, cat := range categories {
					for _, ser := range seriesList {
						for _, tag := range tagList {
							filter := BookFilter{
								Category:      cat,
								Series:        ser,
								Tag:           tag,
								ReadingStatus: status,
								Favorite:      fav,
							}
							want := fullScanOracle(t, db, userID, sortKey, filter)
							got := collectAllPagedIDs(t, db, userID, sortKey, 2, filter)
							if !slices.Equal(got, want) {
								t.Fatalf("mismatch sort=%s filter=%+v: got %v, want %v", sortKey, filter, got, want)
							}
						}
					}
				}
			}
		}
	}
}

func TestBookStatusIndexFullLifecycleAndOracleConsistency(t *testing.T) {
	db := openTestDB(t)
	const owner = PersonalLibrary
	fiction := "Fiction"
	scifi := "SciFi"
	empty := ""
	base := time.Date(2026, 2, 1, 0, 0, 0, 0, time.UTC)

	seed := []models.Book{
		{ID: "b1", UserID: owner, Title: "Alpha", Author: "Zoe", Category: &fiction, Series: "Dune", SeriesIndex: 2, Tags: []string{"classic"}, CreatedAt: base.Add(1 * time.Minute), Favorite: true},
		{ID: "b2", UserID: owner, Title: "Beta", Author: "Ada", Category: &fiction, Series: "Dune", SeriesIndex: 1, Tags: []string{"classic", "space"}, CreatedAt: base.Add(2 * time.Minute), Favorite: false},
		{ID: "b3", UserID: owner, Title: "Gamma", Author: "Ben", Category: &scifi, Tags: []string{"space"}, CreatedAt: base.Add(3 * time.Minute), Favorite: true, ReadingStatus: ReadingStatusFinished},
		{ID: "b4", UserID: owner, Title: "Delta", Author: "Carl", Category: nil, CreatedAt: base.Add(4 * time.Minute), Favorite: false},
		{ID: "b5", UserID: owner, Title: "Epsilon", Author: "Dan", Category: &scifi, Series: "Dune", SeriesIndex: 3, Tags: []string{"classic"}, CreatedAt: base.Add(5 * time.Minute), Favorite: true},
		{ID: "other-user", UserID: "other", Title: "Alpha", Author: "Zoe", Category: &fiction, Favorite: true, ReadingStatus: ReadingStatusReading, CreatedAt: base},
	}
	for i := range seed {
		if err := db.CreateBook(&seed[i]); err != nil {
			t.Fatal(err)
		}
	}

	categories := []*string{nil, &empty, &fiction, &scifi}
	seriesList := []string{"", "Dune"}
	tagList := []string{"", "classic"}

	assertStatusIndexMatchesOracle(t, db, owner, categories, seriesList, tagList)

	// 1. Save progress transitions: unread -> reading -> finished -> reading -> unread (0%)
	if err := db.CreateProgress(&models.Progress{BookID: "b1", CFI: "c1", Percentage: 30, UpdatedAt: base.Add(10 * time.Minute)}, owner); err != nil {
		t.Fatal(err)
	}
	if err := db.CreateProgress(&models.Progress{BookID: "b2", CFI: "c2", Percentage: 100, UpdatedAt: base.Add(11 * time.Minute)}, owner); err != nil {
		t.Fatal(err)
	}
	if err := db.CreateProgress(&models.Progress{BookID: "b3", CFI: "c3", Percentage: 40, UpdatedAt: base.Add(12 * time.Minute)}, owner); err != nil {
		t.Fatal(err)
	}
	if err := db.CreateProgress(&models.Progress{BookID: "b4", CFI: "c4", Percentage: 0, UpdatedAt: base.Add(13 * time.Minute)}, owner); err != nil {
		t.Fatal(err)
	}
	if err := db.CreateProgress(&models.Progress{BookID: "b5", CFI: "c5", Percentage: 60, UpdatedAt: base.Add(14 * time.Minute)}, owner); err != nil {
		t.Fatal(err)
	}
	assertStatusIndexMatchesOracle(t, db, owner, categories, seriesList, tagList)

	// Steady-state progress save (status unchanged, recent_read changed)
	if err := db.SaveProgressIfCurrent(&models.Progress{BookID: "b1", CFI: "c1b", Percentage: 55, UpdatedAt: base.Add(20 * time.Minute)}, owner, nil); err != nil {
		t.Fatal(err)
	}
	// Progress transition reading -> finished
	if err := db.SaveProgressIfCurrent(&models.Progress{BookID: "b5", CFI: "c5b", Percentage: 100, UpdatedAt: base.Add(21 * time.Minute)}, owner, nil); err != nil {
		t.Fatal(err)
	}
	// Progress transition finished -> reading
	if err := db.SaveProgressIfCurrent(&models.Progress{BookID: "b2", CFI: "c2b", Percentage: 15, UpdatedAt: base.Add(22 * time.Minute)}, owner, nil); err != nil {
		t.Fatal(err)
	}
	assertStatusIndexMatchesOracle(t, db, owner, categories, seriesList, tagList)

	// 2. Manual reading_status override & revert to progress-derived status
	if _, err := db.UpdateBook("b3", owner, func(b *models.Book) bool {
		b.ReadingStatus = "" // reverts to progress 40% -> reading
		return true
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := db.UpdateBook("b4", owner, func(b *models.Book) bool {
		b.ReadingStatus = ReadingStatusReading // manual override on 0% progress
		b.Favorite = true
		return true
	}); err != nil {
		t.Fatal(err)
	}
	assertStatusIndexMatchesOracle(t, db, owner, categories, seriesList, tagList)

	// 3. DeleteProgress reverts automatic status to unread, keeps manual override intact
	if err := db.DeleteProgress("b5", owner); err != nil {
		t.Fatal(err)
	}
	if err := db.DeleteProgress("b4", owner); err != nil {
		t.Fatal(err)
	}
	assertStatusIndexMatchesOracle(t, db, owner, categories, seriesList, tagList)

	// 4. Toggle favorite, update sort fields (Title, Author, Series, SeriesIndex, CreatedAt, LastReadAt), cover, category
	if _, err := db.UpdateBook("b1", owner, func(b *models.Book) bool {
		b.Favorite = false
		return true
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := db.UpdateBook("b2", owner, func(b *models.Book) bool {
		b.Favorite = true
		b.Title = "Zeta Revised"
		b.Author = "Aaron"
		b.SeriesIndex = 9
		b.CreatedAt = base.Add(30 * time.Minute)
		ts := base.Add(40 * time.Minute)
		b.LastReadAt = &ts
		return true
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := db.UpdateBook("b3", owner, func(b *models.Book) bool {
		b.CoverPath = "cover.jpg"
		return true
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := db.UpdateBooksCategory([]string{"b1", "b4"}, owner, &scifi); err != nil {
		t.Fatal(err)
	}
	assertStatusIndexMatchesOracle(t, db, owner, categories, seriesList, tagList)

	// 5. Ownership transfer cleans old owner and populates new owner
	if err := transferBookForTest(db, "b3", owner, "other"); err != nil {
		t.Fatal(err)
	}
	assertStatusIndexMatchesOracle(t, db, owner, categories, seriesList, tagList)
	assertStatusIndexMatchesOracle(t, db, "other", categories, seriesList, tagList)

	// 6. Single delete and batch delete leave zero stale keys and zero counts
	if _, err := db.DeleteBook("b2", owner); err != nil {
		t.Fatal(err)
	}
	assertStatusIndexMatchesOracle(t, db, owner, categories, seriesList, tagList)

	if _, err := db.DeleteBooksData([]string{"b1", "b4", "b5"}, owner); err != nil {
		t.Fatal(err)
	}
	assertStatusIndexMatchesOracle(t, db, owner, categories, seriesList, tagList)

	// Confirm zero keys remain in BookStatusSortIndex for owner.
	if err := db.View(func(tx *bbolt.Tx) error {
		sb := tx.Bucket(BookStatusSortIndex)
		for _, prefix := range [][]byte{
			bookFavoriteSortPrefix(owner, "title"),
			bookStatusSortPrefix(owner, ReadingStatusUnread, "title"),
			bookStatusSortPrefix(owner, ReadingStatusReading, "title"),
			bookStatusSortPrefix(owner, ReadingStatusFinished, "title"),
			bookFavStatusSortPrefix(owner, ReadingStatusReading, "title"),
		} {
			if k, _ := sb.Cursor().Seek(prefix); k != nil && bytes.HasPrefix(k, prefix) {
				t.Fatalf("stale key remained after deleting all books: %q", k)
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}

func TestBookStatusIndexSelectivityAndCursorStabilityAcrossIndexSwitch(t *testing.T) {
	db := openTestDB(t)
	const owner = PersonalLibrary
	bigCat := "BigCategory"
	rareCat := "RareCategory"
	base := time.Date(2026, 3, 1, 0, 0, 0, 0, time.UTC)

	// 50 books in BigCategory (only 3 are favorite, only 2 are reading).
	for i := range 50 {
		id := "big-" + string(rune('a'+i/26)) + string(rune('a'+i%26))
		book := &models.Book{
			ID: id, UserID: owner, Title: "Title " + id, Category: &bigCat,
			Favorite:  i < 3,
			CreatedAt: base.Add(time.Duration(i) * time.Minute),
		}
		if err := db.CreateBook(book); err != nil {
			t.Fatal(err)
		}
		if i < 2 {
			if err := db.CreateProgress(&models.Progress{
				BookID: id, CFI: "p", Percentage: 30, UpdatedAt: base.Add(time.Duration(100+i) * time.Minute),
			}, owner); err != nil {
				t.Fatal(err)
			}
		}
	}
	// 2 books in RareCategory (both unread).
	for i := range 2 {
		id := "rare-" + string(rune('a'+i))
		if err := db.CreateBook(&models.Book{
			ID: id, UserID: owner, Title: "Title " + id, Category: &rareCat,
			CreatedAt: base.Add(time.Duration(200+i) * time.Minute),
		}); err != nil {
			t.Fatal(err)
		}
	}

	// Verify planner picks BookStatusSortIndex for BigCategory(50) + Reading(2),
	// and BookCategorySortIndex for RareCategory(2) + Unread(50).
	if err := db.View(func(tx *bbolt.Tx) error {
		b1, p1, count1, err := selectBookQueryIndex(tx, owner, "title", BookFilter{Category: &bigCat, ReadingStatus: ReadingStatusReading})
		if err != nil || b1 == nil || b1.Root() != tx.Bucket(BookStatusSortIndex).Root() ||
			!bytes.Equal(p1, bookStatusSortPrefix(owner, ReadingStatusReading, "title")) || count1 != 2 {
			t.Fatalf("BigCategory+Reading selected root=%v prefix=%q count=%d err=%v, want BookStatusSortIndex count=2", b1, p1, count1, err)
		}
		b2, p2, count2, err := selectBookQueryIndex(tx, owner, "title", BookFilter{Category: &rareCat, ReadingStatus: ReadingStatusUnread})
		if err != nil || b2 == nil || b2.Root() != tx.Bucket(BookCategorySortIndex).Root() ||
			!bytes.Equal(p2, bookCategorySortPrefix(owner, rareCat, "title")) || count2 != 2 {
			t.Fatalf("RareCategory+Unread selected root=%v prefix=%q count=%d err=%v, want BookCategorySortIndex count=2", b2, p2, count2, err)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}

	// Cursor stability across dynamic index switch:
	// Page 1 of (BigCategory + Favorite): Favorite count=3 < BigCategory count=50 -> scans BookStatusSortIndex.
	filter := BookFilter{Category: &bigCat, Favorite: true}
	page1, cursor, err := db.ListBooksBySortedCursor(owner, "", 1, "title", filter)
	if err != nil || len(page1) != 1 || page1[0].ID != "big-aa" || cursor == "" {
		t.Fatalf("page1 = %+v, cursor=%q, err=%v", page1, cursor, err)
	}

	// Add 60 favorites outside BigCategory so Favorite count=63 > BigCategory count=50 -> Page 2 switches to BookCategorySortIndex!
	for i := range 60 {
		id := "ext-" + string(rune('a'+i/26)) + string(rune('a'+i%26))
		if err := db.CreateBook(&models.Book{
			ID: id, UserID: owner, Title: "External " + id, Favorite: true,
			CreatedAt: base.Add(time.Duration(300+i) * time.Minute),
		}); err != nil {
			t.Fatal(err)
		}
	}
	if err := db.View(func(tx *bbolt.Tx) error {
		b, p, _, err := selectBookQueryIndex(tx, owner, "title", filter)
		if err != nil || b == nil || b.Root() != tx.Bucket(BookCategorySortIndex).Root() ||
			!bytes.Equal(p, bookCategorySortPrefix(owner, bigCat, "title")) {
			t.Fatalf("expected index switch to BookCategorySortIndex, got %v %q, %v", b, p, err)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}

	// Page 2 with the cursor from Page 1 MUST still work seamlessly!
	page2, next2, err := db.ListBooksBySortedCursor(owner, cursor, 5, "title", filter)
	if err != nil || len(page2) != 2 || page2[0].ID != "big-ab" || page2[1].ID != "big-ac" || next2 != "" {
		t.Fatalf("page2 after index switch = %+v, next=%q, err=%v", page2, next2, err)
	}

	// Cross-filter cursor rejection: changing ANY filter must return ErrInvalidBookCursor.
	for _, wrong := range []BookFilter{
		{Category: &rareCat, Favorite: true},
		{Category: nil, Favorite: true},
		{Category: &bigCat, Favorite: false},
		{Category: &bigCat, Favorite: true, ReadingStatus: ReadingStatusUnread},
		{Category: &bigCat, Favorite: true, Series: "Dune"},
		{Category: &bigCat, Favorite: true, Tag: "classic"},
	} {
		if _, _, err := db.ListBooksBySortedCursor(owner, cursor, 5, "title", wrong); !errors.Is(err, ErrInvalidBookCursor) {
			t.Fatalf("wrong filter %+v accepted cursor: err=%v", wrong, err)
		}
	}
}

func TestSearchBooksWithStatusAndFavoriteFilters(t *testing.T) {
	db := openTestDB(t)
	const owner = PersonalLibrary
	cat := "Fiction"
	for i := range 80 {
		id := "s" + string(rune('a'+i/26)) + string(rune('a'+i%26))
		book := &models.Book{
			ID: id, UserID: owner, Title: "Common Needle " + id, Category: &cat,
			Favorite: i%20 == 0,
		}
		if err := db.CreateBook(book); err != nil {
			t.Fatal(err)
		}
		if i%20 == 0 && i >= 40 {
			if err := db.CreateProgress(&models.Progress{BookID: id, CFI: "p", Percentage: 50}, owner); err != nil {
				t.Fatal(err)
			}
		}
	}
	for _, q := range []string{"Common", "c", "Needle"} {
		for _, filter := range []BookFilter{
			{Favorite: true},
			{ReadingStatus: ReadingStatusReading},
			{Favorite: true, ReadingStatus: ReadingStatusReading},
			{Category: &cat, Favorite: true, ReadingStatus: ReadingStatusUnread},
		} {
			want := fullScanOracle(t, db, owner, "title", filter)
			var got []string
			cursor := ""
			for {
				books, next, err := db.SearchBooks(owner, q, cursor, 1, "title", filter)
				if err != nil {
					t.Fatalf("SearchBooks(%q, %+v): %v", q, filter, err)
				}
				for _, b := range books {
					got = append(got, b.ID)
				}
				if next == "" {
					break
				}
				cursor = next
			}
			if !slices.Equal(got, want) {
				t.Fatalf("SearchBooks(%q, %+v) = %v, want %v", q, filter, got, want)
			}
		}
	}
}

func TestImportDedupStorageCRUD(t *testing.T) {
	db := openTestDB(t)

	// Missing record returns (nil, nil).
	got, err := db.GetImportDedupRecord("/imports/", "sub/book.epub")
	if err != nil || got != nil {
		t.Fatalf("initial get = %+v, %v", got, err)
	}

	// Put normalized record (sourceHash != contentHash) stores both path record and hash mapping.
	rec := ImportDedupRecord{
		Format:          "epub",
		Size:            4096,
		ModTimeUnixNano: 1700000000,
		SourceHash:      "src-hash-nested",
		ContentHash:     "norm-hash-nested",
	}
	if err := db.PutImportDedupRecord("/imports/", "sub/book.epub", rec); err != nil {
		t.Fatal(err)
	}

	// Clean path lookup matches trailing-slash variant.
	got, err = db.GetImportDedupRecord("/imports", "sub/book.epub")
	if err != nil || got == nil || *got != rec {
		t.Fatalf("get after put = %+v, %v", got, err)
	}

	mapped, err := db.LookupImportContentHash("epub", "src-hash-nested")
	if err != nil || mapped != "norm-hash-nested" {
		t.Fatalf("lookup content hash = %q, %v", mapped, err)
	}
	// Format isolation: looking up same sourceHash under different format returns empty.
	wrongFmt, err := db.LookupImportContentHash("pdf", "src-hash-nested")
	if err != nil || wrongFmt != "" {
		t.Fatalf("cross-format lookup = %q, %v", wrongFmt, err)
	}

	// Delete removes path record but preserves deterministic sourceHash -> contentHash mapping.
	if err := db.DeleteImportDedupRecord("/imports", "sub/book.epub"); err != nil {
		t.Fatal(err)
	}
	got, err = db.GetImportDedupRecord("/imports", "sub/book.epub")
	if err != nil || got != nil {
		t.Fatalf("get after delete = %+v, %v", got, err)
	}
	mapped, err = db.LookupImportContentHash("epub", "src-hash-nested")
	if err != nil || mapped != "norm-hash-nested" {
		t.Fatalf("mapping after path delete = %q, %v", mapped, err)
	}
}

func TestImportDedupStorageEdgeCases(t *testing.T) {
	db := openTestDB(t)

	if rec, err := db.GetImportDedupRecord("", "a.epub"); err != nil || rec != nil {
		t.Fatalf("empty root get = %+v, %v", rec, err)
	}
	if err := db.PutImportDedupRecord("", "a.epub", ImportDedupRecord{}); err != nil {
		t.Fatalf("empty put = %v", err)
	}
	if err := db.DeleteImportDedupRecord("", "a.epub"); err != nil {
		t.Fatalf("empty delete = %v", err)
	}
	if h, err := db.LookupImportContentHash("", "hash"); err != nil || h != "" {
		t.Fatalf("empty lookup = %q, %v", h, err)
	}

	// Corrupt JSON returns an error instead of silently succeeding.
	if err := db.Update(func(tx *bbolt.Tx) error {
		return tx.Bucket(ImportDedupBucket).Put(importDedupPathKey("/imports", "bad.epub"), []byte("{bad"))
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := db.GetImportDedupRecord("/imports", "bad.epub"); err == nil {
		t.Fatal("expected error for corrupt import dedup record")
	}

	// Missing bucket degrades gracefully without panicking.
	if err := db.Update(func(tx *bbolt.Tx) error {
		return tx.DeleteBucket(ImportDedupBucket)
	}); err != nil {
		t.Fatal(err)
	}
	if rec, err := db.GetImportDedupRecord("/imports", "a.epub"); err != nil || rec != nil {
		t.Fatalf("missing bucket get = %+v, %v", rec, err)
	}
	if err := db.DeleteImportDedupRecord("/imports", "a.epub"); err != nil {
		t.Fatalf("missing bucket delete = %v", err)
	}
	if h, err := db.LookupImportContentHash("epub", "hash"); err != nil || h != "" {
		t.Fatalf("missing bucket lookup = %q, %v", h, err)
	}
}

func TestBookStatusIndexSelfHealFavoriteProgressAndSearchFilters(t *testing.T) {
	db := openTestDB(t)
	cat := "科幻"
	emptyCat := ""
	base := time.Date(2026, 2, 1, 0, 0, 0, 0, time.UTC)

	favBook := &models.Book{
		ID: "fav-1", UserID: "u", Title: "三体", Author: "刘慈欣",
		Series: "地球往事", SeriesIndex: 1, Tags: []string{"硬科幻"},
		Category: &cat, Favorite: true, CreatedAt: base,
	}
	unfiledBook := &models.Book{
		ID: "unfiled-1", UserID: "u", Title: "三体前传", Author: "刘慈欣",
		CreatedAt: base.Add(time.Minute),
	}
	for _, b := range []*models.Book{favBook, unfiledBook} {
		if err := db.CreateBook(b); err != nil {
			t.Fatal(err)
		}
	}

	cats := []*string{nil, &cat, &emptyCat}
	checkOracle := func() {
		t.Helper()
		assertStatusIndexMatchesOracle(t, db, "u", cats, []string{"", "地球往事"}, []string{"", "硬科幻"})
	}

	// Self-heal missing status/favorite/favstatus index entries on non-sort update.
	if err := db.Update(func(tx *bbolt.Tx) error {
		b := tx.Bucket(BookStatusSortIndex)
		val := bookSortValue(favBook, "title")
		_ = b.Delete(bookStatusSortIndexKeyWithValue(favBook, "title", ReadingStatusUnread, val))
		_ = b.Delete(bookFavoriteSortIndexKeyWithValue(favBook, "title", val))
		_ = b.Delete(bookFavStatusSortIndexKeyWithValue(favBook, "title", ReadingStatusUnread, val))
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := db.UpdateBook(favBook.ID, "u", func(book *models.Book) bool {
		book.CoverPath = "healed.jpg"
		return true
	}); err != nil {
		t.Fatal(err)
	}
	checkOracle()

	// Updating sort fields on a favorite book updates status, favorite, and fav+status indexes.
	if _, err := db.UpdateBook(favBook.ID, "u", func(book *models.Book) bool {
		book.Title = "三体：死神永生"
		book.Author = "大刘"
		return true
	}); err != nil {
		t.Fatal(err)
	}
	checkOracle()

	// Favorite book progress transitions: unread -> reading -> reading (steady) -> finished -> delete -> unread.
	if err := db.DeleteProgress(favBook.ID, "u"); err != nil {
		t.Fatalf("delete absent progress: %v", err)
	}
	if err := db.DeleteProgress("missing-book", "u"); err != ErrNotFound {
		t.Fatalf("delete missing book progress = %v, want ErrNotFound", err)
	}
	for _, step := range []struct {
		pct float64
		at  time.Time
	}{
		{25, base.Add(time.Hour)},
		{50, base.Add(2 * time.Hour)},
		{100, base.Add(3 * time.Hour)},
	} {
		if err := db.SaveProgressIfCurrent(&models.Progress{
			BookID: favBook.ID, CFI: "zr:v1:sec=0", Percentage: step.pct, UpdatedAt: step.at,
		}, "u", nil); err != nil {
			t.Fatal(err)
		}
		checkOracle()
	}
	if err := db.DeleteProgress(favBook.ID, "u"); err != nil {
		t.Fatal(err)
	}
	checkOracle()

	// Exercise SearchBooks across Series, Tag, named Category, uncategorized Category, Favorite, ReadingStatus.
	for _, filter := range []BookFilter{
		{Series: "地球往事"},
		{Tag: "硬科幻"},
		{Category: &cat},
		{Category: &emptyCat},
		{Favorite: true},
		{ReadingStatus: ReadingStatusUnread},
	} {
		books, _, err := db.SearchBooks("u", "三体", "", 10, "title", filter)
		if err != nil || len(books) == 0 {
			t.Fatalf("SearchBooks filter %+v = %d, %v", filter, len(books), err)
		}
	}

	// Owner move path in updateBookStatusSortIndexInTx and direct rebuildBookStatusSortIndex.
	if err := db.Update(func(tx *bbolt.Tx) error {
		cur, err := getOwnedBookInTx(tx, favBook.ID, "u")
		if err != nil {
			return err
		}
		moved := *cur
		moved.UserID = "u2"
		if err := updateBookStatusSortIndexInTx(tx, &moved, cur); err != nil {
			return err
		}
		if err := updateBookStatusSortIndexInTx(tx, cur, &moved); err != nil {
			return err
		}
		return rebuildBookStatusSortIndex(tx)
	}); err != nil {
		t.Fatal(err)
	}
	checkOracle()
}
