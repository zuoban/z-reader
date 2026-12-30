package storage

import (
	"errors"
	"path/filepath"
	"testing"

	"go.etcd.io/bbolt"

	"z-reader/backend/models"
)

func TestReparseJobCorruptAndStaleResults(t *testing.T) {
	db, err := Open(filepath.Join(t.TempDir(), "reparse.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	book := &models.Book{ID: "book", UserID: PersonalLibrary, Title: "User title"}
	if err := db.CreateBook(book); err != nil {
		t.Fatal(err)
	}
	for _, data := range []string{
		`{`,
		`{"id":"bad","mode":"force","status":"running","ids":["book"]}`,
	} {
		if err := db.Update(func(tx *bbolt.Tx) error {
			return tx.Bucket(SystemMetaBucket).Put(reparseJobKey, []byte(data))
		}); err != nil {
			t.Fatal(err)
		}
		if _, err := db.GetReparseJob(); !errors.Is(err, errInvalidReparseJob) {
			t.Fatalf("corrupt job error = %v", err)
		}
		job, err := db.CreateReparseJob([]string{book.ID}, ReparseForce)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := db.CreateReparseJob([]string{book.ID}, ReparseMissing); !errors.Is(err, ErrReparseBusy) {
			t.Fatalf("replaced queued job: %v", err)
		}
		if _, err := db.SetReparseStatus(job.ID, ReparseRunning, ""); err != nil {
			t.Fatal(err)
		}
		if _, err := db.SetReparseStatus(job.ID, ReparseCancelled, ""); err != nil {
			t.Fatal(err)
		}
		_, err = db.FinishReparseItem(job.ID, 0, func(b *models.Book) bool {
			b.Title = "Stale result"
			return true
		})
		if !errors.Is(err, ErrNotFound) {
			t.Fatalf("accepted result of cancelled job: %v", err)
		}
		got, err := db.GetBookForUser(book.ID, PersonalLibrary)
		if err != nil || got == nil || got.Title != book.Title {
			t.Fatalf("stale result overwrote book: %+v, %v", got, err)
		}
	}
}

func TestReparseJobCheckpointsAndTerminalState(t *testing.T) {
	db := openTestDB(t)
	book := &models.Book{ID: "book", UserID: PersonalLibrary, Title: "Original"}
	book.TitleOrigin.MarkEdited()
	if err := db.CreateBook(book); err != nil {
		t.Fatal(err)
	}
	if _, err := db.CreateReparseJob(nil, ReparseAuto); !errors.Is(err, errInvalidReparseJob) {
		t.Fatalf("empty submission: %v", err)
	}
	job, err := db.CreateReparseJob([]string{"missing", book.ID}, ReparseForce)
	if err != nil || job.Results[0] != ReparseItemFailed || job.Edits[1] != book.MetadataEdits() {
		t.Fatalf("force job = %+v, %v", job, err)
	}
	if _, err := db.SetReparseStatus(job.ID, ReparseCompleted, ""); !errors.Is(err, errInvalidReparseJob) {
		t.Fatalf("premature completion: %v", err)
	}
	if _, err := db.SetReparseStatus("stale", ReparseRunning, ""); !errors.Is(err, ErrNotFound) {
		t.Fatalf("stale job: %v", err)
	}
	if _, err := db.SetReparseStatus(job.ID, ReparseRunning, ""); err != nil {
		t.Fatal(err)
	}
	if _, err := db.FinishReparseItem(job.ID, 1, func(*models.Book) bool { return false }); !errors.Is(err, ErrNotFound) {
		t.Fatalf("failed merge: %v", err)
	}
	updated, err := db.FinishReparseItem(job.ID, 1, func(b *models.Book) bool {
		b.Title = "Updated"
		return true
	})
	if err != nil || updated.Title != "Updated" {
		t.Fatalf("merge = %+v, %v", updated, err)
	}
	final, err := db.SetReparseStatus(job.ID, ReparseCancelled, "")
	if err != nil || final.Status != ReparseCompleted || final.Results[1] != ReparseUpdated {
		t.Fatalf("late cancellation changed result: %+v, %v", final, err)
	}
	saved, err := db.GetBookForUser(book.ID, PersonalLibrary)
	if err != nil || saved.Title != updated.Title {
		t.Fatalf("stored book = %+v, %v", saved, err)
	}
	for _, mode := range []string{ReparseAuto, ReparseForce} {
		job, err := db.CreateReparseJob([]string{"missing"}, mode)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := db.SetReparseStatus(job.ID, ReparseRunning, ""); err != nil {
			t.Fatal(err)
		}
		if mode == ReparseAuto {
			if _, err := db.FinishReparseItem(job.ID, 0, nil); err != nil {
				t.Fatal(err)
			}
		}
		final, err := db.GetReparseJob()
		if err != nil || final.Status != ReparseCompleted || final.Results[0] != ReparseItemFailed {
			t.Fatalf("missing book = %+v, %v", final, err)
		}
	}
}

func TestFinishReparseItemBumpsRevisionsOnlyOnBookUpdate(t *testing.T) {
	db := openTestDB(t)
	category := "Fiction"
	book := &models.Book{
		ID:       "reparse-rev-book",
		UserID:   PersonalLibrary,
		Title:    "Old Title",
		Author:   "Old Author",
		Category: &category,
		Tags:     []string{"old-tag"},
	}
	if err := db.CreateBook(book); err != nil {
		t.Fatal(err)
	}

	job, err := db.CreateReparseJob([]string{book.ID, "missing-book"}, ReparseForce)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.SetReparseStatus(job.ID, ReparseRunning, ""); err != nil {
		t.Fatal(err)
	}

	// Rejected merge must not bump revisions.
	summaryRev0 := db.SummaryRevision()
	statsRev0 := db.StatsRevision()
	if _, err := db.FinishReparseItem(job.ID, 0, func(*models.Book) bool { return false }); !errors.Is(err, ErrNotFound) {
		t.Fatalf("rejected merge error = %v, want ErrNotFound", err)
	}
	if db.SummaryRevision() != summaryRev0 || db.StatsRevision() != statsRev0 {
		t.Fatalf("rejected merge bumped revisions: summary %d->%d, stats %d->%d",
			summaryRev0, db.SummaryRevision(), statsRev0, db.StatsRevision())
	}

	// Successful book update must bump both summary and stats revisions, and must
	// not alias previous slice/pointer fields when updating indexes.
	updated, err := db.FinishReparseItem(job.ID, 0, func(b *models.Book) bool {
		b.Title = "New Title"
		b.Author = "New Author"
		b.CoverPath = "covers/new.jpg"
		b.Tags[0] = "new-tag"
		return true
	})
	if err != nil || updated == nil || updated.Title != "New Title" {
		t.Fatalf("FinishReparseItem update = (%+v, %v)", updated, err)
	}
	summaryRev1 := db.SummaryRevision()
	statsRev1 := db.StatsRevision()
	if summaryRev1 <= summaryRev0 || statsRev1 <= statsRev0 {
		t.Fatalf("expected both revisions to increment: summary %d->%d, stats %d->%d",
			summaryRev0, summaryRev1, statsRev0, statsRev1)
	}
	summary, err := db.GetBookLibrarySummary(PersonalLibrary)
	if err != nil {
		t.Fatal(err)
	}
	if summary.Tags["old-tag"] != 0 || summary.Tags["new-tag"] != 1 {
		t.Fatalf("tag index corrupted after FinishReparseItem: %+v", summary.Tags)
	}

	// Recording an individual item failure (nil merge) must not bump revisions.
	job2, err := db.CreateReparseJob([]string{"failed-only"}, ReparseAuto)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.SetReparseStatus(job2.ID, ReparseRunning, ""); err != nil {
		t.Fatal(err)
	}
	summaryRev2 := db.SummaryRevision()
	statsRev2 := db.StatsRevision()
	if got, err := db.FinishReparseItem(job2.ID, 0, nil); err != nil || got != nil {
		t.Fatalf("nil merge = (%+v, %v), want (nil, nil)", got, err)
	}
	if db.SummaryRevision() != summaryRev2 || db.StatsRevision() != statsRev2 {
		t.Fatalf("nil merge bumped revisions: summary %d->%d, stats %d->%d",
			summaryRev2, db.SummaryRevision(), statsRev2, db.StatsRevision())
	}
}
