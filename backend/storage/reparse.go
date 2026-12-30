package storage

import (
	"encoding/json"
	"errors"
	"slices"

	"github.com/google/uuid"
	"go.etcd.io/bbolt"

	"z-reader/backend/models"
)

const (
	ReparseMissing = "missing"
	ReparseAuto    = "auto"
	ReparseForce   = "force"

	ReparseQueued    = "queued"
	ReparseRunning   = "running"
	ReparseCompleted = "completed"
	ReparseCancelled = "cancelled"
	ReparseFailed    = "failed"
)

const (
	ReparsePending byte = iota
	ReparseUpdated
	ReparseItemFailed
)

var (
	reparseJobKey        = []byte("metadata_reparse_job")
	ErrReparseBusy       = errors.New("metadata refresh already active")
	errInvalidReparseJob = errors.New("invalid metadata refresh record")
)

// ReparseJob is the single library's latest job. Results are indexed by the
// original selection so parallel completion and recovery preserve its order.
type ReparseJob struct {
	ID      string                       `json:"id"`
	Mode    string                       `json:"mode"`
	Status  string                       `json:"status"`
	IDs     []string                     `json:"ids"`
	Results []byte                       `json:"results"`
	Edits   map[int]models.MetadataEdits `json:"edits,omitempty"`
	Error   string                       `json:"error,omitempty"`
}

func (job *ReparseJob) Active() bool {
	return job.Status == ReparseQueued || job.Status == ReparseRunning
}

func ValidReparseMode(mode string) bool {
	return mode == ReparseMissing || mode == ReparseAuto || mode == ReparseForce
}

func readReparseJob(tx *bbolt.Tx) (*ReparseJob, error) {
	data := tx.Bucket(SystemMetaBucket).Get(reparseJobKey)
	if data == nil {
		return nil, nil
	}
	var job ReparseJob
	if json.Unmarshal(data, &job) != nil || job.ID == "" || !ValidReparseMode(job.Mode) ||
		len(job.IDs) == 0 || len(job.Results) != len(job.IDs) ||
		slices.ContainsFunc(job.Results, func(r byte) bool { return r > ReparseItemFailed }) {
		return nil, errInvalidReparseJob
	}
	switch job.Status {
	case ReparseQueued, ReparseRunning, ReparseCompleted, ReparseCancelled, ReparseFailed:
		return &job, nil
	}
	return nil, errInvalidReparseJob
}

func writeReparseJob(tx *bbolt.Tx, job *ReparseJob) error {
	data, err := json.Marshal(job)
	if err != nil {
		return err
	}
	return tx.Bucket(SystemMetaBucket).Put(reparseJobKey, data)
}

func (db *DB) GetReparseJob() (*ReparseJob, error) {
	var job *ReparseJob
	err := db.View(func(tx *bbolt.Tx) error {
		var err error
		job, err = readReparseJob(tx)
		return err
	})
	return job, err
}

func (db *DB) CreateReparseJob(ids []string, mode string) (*ReparseJob, error) {
	if len(ids) == 0 || !ValidReparseMode(mode) {
		return nil, errInvalidReparseJob
	}
	job := &ReparseJob{
		ID: uuid.NewString(), Mode: mode, Status: ReparseQueued,
		IDs: ids, Results: make([]byte, len(ids)),
	}
	err := db.Update(func(tx *bbolt.Tx) error {
		previous, err := readReparseJob(tx)
		// An unreadable record cannot be resumed. Allow a new submission to replace it.
		if err != nil && !errors.Is(err, errInvalidReparseJob) {
			return err
		}
		if previous != nil && previous.Active() {
			return ErrReparseBusy
		}
		if mode == ReparseForce {
			// Force only applies to edits made before this transaction, even if a
			// book waits in the queue through a restart. Missing books fail individually.
			for i, id := range ids {
				book, err := getOwnedBookInTx(tx, id, PersonalLibrary)
				if err != nil {
					job.Results[i] = ReparseItemFailed
					continue
				}
				if edits := book.MetadataEdits(); edits != (models.MetadataEdits{}) {
					if job.Edits == nil {
						job.Edits = make(map[int]models.MetadataEdits)
					}
					job.Edits[i] = edits
				}
			}
		}
		return writeReparseJob(tx, job)
	})
	return job, err
}

// SetReparseStatus never reopens a terminal job or applies a stale cancellation
// to the next submission. The last item normally completes the job itself.
func (db *DB) SetReparseStatus(id, status, message string) (*ReparseJob, error) {
	if status != ReparseRunning && status != ReparseCancelled && status != ReparseFailed {
		return nil, errInvalidReparseJob
	}
	var job *ReparseJob
	err := updateOrNoop(db.DB, func(tx *bbolt.Tx) error {
		var err error
		job, err = readReparseJob(tx)
		if err != nil {
			return err
		}
		if job == nil || job.ID != id {
			return ErrNotFound
		}
		if !job.Active() {
			return errNoChange
		}
		if status == ReparseRunning && !slices.Contains(job.Results, ReparsePending) {
			status = ReparseCompleted
		}
		job.Status, job.Error = status, message
		return writeReparseJob(tx, job)
	})
	return job, err
}

// FinishReparseItem publishes a book and its checkpoint in the same transaction.
// A nil merge records an individual failure. A cancellation or newer submission
// serialized ahead of this transaction prevents any write, including the book.
func (db *DB) FinishReparseItem(jobID string, index int, merge func(*models.Book) bool) (*models.Book, error) {
	var updated *models.Book
	_, err := db.writeCoalesced(func(tx *bbolt.Tx) (writeResult, error) {
		updated = nil
		job, err := readReparseJob(tx)
		if err != nil {
			return writeResult{}, err
		}
		if job == nil || job.ID != jobID || job.Status != ReparseRunning ||
			index < 0 || index >= len(job.IDs) || job.Results[index] != ReparsePending {
			return writeResult{}, ErrNotFound
		}
		if merge != nil {
			previous, err := getOwnedBookInTx(tx, job.IDs[index], PersonalLibrary)
			if err != nil {
				return writeResult{}, err
			}
			book := *previous
			book.Tags = slices.Clone(previous.Tags)
			if previous.Category != nil {
				category := *previous.Category
				book.Category = &category
			}
			if previous.LastReadAt != nil {
				lastReadAt := *previous.LastReadAt
				book.LastReadAt = &lastReadAt
			}
			if !merge(&book) {
				return writeResult{}, ErrNotFound
			}
			if err := saveBookInTx(tx, &book, previous); err != nil {
				return writeResult{mutated: true}, err
			}
			updated = &book
		}
		var revs revMask
		if updated == nil {
			job.Results[index] = ReparseItemFailed
		} else {
			job.Results[index] = ReparseUpdated
			revs = revSummary | revStats
		}
		if !slices.Contains(job.Results, ReparsePending) {
			job.Status = ReparseCompleted
		}
		if err := writeReparseJob(tx, job); err != nil {
			return writeResult{mutated: true}, err
		}
		return writeResult{mutated: true, revs: revs}, nil
	})
	if err != nil {
		return nil, err
	}
	return updated, nil
}
