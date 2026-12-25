package storage

import (
	"errors"
	"sync"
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
