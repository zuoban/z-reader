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
