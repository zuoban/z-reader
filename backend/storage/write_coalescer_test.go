package storage

import (
	"errors"
	"fmt"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"go.etcd.io/bbolt"

	"z-reader/backend/models"
)

func currentTxID(t *testing.T, db *DB) int {
	t.Helper()
	var id int
	if err := db.View(func(tx *bbolt.Tx) error {
		id = tx.ID()
		return nil
	}); err != nil {
		t.Fatalf("read tx ID: %v", err)
	}
	return id
}

// holdCoalescerLeader blocks a solo writeCoalesced leader inside tx so tests
// can deterministically enqueue pending writes into a single coalesced batch.
func holdCoalescerLeader(t *testing.T, db *DB) (release func()) {
	t.Helper()
	entered := make(chan struct{})
	gate := make(chan struct{})
	done := make(chan error, 1)
	go func() {
		_, err := db.writeCoalesced(func(*bbolt.Tx) (writeResult, error) {
			close(entered)
			<-gate
			return writeResult{}, nil
		})
		done <- err
	}()
	select {
	case <-entered:
	case <-time.After(3 * time.Second):
		t.Fatal("coalescer leader did not enter tx")
	}
	var once sync.Once
	releaseFn := func() {
		once.Do(func() {
			close(gate)
			if err := <-done; err != nil {
				t.Errorf("coalescer gate leader failed: %v", err)
			}
		})
	}
	t.Cleanup(releaseFn)
	return releaseFn
}

func waitForCoalescerPending(t *testing.T, db *DB, want int) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		db.writeCoalescer.mu.Lock()
		n := len(db.writeCoalescer.pending)
		db.writeCoalescer.mu.Unlock()
		if n >= want {
			return
		}
		time.Sleep(time.Millisecond)
	}
	db.writeCoalescer.mu.Lock()
	got := len(db.writeCoalescer.pending)
	db.writeCoalescer.mu.Unlock()
	t.Fatalf("timed out waiting for %d pending coalesced writes, got %d", want, got)
}

func TestSaveProgressNoopDoesNotBumpSummaryRevisionOrWriteTx(t *testing.T) {
	db := openTestDB(t)
	initialTS := time.Date(2026, 5, 1, 10, 0, 0, 0, time.UTC)
	book := &models.Book{
		ID:        "noop-book",
		UserID:    PersonalLibrary,
		Title:     "Noop Book",
		Filename:  "noop.epub",
		Format:    "epub",
		CreatedAt: initialTS,
	}
	if err := db.CreateBook(book); err != nil {
		t.Fatal(err)
	}
	initial := &models.Progress{
		BookID:     book.ID,
		CFI:        "epubcfi(/6/2!/4/2)",
		Percentage: 42.5,
		DeviceID:   "ipad",
		UpdatedAt:  initialTS,
	}
	if err := db.CreateProgress(initial, PersonalLibrary); err != nil {
		t.Fatal(err)
	}

	revBefore := db.SummaryRevision()
	txBefore := currentTxID(t, db)

	// 1. Duplicate CreateProgress from the same device/position is a clean no-op.
	dupCreate := &models.Progress{
		BookID:     book.ID,
		CFI:        initial.CFI,
		Percentage: initial.Percentage,
		DeviceID:   initial.DeviceID,
	}
	if err := db.CreateProgress(dupCreate, PersonalLibrary); err != nil {
		t.Fatalf("duplicate CreateProgress failed: %v", err)
	}
	if !dupCreate.UpdatedAt.Equal(initialTS) {
		t.Fatalf("duplicate CreateProgress UpdatedAt = %v, want %v", dupCreate.UpdatedAt, initialTS)
	}
	if db.SummaryRevision() != revBefore {
		t.Fatalf("duplicate CreateProgress bumped SummaryRevision: %d -> %d", revBefore, db.SummaryRevision())
	}
	if got := currentTxID(t, db); got != txBefore {
		t.Fatalf("duplicate CreateProgress committed write tx: %d -> %d", txBefore, got)
	}

	// 2. Stale expectedUpdatedAt with the same device/position is also a clean no-op.
	staleExpected := initialTS.Add(-time.Minute)
	dupSave := &models.Progress{
		BookID:     book.ID,
		CFI:        initial.CFI,
		Percentage: initial.Percentage,
		DeviceID:   initial.DeviceID,
	}
	if err := db.SaveProgressIfCurrent(dupSave, PersonalLibrary, &staleExpected); err != nil {
		t.Fatalf("idempotent SaveProgressIfCurrent failed: %v", err)
	}
	if !dupSave.UpdatedAt.Equal(initialTS) {
		t.Fatalf("idempotent SaveProgressIfCurrent UpdatedAt = %v, want %v", dupSave.UpdatedAt, initialTS)
	}
	if db.SummaryRevision() != revBefore {
		t.Fatalf("idempotent SaveProgressIfCurrent bumped SummaryRevision: %d -> %d", revBefore, db.SummaryRevision())
	}
	if got := currentTxID(t, db); got != txBefore {
		t.Fatalf("idempotent SaveProgressIfCurrent committed write tx: %d -> %d", txBefore, got)
	}

	// 3. A genuine update bumps SummaryRevision and advances txID.
	realUpdate := &models.Progress{
		BookID:     book.ID,
		CFI:        "epubcfi(/6/4!/4/2)",
		Percentage: 55,
		DeviceID:   initial.DeviceID,
		UpdatedAt:  initialTS.Add(time.Second),
	}
	if err := db.SaveProgressIfCurrent(realUpdate, PersonalLibrary, &initialTS); err != nil {
		t.Fatalf("real SaveProgressIfCurrent failed: %v", err)
	}
	if db.SummaryRevision() != revBefore+1 {
		t.Fatalf("real SaveProgressIfCurrent SummaryRevision = %d, want %d", db.SummaryRevision(), revBefore+1)
	}
	if got := currentTxID(t, db); got != txBefore+1 {
		t.Fatalf("real SaveProgressIfCurrent txID = %d, want %d", got, txBefore+1)
	}
}

func TestWriteCoalescedSingleUserNoBatchDelayFloor(t *testing.T) {
	db := openTestDB(t)
	if db.NoSync || db.SessionDB().NoSync {
		t.Fatal("synchronous persistence must remain enabled (NoSync == false)")
	}
	ts := time.Date(2026, 5, 1, 10, 0, 0, 0, time.UTC)
	if err := db.CreateBook(&models.Book{
		ID:        "fast-book",
		UserID:    PersonalLibrary,
		Title:     "Fast Book",
		Filename:  "fast.epub",
		Format:    "epub",
		CreatedAt: ts,
	}); err != nil {
		t.Fatal(err)
	}
	if err := db.CreateProgress(&models.Progress{
		BookID:     "fast-book",
		CFI:        "epubcfi(/6/2)",
		Percentage: 10,
		DeviceID:   "phone",
		UpdatedAt:  ts,
	}, PersonalLibrary); err != nil {
		t.Fatal(err)
	}

	// With bbolt.DB.Batch (10ms MaxBatchDelay), 10 sequential calls would take >= 100ms.
	// With zero-wait in-flight coalescing, uncontended no-op calls bypass both any timer
	// delay and fsync, finishing far below a single 10ms batch delay.
	start := time.Now()
	for range 10 {
		p := &models.Progress{
			BookID:     "fast-book",
			CFI:        "epubcfi(/6/2)",
			Percentage: 10,
			DeviceID:   "phone",
		}
		if err := db.CreateProgress(p, PersonalLibrary); err != nil {
			t.Fatalf("CreateProgress noop failed: %v", err)
		}
	}
	elapsed := time.Since(start)
	if elapsed >= 50*time.Millisecond {
		t.Fatalf("10 sequential uncontended calls took %v; expected well under 50ms (no 10ms batch delay floor)", elapsed)
	}
}

func TestWriteCoalescedGroupsConcurrentWritesWithoutNoopOrConflictRollback(t *testing.T) {
	db := openTestDB(t)
	now := time.Date(2026, 5, 2, 12, 0, 0, 0, time.UTC)
	for i := range 6 {
		id := fmt.Sprintf("book-%d", i)
		if err := db.CreateBook(&models.Book{
			ID:        id,
			UserID:    PersonalLibrary,
			Title:     id,
			Filename:  id + ".epub",
			Format:    "epub",
			CreatedAt: now,
		}); err != nil {
			t.Fatal(err)
		}
	}
	// Seed existing progress on book-4 (for no-op) and book-5 (for conflict).
	for _, id := range []string{"book-4", "book-5"} {
		if err := db.CreateProgress(&models.Progress{
			BookID:     id,
			CFI:        "epubcfi(/6/2)",
			Percentage: 30,
			DeviceID:   "reader-1",
			UpdatedAt:  now,
		}, PersonalLibrary); err != nil {
			t.Fatal(err)
		}
	}

	release := holdCoalescerLeader(t, db)
	txBefore := currentTxID(t, db)

	var wg sync.WaitGroup
	errs := make(chan error, 8)
	var conflictGot *models.Progress
	var conflictErr error

	// 4 real progress writes.
	for i := range 4 {
		bookID := fmt.Sprintf("book-%d", i)
		wg.Add(1)
		go func() {
			defer wg.Done()
			errs <- db.SaveProgressIfCurrent(&models.Progress{
				BookID:     bookID,
				CFI:        "epubcfi(/6/4)",
				Percentage: 50,
				DeviceID:   "reader-1",
				UpdatedAt:  now.Add(time.Second),
			}, PersonalLibrary, nil)
		}()
	}
	// 2 no-op progress writes (same device checkpoint).
	for range 2 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			errs <- db.CreateProgress(&models.Progress{
				BookID:     "book-4",
				CFI:        "epubcfi(/6/2)",
				Percentage: 30,
				DeviceID:   "reader-1",
			}, PersonalLibrary)
		}()
	}
	// 1 clean conflict (pre-write validation error).
	wg.Add(1)
	go func() {
		defer wg.Done()
		wrongExpected := now.Add(-time.Hour)
		conflictGot, conflictErr = db.SaveProgressIfCurrentWithConflict(&models.Progress{
			BookID:     "book-5",
			CFI:        "epubcfi(/6/8)",
			Percentage: 80,
			DeviceID:   "reader-2",
			UpdatedAt:  now.Add(time.Second),
		}, PersonalLibrary, &wrongExpected)
	}()
	// 1 real reading time write.
	wg.Add(1)
	go func() {
		defer wg.Done()
		errs <- db.RecordReadingTime([]ReadingCheckpoint{
			{BookID: "book-0", SessionID: "s1", Day: now.Format(time.DateOnly), DurationMS: 12000},
		}, now)
	}()

	waitForCoalescerPending(t, db, 8)
	release()
	wg.Wait()
	close(errs)

	for err := range errs {
		if err != nil {
			t.Fatalf("unexpected error in coalesced batch: %v", err)
		}
	}
	if !errors.Is(conflictErr, ErrProgressConflict) || conflictGot == nil || !conflictGot.UpdatedAt.Equal(now) {
		t.Fatalf("conflict result = (%+v, %v), want ErrProgressConflict with existing timestamp %v", conflictGot, conflictErr, now)
	}

	// All 8 concurrent operations (5 real mutations, 2 no-ops, 1 conflict) must
	// share exactly one committed bbolt transaction without rollback or solo retries.
	if txAfter := currentTxID(t, db); txAfter-txBefore != 1 {
		t.Fatalf("expected 1 committed bbolt write tx for coalesced batch, got %d (%d -> %d)", txAfter-txBefore, txBefore, txAfter)
	}
}

func TestWriteCoalescedAllNoopsSkipsCommit(t *testing.T) {
	db := openTestDB(t)
	now := time.Date(2026, 5, 2, 12, 0, 0, 0, time.UTC)
	if err := db.CreateBook(&models.Book{
		ID:        "noop-batch-book",
		UserID:    PersonalLibrary,
		Title:     "Noop Batch",
		Filename:  "noop-batch.epub",
		Format:    "epub",
		CreatedAt: now,
	}); err != nil {
		t.Fatal(err)
	}
	if err := db.CreateProgress(&models.Progress{
		BookID:     "noop-batch-book",
		CFI:        "epubcfi(/6/2)",
		Percentage: 20,
		DeviceID:   "dev",
		UpdatedAt:  now,
	}, PersonalLibrary); err != nil {
		t.Fatal(err)
	}
	if err := db.RecordReadingTime([]ReadingCheckpoint{
		{BookID: "noop-batch-book", SessionID: "s1", Day: now.Format(time.DateOnly), DurationMS: 5000},
	}, now); err != nil {
		t.Fatal(err)
	}

	summaryRevBefore := db.SummaryRevision()
	statsRevBefore := db.StatsRevision()
	release := holdCoalescerLeader(t, db)
	txBefore := currentTxID(t, db)

	var wg sync.WaitGroup
	errs := make(chan error, 6)
	for range 4 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			errs <- db.CreateProgress(&models.Progress{
				BookID:     "noop-batch-book",
				CFI:        "epubcfi(/6/2)",
				Percentage: 20,
				DeviceID:   "dev",
			}, PersonalLibrary)
		}()
	}
	for range 2 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			errs <- db.RecordReadingTime([]ReadingCheckpoint{
				{BookID: "noop-batch-book", SessionID: "s1", Day: now.Format(time.DateOnly), DurationMS: 5000},
			}, now)
		}()
	}

	waitForCoalescerPending(t, db, 6)
	release()
	wg.Wait()
	close(errs)

	for err := range errs {
		if err != nil {
			t.Fatalf("unexpected error in all-noop batch: %v", err)
		}
	}
	if txAfter := currentTxID(t, db); txAfter != txBefore {
		t.Fatalf("all-noop batch committed write tx: %d -> %d", txBefore, txAfter)
	}
	if db.SummaryRevision() != summaryRevBefore || db.StatsRevision() != statsRevBefore {
		t.Fatalf("all-noop batch bumped revisions: summary %d->%d, stats %d->%d",
			summaryRevBefore, db.SummaryRevision(), statsRevBefore, db.StatsRevision())
	}
}

func TestWriteCoalescedIsolatesPanickingLeaderAndFollower(t *testing.T) {
	for _, leaderPanics := range []bool{false, true} {
		name := "follower_panics"
		if leaderPanics {
			name = "leader_panics"
		}
		t.Run(name, func(t *testing.T) {
			db := openTestDB(t)
			release := holdCoalescerLeader(t, db)

			var goodCalls atomic.Int32
			panicCh := make(chan any, 1)
			goodErrCh := make(chan error, 1)

			launchPanic := func() {
				go func() {
					defer func() {
						panicCh <- recover()
					}()
					_, _ = db.writeCoalesced(func(tx *bbolt.Tx) (writeResult, error) {
						_ = tx.Bucket(SystemMetaBucket).Put([]byte("bad_key"), []byte("should-rollback"))
						panic("boom inside coalesced write")
					})
				}()
			}
			launchGood := func() {
				go func() {
					_, err := db.writeCoalesced(func(tx *bbolt.Tx) (writeResult, error) {
						goodCalls.Add(1)
						if err := tx.Bucket(SystemMetaBucket).Put([]byte("good_key"), []byte("committed")); err != nil {
							return writeResult{mutated: true}, err
						}
						return writeResult{mutated: true}, nil
					})
					goodErrCh <- err
				}()
			}

			if leaderPanics {
				launchPanic()
				waitForCoalescerPending(t, db, 1)
				launchGood()
				waitForCoalescerPending(t, db, 2)
			} else {
				launchGood()
				waitForCoalescerPending(t, db, 1)
				launchPanic()
				waitForCoalescerPending(t, db, 2)
			}

			release()

			if gotPanic := <-panicCh; gotPanic != "boom inside coalesced write" {
				t.Fatalf("expected panic to propagate on caller goroutine, got %v", gotPanic)
			}
			if err := <-goodErrCh; err != nil {
				t.Fatalf("sibling write failed after isolated panic: %v", err)
			}

			if err := db.View(func(tx *bbolt.Tx) error {
				meta := tx.Bucket(SystemMetaBucket)
				if got := string(meta.Get([]byte("good_key"))); got != "committed" {
					t.Fatalf("good_key = %q, want committed", got)
				}
				if got := meta.Get([]byte("bad_key")); got != nil {
					t.Fatalf("bad_key persisted despite panic rollback: %q", got)
				}
				return nil
			}); err != nil {
				t.Fatal(err)
			}

			// Verify coalescer is cleanly released for subsequent writes.
			res, err := db.writeCoalesced(func(tx *bbolt.Tx) (writeResult, error) {
				if err := tx.Bucket(SystemMetaBucket).Put([]byte("after_panic"), []byte("ok")); err != nil {
					return writeResult{mutated: true}, err
				}
				return writeResult{mutated: true}, nil
			})
			if err != nil || !res.mutated {
				t.Fatalf("follow-up writeCoalesced = (%+v, %v), want (mutated=true, nil)", res, err)
			}
		})
	}
}

func TestWriteCoalescedSynchronousPersistenceAcrossReopen(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "durable.db")
	db, err := Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	if db.NoSync || db.SessionDB().NoSync {
		_ = db.Close()
		t.Fatal("NoSync must remain false for synchronous persistence")
	}

	now := time.Date(2026, 5, 3, 9, 0, 0, 0, time.UTC)
	for _, id := range []string{"b1", "b2", "b3"} {
		if err := db.CreateBook(&models.Book{
			ID:        id,
			UserID:    PersonalLibrary,
			Title:     "Before " + id,
			Filename:  id + ".epub",
			Format:    "epub",
			CreatedAt: now,
		}); err != nil {
			_ = db.Close()
			t.Fatal(err)
		}
	}
	job, err := db.CreateReparseJob([]string{"b3"}, ReparseForce)
	if err != nil {
		_ = db.Close()
		t.Fatal(err)
	}
	if _, err := db.SetReparseStatus(job.ID, ReparseRunning, ""); err != nil {
		_ = db.Close()
		t.Fatal(err)
	}

	// Execute solo + concurrent coalesced writes across progress, stats, and reparse.
	if err := db.SaveProgressIfCurrent(&models.Progress{
		BookID:     "b1",
		CFI:        "epubcfi(/6/2)",
		Percentage: 15,
		DeviceID:   "solo",
		UpdatedAt:  now,
	}, PersonalLibrary, nil); err != nil {
		_ = db.Close()
		t.Fatal(err)
	}

	var wg sync.WaitGroup
	errs := make(chan error, 3)
	wg.Add(3)
	go func() {
		defer wg.Done()
		errs <- db.SaveProgressIfCurrent(&models.Progress{
			BookID:     "b2",
			CFI:        "epubcfi(/6/6)",
			Percentage: 65,
			DeviceID:   "concurrent",
			UpdatedAt:  now.Add(time.Second),
		}, PersonalLibrary, nil)
	}()
	go func() {
		defer wg.Done()
		errs <- db.RecordReadingTime([]ReadingCheckpoint{
			{BookID: "b1", SessionID: "s1", Day: now.Format(time.DateOnly), DurationMS: 45000},
		}, now)
	}()
	go func() {
		defer wg.Done()
		_, err := db.FinishReparseItem(job.ID, 0, func(b *models.Book) bool {
			b.Title = "After b3"
			return true
		})
		errs <- err
	}()
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			_ = db.Close()
			t.Fatalf("concurrent coalesced write failed: %v", err)
		}
	}

	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	reopened, err := Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = reopened.Close() })

	p1, err := reopened.GetProgress("b1", PersonalLibrary)
	if err != nil || p1 == nil || p1.Percentage != 15 {
		t.Fatalf("reopened progress b1 = (%+v, %v)", p1, err)
	}
	p2, err := reopened.GetProgress("b2", PersonalLibrary)
	if err != nil || p2 == nil || p2.Percentage != 65 {
		t.Fatalf("reopened progress b2 = (%+v, %v)", p2, err)
	}
	stats, err := reopened.ReadingStats(now)
	if err != nil || stats.TotalMS != 45000 {
		t.Fatalf("reopened reading stats = (%+v, %v)", stats, err)
	}
	b3, err := reopened.GetBookForUser("b3", PersonalLibrary)
	if err != nil || b3 == nil || b3.Title != "After b3" {
		t.Fatalf("reopened reparsed book b3 = (%+v, %v)", b3, err)
	}
}

func TestRevisionHiddenDuringCommitAndRestoredOnRollback(t *testing.T) {
	db := openTestDB(t)
	s0 := db.SummaryRevision()
	st0 := db.StatsRevision()

	// Uncommitted (rolled back) commit window must hide revision while active
	// and restore the original revision without bumping.
	db.beginRevCommit(revSummary | revStats)
	if db.SummaryRevision() != 0 || db.StatsRevision() != 0 {
		t.Fatalf("expected 0 revisions during commit, got summary=%d stats=%d", db.SummaryRevision(), db.StatsRevision())
	}
	db.finishRevCommit(revSummary|revStats, false)
	if db.SummaryRevision() != s0 || db.StatsRevision() != st0 {
		t.Fatalf("rollback modified revisions: summary %d->%d, stats %d->%d", s0, db.SummaryRevision(), st0, db.StatsRevision())
	}

	// Committed window must bump revisions before exposing them again.
	db.beginRevCommit(revSummary | revStats)
	if db.SummaryRevision() != 0 || db.StatsRevision() != 0 {
		t.Fatalf("expected 0 revisions during commit, got summary=%d stats=%d", db.SummaryRevision(), db.StatsRevision())
	}
	db.finishRevCommit(revSummary|revStats, true)
	if db.SummaryRevision() != s0+1 || db.StatsRevision() != st0+1 {
		t.Fatalf("commit did not increment revisions: summary %d->%d, stats %d->%d", s0, db.SummaryRevision(), st0, db.StatsRevision())
	}
}
