package handlers

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"sync"
	"time"

	"z-reader/backend/logger"
	"z-reader/backend/models"
)

const (
	legacyHashBatchSize    = 16
	legacyMissingBaseDelay = 5 * time.Minute
	legacyMissingMaxDelay  = time.Hour
)

type legacyHashRequest struct {
	ctx    context.Context
	userID string
	force  bool
	done   chan error
}

type legacyHashBackfill struct {
	handler           *BooksHandler
	requests          chan legacyHashRequest
	stop              chan struct{}
	done              chan struct{}
	once              sync.Once
	missingMu         sync.Mutex
	missingRetryAfter map[string]time.Time
	missingAttempts   map[string]int
}

func newLegacyHashBackfill(handler *BooksHandler) *legacyHashBackfill {
	worker := &legacyHashBackfill{
		handler:           handler,
		requests:          make(chan legacyHashRequest),
		stop:              make(chan struct{}),
		done:              make(chan struct{}),
		missingRetryAfter: make(map[string]time.Time),
		missingAttempts:   make(map[string]int),
	}
	go worker.run()
	return worker
}

func (worker *legacyHashBackfill) catchUp(ctx context.Context, userID string) error {
	return worker.request(ctx, userID, true)
}

func (worker *legacyHashBackfill) catchUpForUpload(ctx context.Context, userID string) error {
	return worker.request(ctx, userID, false)
}

func (worker *legacyHashBackfill) request(ctx context.Context, userID string, force bool) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	// The common path reads at most one missing-hash index entry.
	books, _, err := worker.handler.db.ListBooksMissingHash(&userID, "", 1)
	if err != nil || len(books) == 0 {
		return err
	}
	req := legacyHashRequest{
		ctx:    ctx,
		userID: userID,
		force:  force,
		done:   make(chan error, 1),
	}
	select {
	case worker.requests <- req:
	case <-ctx.Done():
		return ctx.Err()
	case <-worker.stop:
		return fmt.Errorf("hash backfill stopped")
	}
	select {
	case err := <-req.done:
		return err
	case <-ctx.Done():
		return ctx.Err()
	case <-worker.stop:
		return fmt.Errorf("hash backfill stopped")
	}
}

func (worker *legacyHashBackfill) stopAsync() <-chan struct{} {
	worker.once.Do(func() { close(worker.stop) })
	return worker.done
}

func (worker *legacyHashBackfill) run() {
	defer close(worker.done)
	timer := time.NewTimer(0)
	defer timer.Stop()
	cursor := ""
	for {
		select {
		case <-worker.stop:
			return
		case req := <-worker.requests:
			next := ""
			var err error
			for {
				if req.ctx != nil {
					if ctxErr := req.ctx.Err(); ctxErr != nil {
						err = ctxErr
						break
					}
				}
				select {
				case <-worker.stop:
					req.done <- fmt.Errorf("hash backfill stopped")
					return
				default:
				}
				next, err = worker.batch(req.ctx, &req.userID, next, req.force)
				if err != nil || next == "" {
					break
				}
			}
			req.done <- err
		case <-timer.C:
			next, err := worker.batch(context.Background(), nil, cursor, false)
			cursor = next
			delay := 100 * time.Millisecond
			if err != nil || cursor == "" {
				cursor = ""
				delay = time.Minute
			}
			timer.Reset(delay)
		}
	}
}

type legacyHashReader struct {
	ctx  context.Context
	stop <-chan struct{}
	r    io.Reader
}

func (lr *legacyHashReader) Read(p []byte) (int, error) {
	if lr.ctx != nil {
		if err := lr.ctx.Err(); err != nil {
			return 0, err
		}
	}
	select {
	case <-lr.stop:
		return 0, fmt.Errorf("hash backfill stopped")
	default:
	}
	return lr.r.Read(p)
}

func (worker *legacyHashBackfill) isMissingDeferred(bookID string, now time.Time) bool {
	worker.missingMu.Lock()
	defer worker.missingMu.Unlock()
	retryAfter, ok := worker.missingRetryAfter[bookID]
	return ok && now.Before(retryAfter)
}

func (worker *legacyHashBackfill) clearMissingBackoff(bookID string) {
	worker.missingMu.Lock()
	delete(worker.missingRetryAfter, bookID)
	delete(worker.missingAttempts, bookID)
	worker.missingMu.Unlock()
}

func (worker *legacyHashBackfill) recordMissingBackoff(bookID string, now time.Time) {
	worker.missingMu.Lock()
	defer worker.missingMu.Unlock()
	attempts := worker.missingAttempts[bookID]
	shift := min(attempts, 4)
	delay := legacyMissingBaseDelay << shift
	if delay > legacyMissingMaxDelay {
		delay = legacyMissingMaxDelay
	}
	worker.missingAttempts[bookID] = attempts + 1
	worker.missingRetryAfter[bookID] = now.Add(delay)
}

func (worker *legacyHashBackfill) batch(ctx context.Context, userID *string, cursor string, force bool) (string, error) {
	books, next, err := worker.handler.db.ListBooksMissingHash(userID, cursor, legacyHashBatchSize)
	if err != nil {
		return "", err
	}
	hashes := make([]models.Book, 0, len(books))
	now := time.Now()
	for _, book := range books {
		if ctx != nil {
			if ctxErr := ctx.Err(); ctxErr != nil {
				return "", ctxErr
			}
		}
		select {
		case <-worker.stop:
			return "", fmt.Errorf("hash backfill stopped")
		default:
		}
		if !force && worker.isMissingDeferred(book.ID, now) {
			continue
		}
		file, _, err := openUploadFile(worker.handler.cfg.UploadDir, book.Filename)
		if err == nil {
			var hash string
			hash, err = hashBook(&legacyHashReader{ctx: ctx, stop: worker.stop, r: file})
			file.Close()
			if err == nil {
				worker.clearMissingBackoff(book.ID)
				book.ContentHash = hash
				hashes = append(hashes, book)
				continue
			}
		}
		if ctx != nil && ctx.Err() != nil && errors.Is(err, ctx.Err()) {
			return "", err
		}
		select {
		case <-worker.stop:
			return "", fmt.Errorf("hash backfill stopped")
		default:
		}
		if errors.Is(err, os.ErrNotExist) {
			worker.recordMissingBackoff(book.ID, now)
		}
		// Keep the durable entry: restored files and restarts get another attempt.
		logger.Warn("Legacy book hash backfill deferred",
			slog.String("book_id", book.ID), slog.Any("error", err))
	}
	if err := worker.handler.db.BackfillBookContentHashes(hashes); err != nil {
		return "", err
	}
	return next, nil
}
