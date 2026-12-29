package storage

import (
	"bytes"
	"math"
	"slices"
	"strconv"
	"strings"
	"time"

	"go.etcd.io/bbolt"

	"z-reader/backend/models"
)

const bookSortSeparator = "\x00"

var supportedBookSorts = []string{"recent_read", "recent_added", "title", "author", "series"}

func NormalizeBookSort(sortKey string) string {
	if slices.Contains(supportedBookSorts, sortKey) {
		return sortKey
	}
	return "recent_read"
}

func bookSortValue(book *models.Book, sortKey string) string {
	switch sortKey {
	case "title":
		return strings.ReplaceAll(strings.ToLower(strings.TrimSpace(book.Title)), bookSortSeparator, "")
	case "author":
		return strings.ReplaceAll(strings.ToLower(strings.TrimSpace(book.Author)), bookSortSeparator, "")
	case "recent_added":
		return invertedBookTimestamp(book.CreatedAt)
	case "series":
		// The cursor reserves NUL. The other control separator sorts before
		// every valid series character, including when names share a prefix.
		title := bookSortValue(book, "title")
		if book.Series == "" {
			return "1" + title
		}
		order := int64(book.SeriesIndex)
		if order == 0 {
			order = math.MaxInt64
		}
		var buf [len(zeroIndexTimestamp)]byte
		return "0" + book.Series + "\x01" + string(appendIndexTimestamp(buf[:0], order)) + "\x01" + title
	default:
		return invertedBookTimestamp(bookRecentReadAt(book))
	}
}

func bookRecentReadAt(book *models.Book) time.Time {
	if book.LastReadAt != nil {
		return *book.LastReadAt
	}
	return book.CreatedAt
}

func sameBookSortInputs(a, b *models.Book) bool {
	return a.Title == b.Title && a.Author == b.Author &&
		a.Series == b.Series && a.SeriesIndex == b.SeriesIndex && slices.Equal(a.Tags, b.Tags) &&
		a.CreatedAt.UnixNano() == b.CreatedAt.UnixNano() &&
		bookRecentReadAt(a).UnixNano() == bookRecentReadAt(b).UnixNano()
}

func invertedBookTimestamp(value time.Time) string {
	var buf [len(zeroIndexTimestamp)]byte
	return string(appendIndexTimestamp(buf[:0], math.MaxInt64-max(0, value.UnixNano())))
}

const zeroIndexTimestamp = "0000000000000000000"

// appendIndexTimestamp encodes a nonnegative int64 as 19 decimal digits.
// The fixed width preserves the bytewise ordering of existing index keys.
func appendIndexTimestamp(key []byte, timestamp int64) []byte {
	var digits [len(zeroIndexTimestamp)]byte
	encoded := strconv.AppendInt(digits[:0], timestamp, 10)
	key = append(key, zeroIndexTimestamp[:len(zeroIndexTimestamp)-len(encoded)]...)
	return append(key, encoded...)
}

func bookSortIndexKey(book *models.Book, sortKey string) []byte {
	return bookSortIndexKeyWithValue(book, sortKey, bookSortValue(book, sortKey))
}

func bookSortIndexKeyWithValue(book *models.Book, sortKey, value string) []byte {
	size := len(sortKey) + len(book.UserID) + len(value) + len(book.ID) + 3*len(bookSortSeparator)
	key := make([]byte, 0, size)
	key = append(key, sortKey...)
	key = append(key, bookSortSeparator...)
	key = append(key, book.UserID...)
	key = append(key, bookSortSeparator...)
	key = append(key, value...)
	key = append(key, bookSortSeparator...)
	return append(key, book.ID...)
}

func addBookToSortIndex(tx *bbolt.Tx, book *models.Book) error {
	if book.UserID == "" || book.ID == "" {
		return nil
	}
	return writeBookSortKeys(tx, book, supportedBookSorts, []byte(book.ID))
}

func removeBookFromSortIndex(tx *bbolt.Tx, book *models.Book) error {
	if book.UserID == "" || book.ID == "" {
		return nil
	}
	return writeBookSortKeys(tx, book, supportedBookSorts, nil)
}

// A nil id removes all corresponding entries. Every ordering uses the same
// suffix in the full shelf, category, series and tag indexes.
func writeBookSortKeys(tx *bbolt.Tx, book *models.Book, sorts []string, id []byte) error {
	bucket, grouped := tx.Bucket(BookSortIndex), tx.Bucket(BookCategorySortIndex)
	category := categoryForBook(book)
	for _, sortKey := range sorts {
		value := bookSortValue(book, sortKey)
		key := bookSortIndexKeyWithValue(book, sortKey, value)
		if err := writeSortEntry(bucket, key, id); err != nil {
			return err
		}
		if grouped == nil { // Migrations before the category index.
			continue
		}
		key = bookCategorySortIndexKeyWithValue(book, sortKey, category, value)
		if err := writeSortEntry(grouped, key, id); err != nil {
			return err
		}
		if err := writeCollectionSortKeys(grouped, book, sortKey, value, id); err != nil {
			return err
		}
	}
	return nil
}

func writeSortEntry(bucket *bbolt.Bucket, key, id []byte) error {
	if id == nil {
		return bucket.Delete(key)
	}
	return bucket.Put(key, id)
}

const (
	seriesSortPrefix = "series/"
	tagSortPrefix    = "tag/"
)

func writeCollectionSortKeys(bucket *bbolt.Bucket, book *models.Book, sortKey, value string, id []byte) error {
	if book.Series != "" {
		key := bookCategorySortIndexKeyWithValue(book, seriesSortPrefix+sortKey, book.Series, value)
		if err := writeSortEntry(bucket, key, id); err != nil {
			return err
		}
	}
	for _, tag := range book.Tags {
		key := bookCategorySortIndexKeyWithValue(book, tagSortPrefix+sortKey, tag, value)
		if err := writeSortEntry(bucket, key, id); err != nil {
			return err
		}
	}
	return nil
}

// Existing books have no series or tags. Add just the new sort order, without
// replacing the existing shelf indexes or rewriting any book records.
func addSeriesSortIndex(tx *bbolt.Tx) error {
	return forEachBook(tx, func(book *models.Book) error {
		if book.UserID == "" || book.ID == "" {
			return nil
		}
		return writeBookSortKeys(tx, book, []string{"series"}, []byte(book.ID))
	})
}

func recreateBucket(tx *bbolt.Tx, name []byte) (*bbolt.Bucket, error) {
	if err := tx.DeleteBucket(name); err != nil && err != bbolt.ErrBucketNotFound {
		return nil, err
	}
	return tx.CreateBucket(name)
}

func forEachBook(tx *bbolt.Tx, fn func(*models.Book) error) error {
	return tx.Bucket(BooksBucket).ForEach(func(_, data []byte) error {
		var book models.Book
		if err := book.UnmarshalDB(data); err != nil {
			return err
		}
		return fn(&book)
	})
}

func rebuildBookSortIndex(tx *bbolt.Tx) error {
	var groupedBucket *bbolt.Bucket
	if tx.Bucket(BookCategorySortIndex) != nil {
		var err error
		groupedBucket, err = recreateBucket(tx, BookCategorySortIndex)
		if err != nil {
			return err
		}
	}
	sortBucket, err := recreateBucket(tx, BookSortIndex)
	if err != nil {
		return err
	}
	var sortEntries []indexKV
	var groupedEntries []indexKV
	if err := forEachBook(tx, func(book *models.Book) error {
		if book.UserID == "" || book.ID == "" {
			return nil
		}
		id := []byte(book.ID)
		category := categoryForBook(book)
		for _, sortKey := range supportedBookSorts {
			value := bookSortValue(book, sortKey)
			sortEntries = append(sortEntries, indexKV{
				key: bookSortIndexKeyWithValue(book, sortKey, value),
				val: id,
			})
			if groupedBucket == nil {
				continue
			}
			groupedEntries = append(groupedEntries, indexKV{
				key: bookCategorySortIndexKeyWithValue(book, sortKey, category, value),
				val: id,
			})
			if book.Series != "" {
				groupedEntries = append(groupedEntries, indexKV{
					key: bookCategorySortIndexKeyWithValue(book, seriesSortPrefix+sortKey, book.Series, value),
					val: id,
				})
			}
			for _, tag := range book.Tags {
				groupedEntries = append(groupedEntries, indexKV{
					key: bookCategorySortIndexKeyWithValue(book, tagSortPrefix+sortKey, tag, value),
					val: id,
				})
			}
		}
		return nil
	}); err != nil {
		return err
	}
	if err := putSortedIndexEntries(sortBucket, sortEntries); err != nil {
		return err
	}
	if groupedBucket != nil {
		if err := putSortedIndexEntries(groupedBucket, groupedEntries); err != nil {
			return err
		}
	}
	if tx.Bucket(BookStatusSortIndex) != nil {
		return rebuildBookStatusSortIndex(tx)
	}
	return nil
}

func bookContentIndexKey(userID, contentHash string) []byte {
	return []byte(userID + bookSortSeparator + contentHash)
}

func addBookToContentIndex(tx *bbolt.Tx, book *models.Book) error {
	if err := trackMissingBookHash(tx, book); err != nil {
		return err
	}
	if book.UserID == "" || book.ID == "" || book.ContentHash == "" {
		return nil
	}
	bucket := tx.Bucket(BookContentIndex)
	key := bookContentIndexKey(book.UserID, book.ContentHash)
	if err := bucket.Put(bookContentMembershipKey(book), []byte(book.ID)); err != nil {
		return err
	}
	if bucket.Get(key) == nil {
		return bucket.Put(key, []byte(book.ID))
	}
	return nil
}

func ensureBookContentIndex(tx *bbolt.Tx, book *models.Book) error {
	id := []byte(book.ID)
	if bucket := tx.Bucket(BookMissingHashIndex); bucket != nil && book.ID != "" {
		missingKey := bookSearchIndexKey(book.UserID, book.ID)
		if book.ContentHash == "" {
			if !bytes.Equal(bucket.Get(missingKey), id) {
				if err := bucket.Put(missingKey, id); err != nil {
					return err
				}
			}
		} else if bucket.Get(missingKey) != nil {
			if err := bucket.Delete(missingKey); err != nil {
				return err
			}
		}
	}
	if book.UserID == "" || book.ID == "" || book.ContentHash == "" {
		return nil
	}
	bucket := tx.Bucket(BookContentIndex)
	membershipKey := bookContentMembershipKey(book)
	if !bytes.Equal(bucket.Get(membershipKey), id) {
		if err := bucket.Put(membershipKey, id); err != nil {
			return err
		}
	}
	canonicalLen := len(book.UserID) + len(bookSortSeparator) + len(book.ContentHash)
	key := membershipKey[:canonicalLen:canonicalLen]
	if len(bucket.Get(key)) == 0 {
		return bucket.Put(key, id)
	}
	return nil
}

func removeBookFromContentIndex(tx *bbolt.Tx, book *models.Book) error {
	if bucket := tx.Bucket(BookMissingHashIndex); bucket != nil {
		if err := bucket.Delete(bookSearchIndexKey(book.UserID, book.ID)); err != nil {
			return err
		}
	}
	if book.UserID == "" || book.ContentHash == "" {
		return nil
	}
	bucket := tx.Bucket(BookContentIndex)
	key := bookContentIndexKey(book.UserID, book.ContentHash)
	if err := bucket.Delete(bookContentMembershipKey(book)); err != nil {
		return err
	}
	if currentID := bucket.Get(key); currentID != nil && string(currentID) != book.ID {
		return nil
	}
	prefix := append(append([]byte(nil), key...), 0)
	if memberKey, id := bucket.Cursor().Seek(prefix); bytes.HasPrefix(memberKey, prefix) {
		return bucket.Put(key, id)
	}
	return bucket.Delete(key)
}

func rebuildBookContentIndex(tx *bbolt.Tx) error {
	if _, err := recreateBucket(tx, BookContentIndex); err != nil {
		return err
	}
	return forEachBook(tx, func(book *models.Book) error {
		// Older databases can contain duplicates. Preserve the first entry; new
		// writes enforce uniqueness through this index.
		if book.ContentHash == "" {
			return nil
		}
		return addBookToContentIndex(tx, book)
	})
}
