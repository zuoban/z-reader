package storage

import (
	"bytes"
	"encoding/json"
	"time"

	"go.etcd.io/bbolt"

	"z-reader/backend/models"
)

func progressKey(userID string, bookID string) []byte {
	return []byte(userID + ":" + bookID)
}

func progressTimeIndexPrefix(userID string) []byte {
	return []byte(userID + bookSortSeparator)
}

func progressTimeIndexKey(progress *models.Progress) []byte {
	key := make([]byte, 0, len(progress.UserID)+len(zeroIndexTimestamp)+2*len(bookSortSeparator)+len(progress.BookID))
	key = append(key, progress.UserID...)
	key = append(key, bookSortSeparator...)
	key = appendIndexTimestamp(key, max(0, progress.UpdatedAt.UnixNano()))
	key = append(key, bookSortSeparator...)
	return append(key, progress.BookID...)
}

func addProgressToTimeIndex(tx *bbolt.Tx, progress *models.Progress) error {
	if progress.UserID == "" || progress.BookID == "" {
		return nil
	}
	return tx.Bucket(ProgressTimeIndex).Put(progressTimeIndexKey(progress), []byte(progress.BookID))
}

func removeProgressFromTimeIndex(tx *bbolt.Tx, progress *models.Progress) error {
	if progress.UserID == "" || progress.BookID == "" {
		return nil
	}
	return tx.Bucket(ProgressTimeIndex).Delete(progressTimeIndexKey(progress))
}

func rebuildProgressTimeIndex(tx *bbolt.Tx) error {
	if _, err := recreateBucket(tx, ProgressTimeIndex); err != nil {
		return err
	}
	progressBucket := tx.Bucket(ProgressBucket)
	return progressBucket.ForEach(func(_, data []byte) error {
		var progress models.Progress
		if err := json.Unmarshal(data, &progress); err != nil {
			return err
		}
		return addProgressToTimeIndex(tx, &progress)
	})
}

// SaveProgressIfCurrent validates and writes in one transaction so ownership,
// optimistic concurrency, the book timestamp and progress indexes stay atomic.
func (db *DB) SaveProgressIfCurrent(progress *models.Progress, userID string, expectedUpdatedAt *time.Time) error {
	_, err := db.saveProgress(progress, userID, expectedUpdatedAt, false)
	return err
}

// SaveProgressIfCurrentWithConflict returns the existing stored progress on
// ErrProgressConflict so callers avoid a redundant second read transaction.
func (db *DB) SaveProgressIfCurrentWithConflict(progress *models.Progress, userID string, expectedUpdatedAt *time.Time) (*models.Progress, error) {
	return db.saveProgress(progress, userID, expectedUpdatedAt, false)
}

// CreateProgress saves the first progress record, or returns ErrProgressConflict.
func (db *DB) CreateProgress(progress *models.Progress, userID string) error {
	_, err := db.saveProgress(progress, userID, nil, true)
	return err
}

// CreateProgressWithConflict returns the existing stored progress on ErrProgressConflict.
func (db *DB) CreateProgressWithConflict(progress *models.Progress, userID string) (*models.Progress, error) {
	return db.saveProgress(progress, userID, nil, true)
}

func (db *DB) saveProgress(progress *models.Progress, userID string, expectedUpdatedAt *time.Time, createOnly bool) (*models.Progress, error) {
	progress.UserID = userID
	key := progressKey(userID, progress.BookID)
	assignTimestamp := progress.UpdatedAt.IsZero()
	var committed models.Progress
	var conflictCurrent *models.Progress
	_, err := db.writeCoalesced(func(tx *bbolt.Tx) (writeResult, error) {
		committed = models.Progress{}
		conflictCurrent = nil
		booksBucket, progressBucket := tx.Bucket(BooksBucket), tx.Bucket(ProgressBucket)
		ownedBook, err := getOwnedBookInTx(tx, progress.BookID, userID)
		if err != nil {
			return writeResult{}, err
		}
		book := *ownedBook

		var previous *models.Progress
		if previousData := progressBucket.Get(key); previousData != nil {
			var value models.Progress
			if err := json.Unmarshal(previousData, &value); err != nil {
				return writeResult{}, err
			}
			previous = &value
		}
		sameDeviceCheckpoint := previous != nil &&
			previous.DeviceID != "" &&
			previous.DeviceID == progress.DeviceID &&
			previous.CFI == progress.CFI &&
			previous.Percentage == progress.Percentage
		if createOnly && previous != nil {
			if sameDeviceCheckpoint {
				committed = *previous
				return writeResult{}, nil
			}
			conflictCurrent = previous
			return writeResult{}, ErrProgressConflict
		}
		if expectedUpdatedAt != nil && (previous == nil || !previous.UpdatedAt.Equal(*expectedUpdatedAt)) {
			if sameDeviceCheckpoint {
				committed = *previous
				return writeResult{}, nil
			}
			conflictCurrent = previous
			return writeResult{}, ErrProgressConflict
		}

		next := *progress
		if assignTimestamp {
			now := time.Now().UTC()
			if previous != nil && !now.After(previous.UpdatedAt) {
				now = previous.UpdatedAt.Add(time.Nanosecond)
			}
			if book.LastReadAt != nil && !now.After(*book.LastReadAt) {
				now = book.LastReadAt.Add(time.Nanosecond)
			}
			next.UpdatedAt = now
		}

		data, err := json.Marshal(&next)
		if err != nil {
			return writeResult{}, err
		}

		oldBook := book
		oldStatus := effectiveReadingStatusWithProgress(&oldBook, previous)
		newStatus := effectiveReadingStatusWithProgress(&book, &next)

		lastReadChanged := book.LastReadAt == nil || !book.LastReadAt.Equal(next.UpdatedAt)
		if lastReadChanged {
			lastReadAt := next.UpdatedAt
			book.LastReadAt = &lastReadAt
			updatedBook, err := book.MarshalDB()
			if err != nil {
				return writeResult{}, err
			}
			if err := booksBucket.Put([]byte(book.ID), updatedBook); err != nil {
				return writeResult{mutated: true}, err
			}
			if err := updateBookSortKey(tx, &oldBook, &book, "recent_read"); err != nil {
				return writeResult{mutated: true}, err
			}
		}
		if err := updateBookStatusForProgressInTx(tx, &oldBook, &book, oldStatus, newStatus, lastReadChanged); err != nil {
			return writeResult{mutated: true}, err
		}
		if previous != nil && !previous.UpdatedAt.Equal(next.UpdatedAt) {
			if err := removeProgressFromTimeIndex(tx, previous); err != nil {
				return writeResult{mutated: true}, err
			}
		}
		if err := progressBucket.Put(key, data); err != nil {
			return writeResult{mutated: true}, err
		}
		if err := addProgressToTimeIndex(tx, &next); err != nil {
			return writeResult{mutated: true}, err
		}
		committed = next
		return writeResult{mutated: true, revs: revSummary}, nil
	})
	if err != nil {
		return conflictCurrent, err
	}
	*progress = committed
	return nil, nil
}

// DeleteProgress removes a book's saved reading progress and updates the
// progress time and effective reading status indexes atomically.
func (db *DB) DeleteProgress(bookID string, userID string) error {
	deleted := false
	err := updateOrNoop(db.DB, func(tx *bbolt.Tx) error {
		book, err := getOwnedBookInTx(tx, bookID, userID)
		if err != nil {
			return err
		}
		progressBucket := tx.Bucket(ProgressBucket)
		key := progressKey(userID, bookID)
		previousData := progressBucket.Get(key)
		if previousData == nil {
			return errNoChange
		}
		var previous models.Progress
		if err := json.Unmarshal(previousData, &previous); err != nil {
			return err
		}
		oldStatus := effectiveReadingStatusWithProgress(book, &previous)
		newStatus := effectiveReadingStatusWithProgress(book, nil)
		if err := removeProgressFromTimeIndex(tx, &previous); err != nil {
			return err
		}
		if err := progressBucket.Delete(key); err != nil {
			return err
		}
		deleted = true
		return updateBookStatusForProgressInTx(tx, book, book, oldStatus, newStatus, false)
	})
	if err == nil && deleted {
		db.bumpSummaryRev()
	}
	return err
}

func (db *DB) GetProgress(bookID string, userID string) (*models.Progress, error) {
	var progress models.Progress
	err := db.View(func(tx *bbolt.Tx) error {
		b := tx.Bucket(ProgressBucket)
		data := b.Get(progressKey(userID, bookID))
		if data == nil {
			return ErrNotFound
		}
		return json.Unmarshal(data, &progress)
	})
	if err != nil {
		if err == ErrNotFound {
			return nil, nil
		}
		return nil, err
	}
	return &progress, nil
}

// GetProgressForBook verifies book ownership and loads reading progress in a
// single read transaction. It returns ErrNotFound if the book does not exist
// for the user, and (nil, nil) if the book has no saved progress yet.
func (db *DB) GetProgressForBook(bookID string, userID string) (*models.Progress, error) {
	var progress *models.Progress
	err := db.View(func(tx *bbolt.Tx) error {
		idxB := tx.Bucket(UserBooksIndex)
		if idxB.Get([]byte(userID+":"+bookID)) == nil {
			return ErrNotFound
		}
		if tx.Bucket(BooksBucket).Get([]byte(bookID)) == nil {
			return ErrNotFound
		}

		b := tx.Bucket(ProgressBucket)
		data := b.Get(progressKey(userID, bookID))
		if data == nil {
			return nil
		}
		var item models.Progress
		if err := json.Unmarshal(data, &item); err != nil {
			return err
		}
		progress = &item
		return nil
	})
	if err != nil {
		return nil, err
	}
	return progress, nil
}

func (db *DB) ListProgress(userID string) ([]models.Progress, error) {
	items := []models.Progress{}
	prefix := []byte(userID + ":")
	err := db.View(func(tx *bbolt.Tx) error {
		b := tx.Bucket(ProgressBucket)
		c := b.Cursor()
		for k, v := c.Seek(prefix); k != nil && bytes.HasPrefix(k, prefix); k, v = c.Next() {
			var progress models.Progress
			if err := json.Unmarshal(v, &progress); err != nil {
				return err
			}
			if progress.UserID == userID {
				items = append(items, progress)
			}
		}
		return nil
	})
	return items, err
}

// ListProgressForBooks reads progress only for the requested shelf page. It
// keeps initial rendering bounded even when a user has a large library.
func (db *DB) ListProgressForBooks(userID string, bookIDs []string) ([]models.Progress, error) {
	items := make([]models.Progress, 0, len(bookIDs))
	ids := uniqueNonEmptyStrings(bookIDs)
	if userID == "" || len(ids) == 0 {
		return items, nil
	}

	err := db.View(func(tx *bbolt.Tx) error {
		bucket := tx.Bucket(ProgressBucket)
		lookupKey := progressKey(userID, "")
		prefixLen := len(lookupKey)
		for _, bookID := range ids {
			lookupKey = append(lookupKey[:prefixLen], bookID...)
			data := bucket.Get(lookupKey)
			if data == nil {
				continue
			}
			var progress models.Progress
			if err := json.Unmarshal(data, &progress); err != nil {
				return err
			}
			if progress.UserID == userID && progress.BookID == bookID {
				items = append(items, progress)
			}
		}
		return nil
	})
	return items, err
}

// ListProgressUpdatedSince returns changes at or after the supplied time. The
// inclusive boundary deliberately permits a duplicate record on the next sync
// rather than losing concurrent writes sharing a timestamp.
func (db *DB) ListProgressUpdatedSince(userID string, since time.Time) ([]models.Progress, error) {
	if since.IsZero() {
		return db.ListProgress(userID)
	}

	items := []models.Progress{}
	prefix := progressTimeIndexPrefix(userID)
	probe := &models.Progress{UserID: userID, UpdatedAt: since}
	start := progressTimeIndexKey(probe)
	err := db.View(func(tx *bbolt.Tx) error {
		indexBucket := tx.Bucket(ProgressTimeIndex)
		progressBucket := tx.Bucket(ProgressBucket)
		lookupKey := progressKey(userID, "")
		prefixLen := len(lookupKey)
		cursor := indexBucket.Cursor()
		for key, bookID := cursor.Seek(start); key != nil && bytes.HasPrefix(key, prefix); key, bookID = cursor.Next() {
			lookupKey = append(lookupKey[:prefixLen], bookID...)
			data := progressBucket.Get(lookupKey)
			if data == nil {
				continue
			}
			var progress models.Progress
			if err := json.Unmarshal(data, &progress); err != nil {
				return err
			}
			if progress.UserID == userID && !progress.UpdatedAt.Before(since) {
				items = append(items, progress)
			}
		}
		return nil
	})
	return items, err
}
