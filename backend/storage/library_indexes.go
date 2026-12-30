package storage

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"strings"

	"go.etcd.io/bbolt"

	"z-reader/backend/models"
)

var (
	BookCategorySortIndex = []byte("book_category_sort_index")
	BookSearchGramCounts  = []byte("book_search_gram_counts")
	BookMissingHashIndex  = []byte("book_missing_hash_index")
)

func bookCategorySortPrefix(userID, category, sortKey string) []byte {
	return makeBookCategorySortPrefix(userID, strings.TrimSpace(category), sortKey, 0)
}

func makeBookCategorySortPrefix(userID, category, sortKey string, suffixLen int) []byte {
	prefixLen := len(sortKey) + len(userID) + base64.RawURLEncoding.EncodedLen(len(category)) + 3*len(bookSortSeparator)
	key := make([]byte, 0, prefixLen+suffixLen)
	key = append(key, sortKey...)
	key = append(key, bookSortSeparator...)
	key = append(key, userID...)
	key = append(key, bookSortSeparator...)
	key = base64.RawURLEncoding.AppendEncode(key, []byte(category))
	return append(key, bookSortSeparator...)
}

func bookCategorySortIndexKey(book *models.Book, sortKey string) []byte {
	return bookCategorySortIndexKeyWithValue(book, sortKey, categoryForBook(book), bookSortValue(book, sortKey))
}

func bookCategorySortIndexKeyWithValue(book *models.Book, sortKey, category, value string) []byte {
	suffixLen := len(value) + len(bookSortSeparator) + len(book.ID)
	key := makeBookCategorySortPrefix(book.UserID, category, sortKey, suffixLen)
	key = append(key, value...)
	key = append(key, bookSortSeparator...)
	return append(key, book.ID...)
}

// Membership entries share the content bucket with its O(1) canonical lookup.
// They let deletion promote a pre-existing duplicate without scanning books.
func bookContentMembershipKey(book *models.Book) []byte {
	size := len(book.UserID) + len(bookSortSeparator) + len(book.ContentHash) + 1 + len(book.ID)
	key := make([]byte, 0, size)
	key = append(key, book.UserID...)
	key = append(key, bookSortSeparator...)
	key = append(key, book.ContentHash...)
	key = append(key, 0)
	return append(key, book.ID...)
}

func adjustBookSearchGramCount(tx *bbolt.Tx, key []byte, delta int) error {
	bucket := tx.Bucket(BookSearchGramCounts)
	if bucket == nil {
		return nil
	} // Migrations 6–9 predate the counts bucket.
	count := bookSearchGramCount(bucket, key) + delta
	if count <= 0 {
		return bucket.Delete(key)
	}
	return putBookSearchGramCount(bucket, key, count)
}

func putBookSearchGramCount(bucket *bbolt.Bucket, key []byte, count int) error {
	var data [8]byte
	binary.BigEndian.PutUint64(data[:], uint64(count))
	return bucket.Put(key, data[:])
}

func bookSearchGramCount(bucket *bbolt.Bucket, key []byte) int {
	data := bucket.Get(key)
	if len(data) != 8 {
		return 0
	}
	return int(binary.BigEndian.Uint64(data))
}

func trackMissingBookHash(tx *bbolt.Tx, book *models.Book) error {
	bucket := tx.Bucket(BookMissingHashIndex)
	if bucket == nil || book.ID == "" {
		return nil
	}
	key := bookSearchIndexKey(book.UserID, book.ID)
	if book.ContentHash != "" {
		return bucket.Delete(key)
	}
	return bucket.Put(key, []byte(book.ID))
}

func rebuildMissingBookHashIndex(tx *bbolt.Tx) error {
	if _, err := recreateBucket(tx, BookMissingHashIndex); err != nil {
		return err
	}
	return forEachBook(tx, func(book *models.Book) error {
		return trackMissingBookHash(tx, book)
	})
}

func rebuildLibraryQueryIndexes(tx *bbolt.Tx) error {
	for _, name := range [][]byte{BookCategorySortIndex, BookSearchGramCounts} {
		if _, err := tx.CreateBucketIfNotExists(name); err != nil {
			return err
		}
	}
	// Rebuild also repairs derived data left stale by older category bulk updates.
	for _, rebuild := range []func(*bbolt.Tx) error{
		rebuildBookSortIndex, rebuildBookSearchIndex, rebuildBookSearchGramIndex,
		rebuildLibrarySummaryIndex, rebuildBookContentIndex, rebuildMissingBookHashIndex,
	} {
		if err := rebuild(tx); err != nil {
			return err
		}
	}
	return nil
}

// ListBooksMissingHash reads a bounded durable backlog page. A nil user selects
// all owners for startup backfill; an empty owner is a valid legacy owner.
func (db *DB) ListBooksMissingHash(userID *string, cursor string, limit int) ([]models.Book, string, error) {
	books := make([]models.Book, 0, max(0, limit))
	if limit <= 0 {
		return books, "", nil
	}
	var next string
	err := db.View(func(tx *bbolt.Tx) error {
		var prefix []byte
		if userID != nil {
			prefix = []byte(*userID + bookSortSeparator)
		}
		start := prefix
		if cursor != "" {
			start = []byte(cursor)
		}
		c := tx.Bucket(BookMissingHashIndex).Cursor()
		for key, id := c.Seek(start); key != nil && (prefix == nil || bytes.HasPrefix(key, prefix)); key, id = c.Next() {
			if string(key) == cursor {
				continue
			}
			if len(books) == limit {
				return nil
			}
			next = string(key)
			data := tx.Bucket(BooksBucket).Get(id)
			if data == nil {
				continue
			}
			var book models.Book
			if err := book.UnmarshalDB(data); err != nil {
				return err
			}
			if book.ContentHash == "" {
				books = append(books, book)
			}
		}
		next = ""
		return nil
	})
	return books, next, err
}

// BackfillBookContentHashes commits one bounded worker batch with a single
// durable sync, refreshing each record to preserve concurrent metadata edits.
func (db *DB) BackfillBookContentHashes(hashes []models.Book) error {
	if len(hashes) == 0 {
		return nil
	}
	return db.Update(func(tx *bbolt.Tx) error {
		books := tx.Bucket(BooksBucket)
		for _, snapshot := range hashes {
			if snapshot.ContentHash == "" {
				continue
			}
			data := books.Get([]byte(snapshot.ID))
			if data == nil {
				continue
			}
			var book models.Book
			if err := book.UnmarshalDB(data); err != nil {
				return err
			}
			if book.UserID != snapshot.UserID || book.Filename != snapshot.Filename || book.ContentHash != "" {
				continue
			}
			book.ContentHash = snapshot.ContentHash
			updated, err := book.MarshalDB()
			if err != nil {
				return err
			}
			if err := books.Put([]byte(book.ID), updated); err != nil {
				return err
			}
			if err := addBookToContentIndex(tx, &book); err != nil {
				return err
			}
		}
		return nil
	})
}

// ListBooksForIDs returns only owned records in request order in one transaction.
func (db *DB) ListBooksForIDs(userID string, ids []string) ([]models.Book, error) {
	books := make([]models.Book, 0, len(ids))
	err := db.View(func(tx *bbolt.Tx) error {
		bookBucket, index := tx.Bucket(BooksBucket), tx.Bucket(UserBooksIndex)
		var book models.Book
		for _, id := range uniqueNonEmptyStrings(ids) {
			err := readIndexedOwnedBook(bookBucket, index, id, userID, &book)
			if err == ErrNotFound {
				continue
			}
			if err != nil {
				return err
			}
			books = append(books, book)
		}
		return nil
	})
	return books, err
}

func updateBookSortKey(tx *bbolt.Tx, oldBook, book *models.Book, sortKey string) error {
	oldValue, value := bookSortValue(oldBook, sortKey), bookSortValue(book, sortKey)
	id := []byte(book.ID)
	oldKey := bookSortIndexKeyWithValue(oldBook, sortKey, oldValue)
	newKey := bookSortIndexKeyWithValue(book, sortKey, value)
	if !bytes.Equal(oldKey, newKey) {
		bucket := tx.Bucket(BookSortIndex)
		if err := bucket.Delete(oldKey); err != nil {
			return err
		}
		if err := bucket.Put(newKey, id); err != nil {
			return err
		}
	}
	if oldValue != value {
		bucket := tx.Bucket(BookCategorySortIndex)
		if err := writeCollectionSortKeys(bucket, oldBook, sortKey, oldValue, nil); err != nil {
			return err
		}
		if err := writeCollectionSortKeys(bucket, book, sortKey, value, id); err != nil {
			return err
		}
	}
	oldKey = bookCategorySortIndexKeyWithValue(oldBook, sortKey, categoryForBook(oldBook), oldValue)
	newKey = bookCategorySortIndexKeyWithValue(book, sortKey, categoryForBook(book), value)
	if !bytes.Equal(oldKey, newKey) {
		bucket := tx.Bucket(BookCategorySortIndex)
		if err := bucket.Delete(oldKey); err != nil {
			return err
		}
		if err := bucket.Put(newKey, id); err != nil {
			return err
		}
	}
	return nil
}

func updateBookCategorySortKeys(tx *bbolt.Tx, book *models.Book, from, to string) error {
	if book.UserID == "" || book.ID == "" {
		return nil
	}
	allBooks, byCategory := tx.Bucket(BookSortIndex), tx.Bucket(BookCategorySortIndex)
	id := []byte(book.ID)
	for _, sortKey := range supportedBookSorts {
		value := bookSortValue(book, sortKey)
		key := bookSortIndexKeyWithValue(book, sortKey, value)
		// Only rebuild an all-books entry if it is missing or incorrect.
		if !bytes.Equal(allBooks.Get(key), id) {
			if err := allBooks.Put(key, id); err != nil {
				return err
			}
		}
		if byCategory != nil {
			newKey := bookCategorySortIndexKeyWithValue(book, sortKey, to, value)
			if from != to {
				oldKey := bookCategorySortIndexKeyWithValue(book, sortKey, from, value)
				if err := byCategory.Delete(oldKey); err != nil {
					return err
				}
			} else if bytes.Equal(byCategory.Get(newKey), id) {
				continue
			}
			if err := byCategory.Put(newKey, id); err != nil {
				return err
			}
		}
	}
	return nil
}

func updateBooksCategoryInTx(
	tx *bbolt.Tx, ids []string, userID string, category *string, includeBooks bool,
) ([]models.Book, error) {
	updatedBooks := []models.Book{}

	booksBucket := tx.Bucket(BooksBucket)
	normalizedCategory := normalizeCategoryName(category)
	var (
		summary     *BookLibrarySummary
		countDeltas map[string]int
	)
	for _, id := range uniqueNonEmptyStrings(ids) {
		book, err := getOwnedBookInTx(tx, id, userID)
		if err != nil {
			return nil, err
		}
		oldCategory := categoryForBook(book)
		targetCategory := ""
		if normalizedCategory != nil {
			targetCategory = *normalizedCategory
		}
		if oldCategory == targetCategory {
			if includeBooks {
				updatedBooks = append(updatedBooks, *book)
			}
			continue
		}
		if summary == nil && userID != "" {
			current, err := loadLibrarySummary(tx, userID)
			if err != nil {
				return nil, err
			}
			summary = &current
		}
		if countDeltas == nil {
			countDeltas = make(map[string]int)
		}
		if summary != nil {
			summary.adjustCount(oldCategory, -1)
		}
		oldSearchText := bookSearchText(book)
		book.Category = normalizedCategory
		data, err := book.MarshalDB()
		if err != nil {
			return nil, err
		}
		if err := booksBucket.Put([]byte(book.ID), data); err != nil {
			return nil, err
		}
		searchText := bookSearchText(book)
		if err := addBookToSearchIndex(tx, book, searchText); err != nil {
			return nil, err
		}
		newCategory := categoryForBook(book)
		if err := updateBookCategorySortKeys(tx, book, oldCategory, newCategory); err != nil {
			return nil, err
		}
		if err := replaceBookSearchGramsWithDeltas(tx, book, oldSearchText, searchText, countDeltas); err != nil {
			return nil, err
		}
		if summary != nil {
			summary.adjustCount(newCategory, 1)
		}
		if includeBooks {
			updatedBooks = append(updatedBooks, *book)
		}
	}
	if len(countDeltas) > 0 {
		if err := flushBookSearchGramCountDeltas(tx, countDeltas); err != nil {
			return nil, err
		}
	}
	if summary != nil {
		if err := saveLibrarySummary(tx, userID, *summary); err != nil {
			return nil, err
		}
	}
	return updatedBooks, nil
}

// RenameBookCategory operates on every owned book in the indexed source
// category. All book records, search indexes and summary changes commit together.
func (db *DB) RenameBookCategory(userID, from string, to *string) ([]string, error) {
	ids := []string{}
	from = strings.TrimSpace(from)
	if userID == "" || from == "" {
		return ids, nil
	}
	err := db.Update(func(tx *bbolt.Tx) error {
		prefix := bookCategorySortPrefix(userID, from, "title")
		cursor := tx.Bucket(BookCategorySortIndex).Cursor()
		for key, id := cursor.Seek(prefix); key != nil && bytes.HasPrefix(key, prefix); key, id = cursor.Next() {
			ids = append(ids, string(id))
		}
		_, err := updateBooksCategoryInTx(tx, ids, userID, to, false)
		return err
	})
	if err == nil && len(ids) > 0 {
		db.bumpSummaryRev()
	}
	return ids, err
}
