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
