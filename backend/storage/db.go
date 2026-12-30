package storage

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"go.etcd.io/bbolt"
)

var (
	errNoChange       = errors.New("no change")
	errCoalescedNoop  = errors.New("coalesced write noop")
	errCoalescedAbort = errors.New("coalesced write abort")
)

const maxCoalescedBatchSize = 1000

var (
	BooksBucket         = []byte("books")
	ProgressBucket      = []byte("progress")
	BookmarksBucket     = []byte("bookmarks")
	UserBooksIndex      = []byte("user_books_index")       // userId:bookId -> Empty
	BookSortIndex       = []byte("book_sort_index")        // sort:user:sortValue:bookId -> bookId
	BookSearchIndex     = []byte("book_search_index")      // user\x00bookId -> normalized searchable fields
	BookSearchGramIndex = []byte("book_search_gram_index") // user\x00gram\x00bookId -> Empty
	ProgressTimeIndex   = []byte("progress_time_index")    // user\x00updatedAt\x00bookId -> bookId
	BookContentIndex    = []byte("book_content_index")     // user\x00contentHash -> bookId
	LibrarySummaryIndex = []byte("library_summary_index")  // user -> BookLibrarySummary JSON
	BookStatusSortIndex = []byte("book_status_sort_index") // kind\x00sort\x00user[\x00status]\x00sortValue\x00bookId -> bookId + counts
	ImportDedupBucket   = []byte("import_dedup")           // persistent IMPORT_DIR dedup records & sourceHash->contentHash map
	SystemMetaBucket    = []byte("system_meta")
)

// DB 封装主数据库操作（图书、进度、书签）。
// Session 数据存储在独立数据库 SessionDB 中以避免锁竞争。
type DB struct {
	*bbolt.DB
	sessionDB           *SessionDB
	uploadSnapshots     uploadSnapshots
	writeCoalescer      writeCoalescer
	readingPruneMu      sync.Mutex
	lastReadingPruneDay string
	summaryRev          atomic.Uint64
	statsRev            atomic.Uint64
	summaryCommitting   atomic.Int32
	statsCommitting     atomic.Int32
}

type revMask uint8

const (
	revSummary revMask = 1 << iota
	revStats
)

type writeResult struct {
	mutated bool
	revs    revMask
}

type writeOutcome struct {
	res writeResult
	err error
}

type writeSignal struct {
	batch   []*writeRequest
	outcome writeOutcome
	runSolo bool
}

type writeRequest struct {
	fn     func(*bbolt.Tx) (writeResult, error)
	signal chan writeSignal
}

type writeCoalescer struct {
	mu       sync.Mutex
	inFlight bool
	pending  []*writeRequest
}

func (db *DB) beginRevCommit(revs revMask) {
	if revs&revSummary != 0 {
		db.summaryCommitting.Add(1)
	}
	if revs&revStats != 0 {
		db.statsCommitting.Add(1)
	}
}

func (db *DB) finishRevCommit(revs revMask, committed bool) {
	if committed {
		if revs&revSummary != 0 {
			db.bumpSummaryRev()
		}
		if revs&revStats != 0 {
			db.bumpStatsRev()
		}
	}
	if revs&revSummary != 0 {
		db.summaryCommitting.Add(-1)
	}
	if revs&revStats != 0 {
		db.statsCommitting.Add(-1)
	}
}

func (c *writeCoalescer) handoffOrRelease() {
	c.mu.Lock()
	if len(c.pending) == 0 {
		c.inFlight = false
		c.mu.Unlock()
		return
	}
	var batch []*writeRequest
	if len(c.pending) <= maxCoalescedBatchSize {
		batch = c.pending
		c.pending = nil
	} else {
		batch = make([]*writeRequest, maxCoalescedBatchSize)
		copy(batch, c.pending[:maxCoalescedBatchSize])
		remaining := copy(c.pending, c.pending[maxCoalescedBatchSize:])
		clear(c.pending[remaining:])
		c.pending = c.pending[:remaining]
	}
	c.mu.Unlock()

	batch[0].signal <- writeSignal{batch: batch}
}

// writeCoalesced executes fn in a synchronous bbolt write transaction.
// When no coalesced write is in flight, fn runs immediately in db.Update with
// zero timer delay. Concurrent callers arriving while a write is in flight are
// grouped into the next transaction so they share one durable fsync.
//
// fn must return (writeResult, err):
//   - mutated == false promises fn did not modify tx; both no-ops and pre-write
//     errors complete without rolling back sibling operations in the same batch.
//   - mutated == true with err != nil, or a panic inside fn, rolls back the
//     batch transaction and re-runs only the failing operation solo.
//   - revs marks which handler cache revisions must be hidden during tx.Commit
//     (before bbolt publishes the meta page ahead of fdatasync) and incremented
//     once the commit completes.
func (db *DB) writeCoalesced(fn func(*bbolt.Tx) (writeResult, error)) (writeResult, error) {
	c := &db.writeCoalescer
	c.mu.Lock()
	if !c.inFlight {
		c.inFlight = true
		c.mu.Unlock()
		defer c.handoffOrRelease()
		return db.runSoloWrite(fn)
	}
	req := &writeRequest{
		fn:     fn,
		signal: make(chan writeSignal, 1),
	}
	c.pending = append(c.pending, req)
	c.mu.Unlock()

	sig := <-req.signal
	if sig.runSolo {
		return db.runSoloWrite(fn)
	}
	if sig.batch != nil {
		outcome, runSolo := db.executeCoalescedLeader(sig.batch)
		if runSolo {
			return db.runSoloWrite(fn)
		}
		return outcome.res, outcome.err
	}
	return sig.outcome.res, sig.outcome.err
}

func (db *DB) executeCoalescedLeader(batch []*writeRequest) (writeOutcome, bool) {
	defer db.writeCoalescer.handoffOrRelease()
	if len(batch) == 1 {
		res, err := db.runSoloWrite(batch[0].fn)
		return writeOutcome{res: res, err: err}, false
	}
	return db.runCoalescedBatch(batch)
}

func (db *DB) runSoloWrite(fn func(*bbolt.Tx) (writeResult, error)) (writeResult, error) {
	var res writeResult
	var opErr error
	var committing revMask
	committed := false
	defer func() {
		if committing != 0 {
			db.finishRevCommit(committing, committed)
		}
	}()
	txErr := db.Update(func(tx *bbolt.Tx) error {
		res = writeResult{}
		opErr = nil
		committing = 0
		res, opErr = fn(tx)
		if opErr != nil {
			return opErr
		}
		if !res.mutated {
			return errCoalescedNoop
		}
		committing = res.revs
		db.beginRevCommit(committing)
		return nil
	})
	committed = txErr == nil
	if errors.Is(txErr, errCoalescedNoop) && !res.mutated && opErr == nil {
		return writeResult{}, nil
	}
	if txErr != nil {
		return writeResult{}, txErr
	}
	return res, nil
}

func (db *DB) runCoalescedBatch(batch []*writeRequest) (leaderOutcome writeOutcome, leaderSolo bool) {
	delivered := make([]bool, len(batch))
	delivered[0] = true
	defer func() {
		for i := 1; i < len(batch); i++ {
			if !delivered[i] {
				delivered[i] = true
				batch[i].signal <- writeSignal{runSolo: true}
			}
		}
	}()

	type indexedReq struct {
		idx int
		req *writeRequest
	}
	active := make([]indexedReq, len(batch))
	for i, req := range batch {
		active[i] = indexedReq{idx: i, req: req}
	}

	attempt := make([]writeOutcome, len(batch))
	for len(active) > 0 {
		abortPos := -1
		anyMutated := false

		txErr := func() error {
			var committing revMask
			committed := false
			defer func() {
				if committing != 0 {
					db.finishRevCommit(committing, committed)
				}
			}()
			err := db.Update(func(tx *bbolt.Tx) error {
				abortPos = -1
				anyMutated = false
				committing = 0
				var batchRevs revMask
				for pos, item := range active {
					res, err, panicked := safelyCallCoalesced(item.req.fn, tx)
					if panicked || (err != nil && res.mutated) {
						abortPos = pos
						return errCoalescedAbort
					}
					attempt[pos] = writeOutcome{res: res, err: err}
					if res.mutated {
						anyMutated = true
						batchRevs |= res.revs
					}
				}
				if !anyMutated {
					return errCoalescedNoop
				}
				committing = batchRevs
				db.beginRevCommit(committing)
				return nil
			})
			committed = err == nil
			return err
		}()

		if abortPos >= 0 {
			failed := active[abortPos]
			active = slices.Delete(active, abortPos, abortPos+1)
			if failed.idx == 0 {
				leaderSolo = true
			} else {
				delivered[failed.idx] = true
				failed.req.signal <- writeSignal{runSolo: true}
			}
			continue
		}

		noChangesCommitted := !anyMutated && errors.Is(txErr, errCoalescedNoop)
		for pos, item := range active {
			var outcome writeOutcome
			if txErr == nil || noChangesCommitted {
				outcome = attempt[pos]
			} else {
				outcome = writeOutcome{err: txErr}
			}
			if item.idx == 0 {
				leaderOutcome = outcome
			} else {
				delivered[item.idx] = true
				item.req.signal <- writeSignal{outcome: outcome}
			}
		}
		break
	}
	return leaderOutcome, leaderSolo
}

func safelyCallCoalesced(fn func(*bbolt.Tx) (writeResult, error), tx *bbolt.Tx) (res writeResult, err error, panicked bool) {
	completed := false
	defer func() {
		if !completed {
			_ = recover()
			panicked = true
		}
	}()
	res, err = fn(tx)
	completed = true
	return res, err, false
}

// SummaryRevision returns a monotonically increasing generation counter bumped
// on any book, category, or progress mutation. Returns 0 while a summary-mutating
// transaction is committing so readers bypass stale cached payloads during bbolt's
// writeMeta/fdatasync window.
func (db *DB) SummaryRevision() uint64 {
	if db.summaryCommitting.Load() > 0 {
		return 0
	}
	return db.summaryRev.Load()
}

// StatsRevision returns a monotonically increasing generation counter bumped on
// any reading-time or book-title/deletion mutation. Returns 0 while a
// stats-mutating transaction is committing so readers bypass stale cached
// payloads during bbolt's writeMeta/fdatasync window.
func (db *DB) StatsRevision() uint64 {
	if db.statsCommitting.Load() > 0 {
		return 0
	}
	return db.statsRev.Load()
}

func (db *DB) bumpSummaryRev() {
	db.summaryRev.Add(1)
}

func (db *DB) bumpStatsRev() {
	db.statsRev.Add(1)
}

// Open 打开主数据库和独立 session 数据库。
// session 数据库文件路径为 path + ".sessions"。
func Open(path string) (*DB, error) {
	db, err := bbolt.Open(path, 0600, &bbolt.Options{
		Timeout:        1 * time.Second,
		FreelistType:   bbolt.FreelistMapType,
		NoFreelistSync: true,
	})
	if err != nil {
		return nil, err
	}

	sessionPath := sessionDBPath(path)
	sessionDB, err := OpenSession(sessionPath)
	if err != nil {
		db.Close()
		return nil, fmt.Errorf("open session database: %w", err)
	}

	resDB := &DB{DB: db, sessionDB: sessionDB}
	resDB.summaryRev.Store(1)
	resDB.statsRev.Store(1)
	if err := resDB.runMigrations(); err != nil {
		db.Close()
		sessionDB.Close()
		return nil, err
	}

	return resDB, nil
}

// sessionDBPath 返回与主数据库路径对应的 session 数据库文件路径。
func sessionDBPath(mainPath string) string {
	return mainPath + ".sessions"
}

// Close 关闭主数据库和 session 数据库。
func (db *DB) Close() error {
	var firstErr error
	if db.sessionDB != nil {
		if err := db.sessionDB.Close(); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	if db.DB != nil {
		if err := db.DB.Close(); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}

// Check verifies that the main database can start a read transaction and that
// its essential buckets remain available. It is safe to call from readiness
// probes and does not mutate application data.
func (db *DB) Check() error {
	if err := db.View(func(tx *bbolt.Tx) error {
		for _, bucket := range [][]byte{BooksBucket, ProgressBucket, SystemMetaBucket} {
			if tx.Bucket(bucket) == nil {
				return fmt.Errorf("required bucket %q is missing", bucket)
			}
		}
		return nil
	}); err != nil {
		return err
	}
	if db.sessionDB == nil {
		return fmt.Errorf("session database is unavailable")
	}
	return db.sessionDB.View(func(tx *bbolt.Tx) error {
		if tx.Bucket(SessionsBucket) == nil {
			return fmt.Errorf("required session bucket is missing")
		}
		return nil
	})
}

// BackupTo writes a consistent, online snapshot of the main database. bbolt
// creates the snapshot from a read transaction, so writers remain available.
func (db *DB) BackupTo(path string) error {
	return db.BackupToContext(context.Background(), path)
}

// BackupToContext writes a consistent online snapshot of the main database,
// aborting writes if ctx is canceled. File fsync runs after releasing the read tx.
func (db *DB) BackupToContext(ctx context.Context, path string) error {
	if ctx == nil {
		ctx = context.Background()
	}
	return backupBboltToFileContext(ctx, db.DB, path, 0600)
}

// SessionBackupTo snapshots the session database together with the main
// database. Keeping it separate avoids exposing the internal session store.
func (db *DB) SessionBackupTo(path string) error {
	return db.SessionBackupToContext(context.Background(), path)
}

// SessionBackupToContext snapshots the session database, aborting writes if ctx
// is canceled.
func (db *DB) SessionBackupToContext(ctx context.Context, path string) error {
	if db.sessionDB == nil {
		return fmt.Errorf("session database is unavailable")
	}
	return db.sessionDB.BackupToContext(ctx, path)
}

type ctxWriter struct {
	ctx context.Context
	w   io.Writer
}

func (cw ctxWriter) Write(p []byte) (int, error) {
	if err := cw.ctx.Err(); err != nil {
		return 0, err
	}
	return cw.w.Write(p)
}

func backupBboltToFileContext(ctx context.Context, boltDB *bbolt.DB, path string, mode os.FileMode) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	f, err := os.OpenFile(path, os.O_RDWR|os.O_CREATE|os.O_TRUNC, mode)
	if err != nil {
		return err
	}
	writeErr := boltDB.View(func(tx *bbolt.Tx) error {
		_, err := tx.WriteTo(ctxWriter{ctx: ctx, w: f})
		return err
	})
	var syncErr error
	if writeErr == nil {
		syncErr = f.Sync()
	}
	closeErr := f.Close()
	if err := errors.Join(writeErr, syncErr, closeErr); err != nil {
		_ = os.Remove(path)
		return err
	}
	return nil
}

func updateOrNoop(db *bbolt.DB, fn func(*bbolt.Tx) error) error {
	err := db.Update(fn)
	if errors.Is(err, errNoChange) {
		return nil
	}
	return err
}

func uniqueNonEmptyStrings(values []string) []string {
	seen := make(map[string]bool, len(values))
	result := make([]string, 0, len(values))
	for _, value := range values {
		value = strings.TrimSpace(value)
		if value == "" || seen[value] {
			continue
		}
		seen[value] = true
		result = append(result, value)
	}
	return result
}

func normalizeCategoryName(value *string) *string {
	if value == nil {
		return nil
	}
	category := strings.TrimSpace(*value)
	if category == "" {
		return nil
	}
	return &category
}
