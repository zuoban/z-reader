package storage

import (
	"encoding/binary"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"go.etcd.io/bbolt"

	"z-reader/backend/models"
)

func TestReadingStatsCheckpoints(t *testing.T) {
	db := openTestDB(t)
	now := time.Date(2026, 12, 31, 23, 10, 0, 0, time.UTC)
	for _, id := range []string{"a", "b"} {
		if err := db.CreateBook(&models.Book{ID: id, UserID: PersonalLibrary, Title: id}); err != nil {
			t.Fatal(err)
		}
	}
	batch := []ReadingCheckpoint{
		{"a", "phone", "2026-12-31", 8000},
		{"a", "phone", "2026-12-31", 3000},
		{"a", "desktop", "2026-12-31", 5000},
		{"a", "phone", "2027-01-01", 4000},
		{"b", "phone", "2027-01-01", 6000},
		{"deleted", "phone", "2027-01-01", 7000},
	}
	var wg sync.WaitGroup
	for range 3 {
		wg.Go(func() {
			if err := db.RecordReadingTime(batch, now); err != nil {
				t.Error(err)
			}
		})
	}
	wg.Wait()
	if err := db.RecordReadingTime([]ReadingCheckpoint{{"a", "phone", "2026-12-31", 9000}}, now); err != nil {
		t.Fatal(err)
	}
	got, err := db.ReadingStats(now)
	if err != nil || got.TotalMS != 24000 || got.Days["2026-12-31"] != 14000 ||
		got.Days["2027-01-01"] != 10000 || len(got.Books) != 2 ||
		got.Books[0].Title != "a" || got.Books[0].DurationMS != 18000 {
		t.Fatalf("unexpected merged stats: %+v, %v", got, err)
	}
	later := now.AddDate(0, 0, 92)
	if err := db.RecordReadingTime(batch, later); err != nil {
		t.Fatal(err)
	}
	got, err = db.ReadingStats(later)
	if err != nil || got.TotalMS != 24000 || len(got.Days) != 0 {
		t.Fatalf("expired retry changed lifetime stats: %+v, %v", got, err)
	}
	if err := db.View(func(tx *bbolt.Tx) error {
		for _, name := range [][]byte{readingDays, readingSessions} {
			if key, _ := tx.Bucket(name).Cursor().First(); key != nil {
				t.Errorf("expired record retained in %s", name)
			}
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}

func TestReadingStatsRejectsInvalidBatchAtomically(t *testing.T) {
	db := openTestDB(t)
	if err := db.CreateBook(&models.Book{ID: "a", UserID: PersonalLibrary, Title: "A"}); err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 2, 28, 12, 0, 0, 0, time.UTC)
	for _, invalid := range []ReadingCheckpoint{
		{"a", "s", "2026-02-29", 1},
		{"a", "s", "2026-03-02", 1},
		{"a", "s", "2026-02-28", -1},
		{"a", "s", "2026-02-28", 1 << 60},
		{"a", "", "2026-02-28", 1},
	} {
		batch := []ReadingCheckpoint{{"a", "s", "2026-02-28", 1000}, invalid}
		if err := db.RecordReadingTime(batch, now); !errors.Is(err, ErrInvalidReadingTime) {
			t.Fatalf("invalid checkpoint %+v: %v", invalid, err)
		}
	}
	stats, err := db.ReadingStats(now)
	if err != nil || stats.TotalMS != 0 || len(stats.Books) != 0 {
		t.Fatalf("partial write: %+v, %v", stats, err)
	}
}

func TestRecordReadingTimeRetryDoesNotPolluteState(t *testing.T) {
	t.Run("rolled back update becoming noop on retry does not bump stats revision", func(t *testing.T) {
		db := openTestDB(t)
		now := time.Date(2026, 6, 15, 12, 0, 0, 0, time.UTC)
		if err := db.CreateBook(&models.Book{ID: "a", UserID: PersonalLibrary, Title: "A"}); err != nil {
			t.Fatal(err)
		}
		// Seed initial buckets and lastReadingPruneDay for today.
		if err := db.RecordReadingTime([]ReadingCheckpoint{{"a", "seed", "2026-06-15", 1000}}, now); err != nil {
			t.Fatal(err)
		}
		revBefore := db.StatsRevision()

		release := holdCoalescerLeader(t, db)

		var helperCalls atomic.Int32
		helperDone := make(chan error, 1)
		recordDone := make(chan error, 1)
		abortDone := make(chan error, 1)

		// Enqueue in deterministic order: helper -> RecordReadingTime -> dirty abort.
		go func() {
			_, err := db.writeCoalesced(func(tx *bbolt.Tx) (writeResult, error) {
				if helperCalls.Add(1) == 1 {
					// Attempt 1: let RecordReadingTime observe previous == 0 and mutate tx.
					return writeResult{}, nil
				}
				// Attempt 2: simulate another writer having already recorded the checkpoint.
				key := []byte("2026-06-15\x00a\x00sess")
				if err := tx.Bucket(readingSessions).Put(key, binary.BigEndian.AppendUint64(nil, 5000)); err != nil {
					return writeResult{mutated: true}, err
				}
				return writeResult{mutated: true}, nil
			})
			helperDone <- err
		}()
		waitForCoalescerPending(t, db, 1)

		go func() {
			recordDone <- db.RecordReadingTime([]ReadingCheckpoint{{"a", "sess", "2026-06-15", 5000}}, now)
		}()
		waitForCoalescerPending(t, db, 2)

		boom := errors.New("dirty sibling failure")
		go func() {
			_, err := db.writeCoalesced(func(tx *bbolt.Tx) (writeResult, error) {
				_ = tx.Bucket(SystemMetaBucket).Put([]byte("scratch_abort"), []byte("1"))
				return writeResult{mutated: true}, boom
			})
			abortDone <- err
		}()
		waitForCoalescerPending(t, db, 3)

		release()

		if err := <-helperDone; err != nil {
			t.Fatalf("helper failed: %v", err)
		}
		if err := <-recordDone; err != nil {
			t.Fatalf("RecordReadingTime failed: %v", err)
		}
		if err := <-abortDone; !errors.Is(err, boom) {
			t.Fatalf("abort op err = %v, want %v", err, boom)
		}
		if helperCalls.Load() != 2 {
			t.Fatalf("expected helper to run twice (rollback + retry), got %d", helperCalls.Load())
		}
		if gotRev := db.StatsRevision(); gotRev != revBefore {
			t.Fatalf("statsRev polluted by rolled-back attempt: got %d, want %d", gotRev, revBefore)
		}
	})

	t.Run("rolled back prune failing on retry does not advance lastReadingPruneDay or delete expired data", func(t *testing.T) {
		db := openTestDB(t)
		early := time.Date(2026, 1, 10, 12, 0, 0, 0, time.UTC)
		later := early.AddDate(0, 0, 100)
		if err := db.CreateBook(&models.Book{ID: "a", UserID: PersonalLibrary, Title: "A"}); err != nil {
			t.Fatal(err)
		}
		if err := db.RecordReadingTime([]ReadingCheckpoint{{"a", "old", "2026-01-10", 2000}}, early); err != nil {
			t.Fatal(err)
		}
		revBefore := db.StatsRevision()
		db.readingPruneMu.Lock()
		pruneDayBefore := db.lastReadingPruneDay
		db.readingPruneMu.Unlock()

		release := holdCoalescerLeader(t, db)

		var helperCalls atomic.Int32
		helperDone := make(chan error, 1)
		recordDone := make(chan error, 1)
		abortDone := make(chan error, 1)

		laterDay := later.UTC().Format(time.DateOnly)
		go func() {
			_, err := db.writeCoalesced(func(tx *bbolt.Tx) (writeResult, error) {
				if helperCalls.Add(1) == 1 {
					return writeResult{}, nil
				}
				// Attempt 2: plant a corrupt 3-byte counter so RecordReadingTime fails after pruning.
				key := []byte(laterDay + "\x00a\x00s1")
				if err := tx.Bucket(readingSessions).Put(key, []byte("bad")); err != nil {
					return writeResult{mutated: true}, err
				}
				return writeResult{mutated: true}, nil
			})
			helperDone <- err
		}()
		waitForCoalescerPending(t, db, 1)

		go func() {
			recordDone <- db.RecordReadingTime([]ReadingCheckpoint{{"a", "s1", laterDay, 3000}}, later)
		}()
		waitForCoalescerPending(t, db, 2)

		boom := errors.New("dirty sibling failure")
		go func() {
			_, err := db.writeCoalesced(func(tx *bbolt.Tx) (writeResult, error) {
				_ = tx.Bucket(SystemMetaBucket).Put([]byte("scratch_abort_2"), []byte("1"))
				return writeResult{mutated: true}, boom
			})
			abortDone <- err
		}()
		waitForCoalescerPending(t, db, 3)

		release()

		if err := <-helperDone; err != nil {
			t.Fatalf("helper failed: %v", err)
		}
		if err := <-recordDone; err == nil {
			t.Fatal("expected RecordReadingTime to fail on corrupt session counter")
		}
		if err := <-abortDone; !errors.Is(err, boom) {
			t.Fatalf("abort op err = %v, want %v", err, boom)
		}
		if gotRev := db.StatsRevision(); gotRev != revBefore {
			t.Fatalf("statsRev changed after failed retry: got %d, want %d", gotRev, revBefore)
		}
		db.readingPruneMu.Lock()
		pruneDayAfter := db.lastReadingPruneDay
		db.readingPruneMu.Unlock()
		if pruneDayAfter != pruneDayBefore {
			t.Fatalf("lastReadingPruneDay polluted after failed retry: got %q, want %q", pruneDayAfter, pruneDayBefore)
		}
		// Expired key must still exist because RecordReadingTime rolled back.
		if err := db.View(func(tx *bbolt.Tx) error {
			if tx.Bucket(readingDays).Get([]byte("2026-01-10")) == nil {
				t.Fatal("expired key was unexpectedly deleted on failed retry")
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}
	})
}
