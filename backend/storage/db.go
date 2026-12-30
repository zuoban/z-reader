package storage

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"go.etcd.io/bbolt"
)

var errNoChange = errors.New("no change")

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
	readingPruneMu      sync.Mutex
	lastReadingPruneDay string
	summaryRev          atomic.Uint64
	statsRev            atomic.Uint64
}

// SummaryRevision returns a monotonically increasing generation counter bumped
// on any book, category, or progress mutation.
func (db *DB) SummaryRevision() uint64 {
	return db.summaryRev.Load()
}

// StatsRevision returns a monotonically increasing generation counter bumped on
// any reading-time or book-title/deletion mutation.
func (db *DB) StatsRevision() uint64 {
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

func batchOrNoop(db *bbolt.DB, fn func(*bbolt.Tx) error) error {
	err := db.Batch(fn)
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
