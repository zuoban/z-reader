package storage

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"slices"

	"go.etcd.io/bbolt"

	"z-reader/backend/models"
)

const (
	ReadingStatusUnread   = "unread"
	ReadingStatusReading  = "reading"
	ReadingStatusFinished = "finished"

	statusIndexKindStatus    = "s"
	statusIndexKindFavorite  = "f"
	statusIndexKindFavStatus = "fs"
	statusIndexKindCount     = "c"
)

func progressReadingStatus(percentage float64) string {
	if percentage >= 100 {
		return ReadingStatusFinished
	}
	if percentage > 0 {
		return ReadingStatusReading
	}
	return ReadingStatusUnread
}

func effectiveReadingStatusWithProgress(book *models.Book, progress *models.Progress) string {
	if book.ReadingStatus != "" {
		return book.ReadingStatus
	}
	if progress == nil {
		return ReadingStatusUnread
	}
	return progressReadingStatus(progress.Percentage)
}

func effectiveReadingStatusInTx(tx *bbolt.Tx, book *models.Book) (string, error) {
	if book.ReadingStatus != "" {
		return book.ReadingStatus, nil
	}
	// Read only the percentage, in the same snapshot as the sort index and book.
	var progress struct {
		Percentage float64 `json:"percentage"`
	}
	if data := tx.Bucket(ProgressBucket).Get(progressKey(book.UserID, book.ID)); data != nil {
		if err := json.Unmarshal(data, &progress); err != nil {
			return "", err
		}
	}
	return progressReadingStatus(progress.Percentage), nil
}

func sameBookSortValues(a, b *models.Book) bool {
	return a.Title == b.Title && a.Author == b.Author &&
		a.Series == b.Series && a.SeriesIndex == b.SeriesIndex &&
		a.CreatedAt.UnixNano() == b.CreatedAt.UnixNano() &&
		bookRecentReadAt(a).UnixNano() == bookRecentReadAt(b).UnixNano()
}

func makeBookStatusSortPrefix(kind, sortKey, userID, status string, suffixLen int) []byte {
	statusEncodedLen := base64.RawURLEncoding.EncodedLen(len(status))
	prefixLen := len(kind) + len(sortKey) + len(userID) + statusEncodedLen + 4*len(bookSortSeparator)
	key := make([]byte, 0, prefixLen+suffixLen)
	key = append(key, kind...)
	key = append(key, bookSortSeparator...)
	key = append(key, sortKey...)
	key = append(key, bookSortSeparator...)
	key = append(key, userID...)
	key = append(key, bookSortSeparator...)
	key = base64.RawURLEncoding.AppendEncode(key, []byte(status))
	return append(key, bookSortSeparator...)
}

func bookStatusSortPrefix(userID, status, sortKey string) []byte {
	return makeBookStatusSortPrefix(statusIndexKindStatus, sortKey, userID, status, 0)
}

func bookFavStatusSortPrefix(userID, status, sortKey string) []byte {
	return makeBookStatusSortPrefix(statusIndexKindFavStatus, sortKey, userID, status, 0)
}

func makeBookFavoriteSortPrefix(sortKey, userID string, suffixLen int) []byte {
	prefixLen := len(statusIndexKindFavorite) + len(sortKey) + len(userID) + 3*len(bookSortSeparator)
	key := make([]byte, 0, prefixLen+suffixLen)
	key = append(key, statusIndexKindFavorite...)
	key = append(key, bookSortSeparator...)
	key = append(key, sortKey...)
	key = append(key, bookSortSeparator...)
	key = append(key, userID...)
	return append(key, bookSortSeparator...)
}

func bookFavoriteSortPrefix(userID, sortKey string) []byte {
	return makeBookFavoriteSortPrefix(sortKey, userID, 0)
}

func bookStatusSortIndexKeyWithValue(book *models.Book, sortKey, status, value string) []byte {
	suffixLen := len(value) + len(bookSortSeparator) + len(book.ID)
	key := makeBookStatusSortPrefix(statusIndexKindStatus, sortKey, book.UserID, status, suffixLen)
	key = append(key, value...)
	key = append(key, bookSortSeparator...)
	return append(key, book.ID...)
}

func bookFavoriteSortIndexKeyWithValue(book *models.Book, sortKey, value string) []byte {
	suffixLen := len(value) + len(bookSortSeparator) + len(book.ID)
	key := makeBookFavoriteSortPrefix(sortKey, book.UserID, suffixLen)
	key = append(key, value...)
	key = append(key, bookSortSeparator...)
	return append(key, book.ID...)
}

func bookFavStatusSortIndexKeyWithValue(book *models.Book, sortKey, status, value string) []byte {
	suffixLen := len(value) + len(bookSortSeparator) + len(book.ID)
	key := makeBookStatusSortPrefix(statusIndexKindFavStatus, sortKey, book.UserID, status, suffixLen)
	key = append(key, value...)
	key = append(key, bookSortSeparator...)
	return append(key, book.ID...)
}

func bookFavoriteCountKey(userID string) []byte {
	size := len(statusIndexKindCount) + len(userID) + len(statusIndexKindFavorite) + 2*len(bookSortSeparator)
	key := make([]byte, 0, size)
	key = append(key, statusIndexKindCount...)
	key = append(key, bookSortSeparator...)
	key = append(key, userID...)
	key = append(key, bookSortSeparator...)
	return append(key, statusIndexKindFavorite...)
}

func bookStatusCountKey(userID, status string) []byte {
	return makeBookStatusCountKey(userID, statusIndexKindStatus, status)
}

func bookFavStatusCountKey(userID, status string) []byte {
	return makeBookStatusCountKey(userID, statusIndexKindFavStatus, status)
}

func makeBookStatusCountKey(userID, kind, status string) []byte {
	statusEncodedLen := base64.RawURLEncoding.EncodedLen(len(status))
	size := len(statusIndexKindCount) + len(userID) + len(kind) + statusEncodedLen + 3*len(bookSortSeparator)
	key := make([]byte, 0, size)
	key = append(key, statusIndexKindCount...)
	key = append(key, bookSortSeparator...)
	key = append(key, userID...)
	key = append(key, bookSortSeparator...)
	key = append(key, kind...)
	key = append(key, bookSortSeparator...)
	return base64.RawURLEncoding.AppendEncode(key, []byte(status))
}

func getStatusCount(bucket *bbolt.Bucket, key []byte) int {
	if bucket == nil {
		return 0
	}
	data := bucket.Get(key)
	if len(data) != 8 {
		return 0
	}
	return int(binary.BigEndian.Uint64(data))
}

func putStatusCount(bucket *bbolt.Bucket, key []byte, count int) error {
	if count <= 0 {
		return bucket.Delete(key)
	}
	var data [8]byte
	binary.BigEndian.PutUint64(data[:], uint64(count))
	return bucket.Put(key, data[:])
}

func adjustStatusCount(bucket *bbolt.Bucket, key []byte, delta int) error {
	if delta == 0 {
		return nil
	}
	return putStatusCount(bucket, key, getStatusCount(bucket, key)+delta)
}

func writeBookStatusSortKeys(bucket *bbolt.Bucket, book *models.Book, status string, sorts []string, id []byte) error {
	for _, sortKey := range sorts {
		value := bookSortValue(book, sortKey)
		if err := writeSortEntry(bucket, bookStatusSortIndexKeyWithValue(book, sortKey, status, value), id); err != nil {
			return err
		}
		if book.Favorite {
			if err := writeSortEntry(bucket, bookFavoriteSortIndexKeyWithValue(book, sortKey, value), id); err != nil {
				return err
			}
			if err := writeSortEntry(bucket, bookFavStatusSortIndexKeyWithValue(book, sortKey, status, value), id); err != nil {
				return err
			}
		}
	}
	return nil
}

func writeBookFavoriteSortKeys(bucket *bbolt.Bucket, book *models.Book, status string, sorts []string, id []byte) error {
	for _, sortKey := range sorts {
		value := bookSortValue(book, sortKey)
		if err := writeSortEntry(bucket, bookFavoriteSortIndexKeyWithValue(book, sortKey, value), id); err != nil {
			return err
		}
		if err := writeSortEntry(bucket, bookFavStatusSortIndexKeyWithValue(book, sortKey, status, value), id); err != nil {
			return err
		}
	}
	return nil
}

func adjustBookStatusCounts(bucket *bbolt.Bucket, book *models.Book, status string, delta int) error {
	if err := adjustStatusCount(bucket, bookStatusCountKey(book.UserID, status), delta); err != nil {
		return err
	}
	if book.Favorite {
		if err := adjustStatusCount(bucket, bookFavoriteCountKey(book.UserID), delta); err != nil {
			return err
		}
		if err := adjustStatusCount(bucket, bookFavStatusCountKey(book.UserID, status), delta); err != nil {
			return err
		}
	}
	return nil
}

func addBookToStatusSortIndex(tx *bbolt.Tx, book *models.Book, status string) error {
	if book.UserID == "" || book.ID == "" {
		return nil
	}
	bucket := tx.Bucket(BookStatusSortIndex)
	if bucket == nil {
		return nil
	}
	if err := writeBookStatusSortKeys(bucket, book, status, supportedBookSorts, []byte(book.ID)); err != nil {
		return err
	}
	return adjustBookStatusCounts(bucket, book, status, 1)
}

func removeBookFromStatusSortIndex(tx *bbolt.Tx, book *models.Book, status string) error {
	if book.UserID == "" || book.ID == "" {
		return nil
	}
	bucket := tx.Bucket(BookStatusSortIndex)
	if bucket == nil {
		return nil
	}
	if err := writeBookStatusSortKeys(bucket, book, status, supportedBookSorts, nil); err != nil {
		return err
	}
	return adjustBookStatusCounts(bucket, book, status, -1)
}

func ensureBookStatusSortKeys(bucket *bbolt.Bucket, book *models.Book, status string) error {
	id := []byte(book.ID)
	for _, sortKey := range supportedBookSorts {
		value := bookSortValue(book, sortKey)
		key := bookStatusSortIndexKeyWithValue(book, sortKey, status, value)
		if !bytes.Equal(bucket.Get(key), id) {
			if err := bucket.Put(key, id); err != nil {
				return err
			}
		}
		if book.Favorite {
			favKey := bookFavoriteSortIndexKeyWithValue(book, sortKey, value)
			if !bytes.Equal(bucket.Get(favKey), id) {
				if err := bucket.Put(favKey, id); err != nil {
					return err
				}
			}
			favStatusKey := bookFavStatusSortIndexKeyWithValue(book, sortKey, status, value)
			if !bytes.Equal(bucket.Get(favStatusKey), id) {
				if err := bucket.Put(favStatusKey, id); err != nil {
					return err
				}
			}
		}
	}
	return nil
}

func updateBookStatusSortIndexInTx(tx *bbolt.Tx, book, oldBook *models.Book) error {
	bucket := tx.Bucket(BookStatusSortIndex)
	if bucket == nil {
		return nil
	}
	if oldBook == nil {
		status, err := effectiveReadingStatusInTx(tx, book)
		if err != nil {
			return err
		}
		return addBookToStatusSortIndex(tx, book, status)
	}
	if oldBook.UserID != book.UserID || oldBook.ID != book.ID {
		oldStatus, err := effectiveReadingStatusInTx(tx, oldBook)
		if err != nil {
			return err
		}
		newStatus, err := effectiveReadingStatusInTx(tx, book)
		if err != nil {
			return err
		}
		if err := removeBookFromStatusSortIndex(tx, oldBook, oldStatus); err != nil {
			return err
		}
		return addBookToStatusSortIndex(tx, book, newStatus)
	}
	if book.UserID == "" || book.ID == "" {
		return nil
	}

	var oldStatus, newStatus string
	var err error
	if oldBook.ReadingStatus == book.ReadingStatus {
		newStatus, err = effectiveReadingStatusInTx(tx, book)
		if err != nil {
			return err
		}
		oldStatus = newStatus
	} else {
		oldStatus, err = effectiveReadingStatusInTx(tx, oldBook)
		if err != nil {
			return err
		}
		newStatus, err = effectiveReadingStatusInTx(tx, book)
		if err != nil {
			return err
		}
	}

	sameStatus := oldStatus == newStatus
	sameFavorite := oldBook.Favorite == book.Favorite
	sameSorts := sameBookSortValues(oldBook, book)

	if sameStatus && sameFavorite && sameSorts {
		return ensureBookStatusSortKeys(bucket, book, newStatus)
	}
	if sameStatus && sameFavorite && !sameSorts {
		id := []byte(book.ID)
		for _, sortKey := range supportedBookSorts {
			oldVal, newVal := bookSortValue(oldBook, sortKey), bookSortValue(book, sortKey)
			if oldVal == newVal {
				continue
			}
			if err := bucket.Delete(bookStatusSortIndexKeyWithValue(oldBook, sortKey, oldStatus, oldVal)); err != nil {
				return err
			}
			if err := bucket.Put(bookStatusSortIndexKeyWithValue(book, sortKey, newStatus, newVal), id); err != nil {
				return err
			}
			if book.Favorite {
				if err := bucket.Delete(bookFavoriteSortIndexKeyWithValue(oldBook, sortKey, oldVal)); err != nil {
					return err
				}
				if err := bucket.Put(bookFavoriteSortIndexKeyWithValue(book, sortKey, newVal), id); err != nil {
					return err
				}
				if err := bucket.Delete(bookFavStatusSortIndexKeyWithValue(oldBook, sortKey, oldStatus, oldVal)); err != nil {
					return err
				}
				if err := bucket.Put(bookFavStatusSortIndexKeyWithValue(book, sortKey, newStatus, newVal), id); err != nil {
					return err
				}
			}
		}
		return nil
	}
	if sameStatus && sameSorts && !sameFavorite {
		var id []byte
		delta := -1
		if book.Favorite {
			id = []byte(book.ID)
			delta = 1
		}
		if err := writeBookFavoriteSortKeys(bucket, book, newStatus, supportedBookSorts, id); err != nil {
			return err
		}
		if err := adjustStatusCount(bucket, bookFavoriteCountKey(book.UserID), delta); err != nil {
			return err
		}
		return adjustStatusCount(bucket, bookFavStatusCountKey(book.UserID, newStatus), delta)
	}

	if err := removeBookFromStatusSortIndex(tx, oldBook, oldStatus); err != nil {
		return err
	}
	return addBookToStatusSortIndex(tx, book, newStatus)
}

func updateBookStatusForProgressInTx(
	tx *bbolt.Tx, oldBook, book *models.Book, oldStatus, newStatus string, lastReadChanged bool,
) error {
	if book.UserID == "" || book.ID == "" {
		return nil
	}
	bucket := tx.Bucket(BookStatusSortIndex)
	if bucket == nil {
		return nil
	}
	id := []byte(book.ID)
	if oldStatus == newStatus {
		if !lastReadChanged {
			return nil
		}
		oldVal, newVal := bookSortValue(oldBook, "recent_read"), bookSortValue(book, "recent_read")
		if oldVal == newVal {
			return nil
		}
		if err := bucket.Delete(bookStatusSortIndexKeyWithValue(oldBook, "recent_read", oldStatus, oldVal)); err != nil {
			return err
		}
		if err := bucket.Put(bookStatusSortIndexKeyWithValue(book, "recent_read", newStatus, newVal), id); err != nil {
			return err
		}
		if book.Favorite {
			if err := bucket.Delete(bookFavoriteSortIndexKeyWithValue(oldBook, "recent_read", oldVal)); err != nil {
				return err
			}
			if err := bucket.Put(bookFavoriteSortIndexKeyWithValue(book, "recent_read", newVal), id); err != nil {
				return err
			}
			if err := bucket.Delete(bookFavStatusSortIndexKeyWithValue(oldBook, "recent_read", oldStatus, oldVal)); err != nil {
				return err
			}
			if err := bucket.Put(bookFavStatusSortIndexKeyWithValue(book, "recent_read", newStatus, newVal), id); err != nil {
				return err
			}
		}
		return nil
	}

	for _, sortKey := range supportedBookSorts {
		oldVal := bookSortValue(oldBook, sortKey)
		newVal := oldVal
		if lastReadChanged && sortKey == "recent_read" {
			newVal = bookSortValue(book, sortKey)
		}
		if err := bucket.Delete(bookStatusSortIndexKeyWithValue(oldBook, sortKey, oldStatus, oldVal)); err != nil {
			return err
		}
		if err := bucket.Put(bookStatusSortIndexKeyWithValue(book, sortKey, newStatus, newVal), id); err != nil {
			return err
		}
		if book.Favorite {
			if err := bucket.Delete(bookFavStatusSortIndexKeyWithValue(oldBook, sortKey, oldStatus, oldVal)); err != nil {
				return err
			}
			if err := bucket.Put(bookFavStatusSortIndexKeyWithValue(book, sortKey, newStatus, newVal), id); err != nil {
				return err
			}
			if oldVal != newVal {
				if err := bucket.Delete(bookFavoriteSortIndexKeyWithValue(oldBook, sortKey, oldVal)); err != nil {
					return err
				}
				if err := bucket.Put(bookFavoriteSortIndexKeyWithValue(book, sortKey, newVal), id); err != nil {
					return err
				}
			}
		}
	}

	if err := adjustStatusCount(bucket, bookStatusCountKey(book.UserID, oldStatus), -1); err != nil {
		return err
	}
	if err := adjustStatusCount(bucket, bookStatusCountKey(book.UserID, newStatus), 1); err != nil {
		return err
	}
	if book.Favorite {
		if err := adjustStatusCount(bucket, bookFavStatusCountKey(book.UserID, oldStatus), -1); err != nil {
			return err
		}
		if err := adjustStatusCount(bucket, bookFavStatusCountKey(book.UserID, newStatus), 1); err != nil {
			return err
		}
	}
	return nil
}

type indexKV struct {
	key []byte
	val []byte
}

func putSortedIndexEntries(bucket *bbolt.Bucket, entries []indexKV) error {
	// Inserting into a freshly created bbolt bucket in ascending key order avoids
	// O(N^2) in-memory slice shifts for reverse-ordered inverted timestamp keys.
	slices.SortFunc(entries, func(a, b indexKV) int {
		return bytes.Compare(a.key, b.key)
	})
	for _, entry := range entries {
		if err := bucket.Put(entry.key, entry.val); err != nil {
			return err
		}
	}
	return nil
}

func rebuildBookStatusSortIndex(tx *bbolt.Tx) error {
	bucket, err := recreateBucket(tx, BookStatusSortIndex)
	if err != nil {
		return err
	}
	var entries []indexKV
	counts := make(map[string]int)
	if err := forEachBook(tx, func(book *models.Book) error {
		if book.UserID == "" || book.ID == "" {
			return nil
		}
		status, err := effectiveReadingStatusInTx(tx, book)
		if err != nil {
			return err
		}
		id := []byte(book.ID)
		for _, sortKey := range supportedBookSorts {
			value := bookSortValue(book, sortKey)
			entries = append(entries, indexKV{
				key: bookStatusSortIndexKeyWithValue(book, sortKey, status, value),
				val: id,
			})
			if book.Favorite {
				entries = append(entries,
					indexKV{key: bookFavoriteSortIndexKeyWithValue(book, sortKey, value), val: id},
					indexKV{key: bookFavStatusSortIndexKeyWithValue(book, sortKey, status, value), val: id},
				)
			}
		}
		counts[string(bookStatusCountKey(book.UserID, status))]++
		if book.Favorite {
			counts[string(bookFavoriteCountKey(book.UserID))]++
			counts[string(bookFavStatusCountKey(book.UserID, status))]++
		}
		return nil
	}); err != nil {
		return err
	}
	for key, count := range counts {
		if count <= 0 {
			continue
		}
		var data [8]byte
		binary.BigEndian.PutUint64(data[:], uint64(count))
		val := make([]byte, 8)
		copy(val, data[:])
		entries = append(entries, indexKV{key: []byte(key), val: val})
	}
	return putSortedIndexEntries(bucket, entries)
}
