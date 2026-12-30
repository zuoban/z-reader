package storage

import (
	"bytes"
	"cmp"
	"encoding/binary"
	"errors"
	"slices"
	"strings"
	"time"

	"go.etcd.io/bbolt"
)

var (
	readingBooks    = []byte("reading_books")    // book ID -> lifetime milliseconds
	readingDays     = []byte("reading_days")     // local calendar date -> milliseconds
	readingSessions = []byte("reading_sessions") // date, book, session -> highest checkpoint

	ErrInvalidReadingTime = errors.New("invalid reading time")
)

func initializeReadingStats(tx *bbolt.Tx) error {
	for _, name := range [][]byte{readingBooks, readingDays, readingSessions} {
		if _, err := tx.CreateBucketIfNotExists(name); err != nil {
			return err
		}
	}
	return nil
}

type ReadingCheckpoint struct {
	BookID     string `json:"book_id"`
	SessionID  string `json:"session_id"`
	Day        string `json:"day"`
	DurationMS int64  `json:"duration_ms"`
}

type BookReadingTime struct {
	BookID     string `json:"book_id"`
	Title      string `json:"title"`
	DurationMS int64  `json:"duration_ms"`
}

type ReadingStats struct {
	TotalMS int64             `json:"total_ms"`
	Days    map[string]int64  `json:"days"`
	Books   []BookReadingTime `json:"books"`
}

// Keep the replay window and deduplication records together. Once a date has
// expired, a delayed retry for it must never increase the lifetime totals.
func earliestReadingDay(now time.Time) string {
	return now.UTC().AddDate(0, 0, -90).Format(time.DateOnly)
}

func readingTime(data []byte) (int64, error) {
	if data == nil {
		return 0, nil
	}
	if len(data) != 8 {
		return 0, errors.New("invalid reading counter")
	}
	return int64(binary.BigEndian.Uint64(data)), nil
}

func addReadingTime(bucket *bbolt.Bucket, key []byte, delta int64) error {
	current, err := readingTime(bucket.Get(key))
	if err != nil {
		return err
	}
	return bucket.Put(key, binary.BigEndian.AppendUint64(nil, uint64(current+delta)))
}

// RecordReadingTime merges cumulative counters, so duplicate, concurrent and
// out-of-order uploads from the same reader session have the same effect.
func (db *DB) RecordReadingTime(checkpoints []ReadingCheckpoint, now time.Time) error {
	oldest := earliestReadingDay(now)
	// The reader's local date can be one day ahead of the server in UTC.
	latest := now.UTC().AddDate(0, 0, 1).Format(time.DateOnly)
	for _, p := range checkpoints {
		if _, err := time.Parse(time.DateOnly, p.Day); err != nil || p.Day > latest ||
			p.DurationMS <= 0 || p.DurationMS > (26*time.Hour).Milliseconds() ||
			len(p.BookID) == 0 || len(p.BookID) > 256 || strings.ContainsRune(p.BookID, 0) ||
			len(p.SessionID) == 0 || len(p.SessionID) > 64 || strings.ContainsRune(p.SessionID, 0) {
			return ErrInvalidReadingTime
		}
	}
	needPrune := false
	db.readingPruneMu.Lock()
	if db.lastReadingPruneDay != oldest {
		needPrune = true
	}
	db.readingPruneMu.Unlock()

	pruned := false
	_, err := db.writeCoalesced(func(tx *bbolt.Tx) (writeResult, error) {
		pruned = false
		statsUpdated := false
		txMutated := false

		bucketsCreated := tx.Bucket(readingBooks) == nil || tx.Bucket(readingDays) == nil || tx.Bucket(readingSessions) == nil
		if bucketsCreated {
			txMutated = true
			if err := initializeReadingStats(tx); err != nil {
				return writeResult{mutated: true}, err
			}
		}
		books := tx.Bucket(readingBooks)
		days, sessions := tx.Bucket(readingDays), tx.Bucket(readingSessions)
		if needPrune {
			for _, bucket := range []*bbolt.Bucket{days, sessions} {
				cursor := bucket.Cursor()
				for {
					key, _ := cursor.First()
					if key == nil || bytes.Compare(key, []byte(oldest)) >= 0 {
						break
					}
					txMutated = true
					if err := cursor.Delete(); err != nil {
						return writeResult{mutated: true}, err
					}
					statsUpdated = true
				}
			}
			pruned = true
		}
		checkedBooks := make(map[string]bool, min(len(checkpoints), 16))
		for _, p := range checkpoints {
			if p.Day < oldest {
				continue
			}
			key := []byte(p.Day + "\x00" + p.BookID + "\x00" + p.SessionID)
			previous, err := readingTime(sessions.Get(key))
			if err != nil {
				return writeResult{mutated: txMutated}, err
			}
			if p.DurationMS <= previous {
				continue
			}
			owned, seen := checkedBooks[p.BookID]
			if !seen {
				owned = hasOwnedBookInTx(tx, p.BookID, PersonalLibrary)
				checkedBooks[p.BookID] = owned
			}
			// A book may have been removed elsewhere while this device was offline.
			if !owned {
				continue
			}
			delta := p.DurationMS - previous
			txMutated = true
			if err := addReadingTime(books, []byte(p.BookID), delta); err != nil {
				return writeResult{mutated: true}, err
			}
			if err := addReadingTime(days, []byte(p.Day), delta); err != nil {
				return writeResult{mutated: true}, err
			}
			if err := sessions.Put(key, binary.BigEndian.AppendUint64(nil, uint64(p.DurationMS))); err != nil {
				return writeResult{mutated: true}, err
			}
			statsUpdated = true
		}
		var revs revMask
		if statsUpdated {
			revs = revStats
		}
		return writeResult{mutated: txMutated, revs: revs}, nil
	})
	if err == nil && pruned {
		db.readingPruneMu.Lock()
		if oldest > db.lastReadingPruneDay {
			db.lastReadingPruneDay = oldest
		}
		db.readingPruneMu.Unlock()
	}
	return err
}

func (db *DB) ReadingStats(now time.Time) (ReadingStats, error) {
	stats := ReadingStats{Days: make(map[string]int64), Books: []BookReadingTime{}}
	err := db.View(func(tx *bbolt.Tx) error {
		if tx.Bucket(readingBooks) == nil {
			return nil // No reading time has been recorded in this library yet.
		}
		cursor := tx.Bucket(readingDays).Cursor()
		for key, v := cursor.Seek([]byte(earliestReadingDay(now))); key != nil; key, v = cursor.Next() {
			ms, err := readingTime(v)
			if err != nil {
				return err
			}
			stats.Days[string(key)] = ms
		}
		return tx.Bucket(readingBooks).ForEach(func(key, v []byte) error {
			ms, err := readingTime(v)
			if err != nil {
				return err
			}
			entry := BookReadingTime{BookID: string(key), DurationMS: ms}
			// Resolve current titles at read time. Never retain deleted book metadata.
			book, err := getOwnedBookInTx(tx, entry.BookID, PersonalLibrary)
			if err == nil {
				entry.Title = book.Title
			} else if err != ErrNotFound {
				return err
			}
			stats.TotalMS += ms
			stats.Books = append(stats.Books, entry)
			return nil
		})
	})
	slices.SortStableFunc(stats.Books, func(a, b BookReadingTime) int {
		return cmp.Compare(b.DurationMS, a.DurationMS)
	})
	return stats, err
}
