package handlers

import (
	"context"
	"errors"
	"io"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"z-reader/backend/logger"
	"z-reader/backend/storage"
)

const (
	defaultImportVerifyInterval = 24 * time.Hour
	importCoarseTimestampWindow = 2 * time.Second
)

type importFileIdentity struct {
	Device        uint64
	Inode         uint64
	CtimeUnixNano int64
	Strong        bool
}

type importTestHooks struct {
	nowFn          func() time.Time
	verifyInterval time.Duration
	identityFn     func(fs.FileInfo) importFileIdentity
	readBytes      *atomic.Int64
	hashBytes      *atomic.Int64
	fastPathHits   *atomic.Int64
}

var (
	importReadBytesTotal atomic.Int64
	importHooksActive    atomic.Bool
	importHooksMu        sync.RWMutex
	importHooksByHandler = map[*BooksHandler]importTestHooks{}
)

func (h *BooksHandler) setImportTestHooks(hooks importTestHooks) func() {
	importHooksMu.Lock()
	importHooksByHandler[h] = hooks
	importHooksActive.Store(true)
	importHooksMu.Unlock()
	return func() {
		importHooksMu.Lock()
		delete(importHooksByHandler, h)
		importHooksActive.Store(len(importHooksByHandler) > 0)
		importHooksMu.Unlock()
	}
}

func (h *BooksHandler) importHooks() importTestHooks {
	if !importHooksActive.Load() {
		return importTestHooks{}
	}
	importHooksMu.RLock()
	hooks := importHooksByHandler[h]
	importHooksMu.RUnlock()
	return hooks
}

func (h *BooksHandler) importNow() time.Time {
	if hooks := h.importHooks(); hooks.nowFn != nil {
		return hooks.nowFn()
	}
	return time.Now()
}

func (h *BooksHandler) importVerifyInterval() time.Duration {
	if hooks := h.importHooks(); hooks.verifyInterval > 0 {
		return hooks.verifyInterval
	}
	return defaultImportVerifyInterval
}

func (h *BooksHandler) inspectImportIdentity(info fs.FileInfo) importFileIdentity {
	if hooks := h.importHooks(); hooks.identityFn != nil {
		return hooks.identityFn(info)
	}
	return inspectImportFileIdentity(info)
}

type importEntry struct {
	info fs.FileInfo
	done bool
}

type importCounts struct {
	added, duplicates, failed, waiting int
}

// WatchImports serializes scans. Wait a full interval after each pass so a slow
// mount cannot build up work or shorten the stability check for a new file.
func (h *BooksHandler) WatchImports(ctx context.Context) {
	var previous map[string]importEntry
	for ctx.Err() == nil {
		current, counts, err := h.scanImports(ctx, previous)
		if ctx.Err() != nil {
			return
		}
		if err != nil {
			logger.Warn("Cannot scan IMPORT_DIR; check mount and permissions")
		} else {
			previous = current
			logger.Info("Library import scan", "added", counts.added, "duplicates", counts.duplicates,
				"failed", counts.failed, "waiting", counts.waiting)
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(time.Duration(h.cfg.ImportIntervalSeconds) * time.Second):
		}
	}
}

func (h *BooksHandler) scanImports(ctx context.Context, previous map[string]importEntry) (
	map[string]importEntry, importCounts, error,
) {
	var counts importCounts
	root, err := os.OpenRoot(h.cfg.ImportDir)
	if err != nil {
		return nil, counts, err
	}
	defer root.Close()
	uploads, err := os.Stat(h.cfg.UploadDir)
	if err != nil {
		return nil, counts, err
	}
	current := make(map[string]importEntry)
	err = fs.WalkDir(root.FS(), ".", func(path string, entry fs.DirEntry, walkErr error) error {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if walkErr != nil {
			counts.failed++
			return nil
		}
		if path != "." && strings.HasPrefix(entry.Name(), ".") {
			if entry.IsDir() {
				return fs.SkipDir
			}
			return nil
		}
		ext := strings.ToLower(filepath.Ext(entry.Name()))
		format := supportedBookFormats[ext]
		if !entry.IsDir() && (format == "" || !entry.Type().IsRegular()) {
			return nil
		}
		info, err := entry.Info()
		if err != nil {
			counts.failed++
			return nil
		}
		if entry.IsDir() {
			if os.SameFile(info, uploads) {
				return fs.SkipDir
			}
			return nil
		}
		if !info.Mode().IsRegular() || info.Size() == 0 ||
			(h.cfg.MaxUploadBytes > 0 && info.Size() > h.cfg.MaxUploadBytes) {
			counts.failed++
			return nil
		}

		old := previous[path]
		next := importEntry{info: info}
		switch {
		case !h.sameImportFile(old.info, info):
			counts.waiting++
		case old.done:
			next.done = true
		default:
			err := h.importFile(ctx, root, filepath.FromSlash(path), info, format, ext)
			switch {
			case err == nil:
				counts.added++
				next.done = true
			case errors.Is(err, storage.ErrDuplicateBookContent):
				counts.duplicates++
				next.done = true
			default:
				counts.failed++
			}
		}
		current[path] = next
		return nil
	})
	return current, counts, err
}

func (h *BooksHandler) sameImportFile(a, b fs.FileInfo) bool {
	if a == nil || b == nil || !os.SameFile(a, b) ||
		a.Size() != b.Size() || !a.ModTime().Equal(b.ModTime()) {
		return false
	}
	idA := h.inspectImportIdentity(a)
	idB := h.inspectImportIdentity(b)
	if idA.Strong || idB.Strong {
		return idA == idB
	}
	return true
}

type countingImportSectionReader struct {
	*io.SectionReader
	readBytes *atomic.Int64
	hashBytes *atomic.Int64
}

func (r *countingImportSectionReader) record(n int) {
	if n <= 0 {
		return
	}
	importReadBytesTotal.Add(int64(n))
	if r.readBytes != nil {
		r.readBytes.Add(int64(n))
	}
	if r.hashBytes != nil {
		r.hashBytes.Add(int64(n))
	}
}

func (r *countingImportSectionReader) Read(p []byte) (int, error) {
	n, err := r.SectionReader.Read(p)
	r.record(n)
	return n, err
}

func (r *countingImportSectionReader) ReadAt(p []byte, off int64) (int, error) {
	n, err := r.SectionReader.ReadAt(p, off)
	r.record(n)
	return n, err
}

// Limit reads even if a writer appends data after the size check.
type importSource struct {
	*countingImportSectionReader
	io.Closer
}

type ctxReader struct {
	ctx context.Context
	r   io.Reader
}

func (cr ctxReader) Read(p []byte) (int, error) {
	if err := cr.ctx.Err(); err != nil {
		return 0, err
	}
	return cr.r.Read(p)
}

func hashBookContext(ctx context.Context, src io.Reader) (string, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	return hashBook(ctxReader{ctx: ctx, r: src})
}

func importTimestampsOutsideCoarseWindow(modTime time.Time, ctimeNano int64, ref time.Time) bool {
	if modTime.UnixNano() <= 0 || ctimeNano <= 0 {
		return false
	}
	ctime := time.Unix(0, ctimeNano)
	return ref.Sub(modTime) >= importCoarseTimestampWindow &&
		ref.Sub(ctime) >= importCoarseTimestampWindow
}

func canSkipImportHash(
	rec *storage.ImportDedupRecord,
	format string,
	info fs.FileInfo,
	curID importFileIdentity,
	now time.Time,
	verifyInterval time.Duration,
) bool {
	if rec == nil || rec.Format != format || rec.SourceHash == "" || rec.ContentHash == "" {
		return false
	}
	if !rec.IdentityStrong || !curID.Strong ||
		rec.Inode == 0 || rec.CtimeUnixNano <= 0 ||
		curID.Inode == 0 || curID.CtimeUnixNano <= 0 {
		return false
	}
	if rec.Device != curID.Device ||
		rec.Inode != curID.Inode ||
		rec.CtimeUnixNano != curID.CtimeUnixNano ||
		rec.Size != info.Size() ||
		rec.ModTimeUnixNano != info.ModTime().UnixNano() {
		return false
	}
	if verifyInterval <= 0 || rec.VerifiedAtUnixNano <= 0 {
		return false
	}
	verifiedAt := time.Unix(0, rec.VerifiedAtUnixNano)
	verifiedAge := now.Sub(verifiedAt)
	if verifiedAge < 0 || verifiedAge >= verifyInterval {
		return false
	}
	modTime := info.ModTime()
	if !importTimestampsOutsideCoarseWindow(modTime, curID.CtimeUnixNano, now) {
		return false
	}
	if !importTimestampsOutsideCoarseWindow(modTime, curID.CtimeUnixNano, verifiedAt) {
		return false
	}
	return true
}

func shouldPersistImportDedupRecord(
	prev, next storage.ImportDedupRecord,
	curID importFileIdentity,
	modTime, now time.Time,
	verifyInterval time.Duration,
) bool {
	sameMetadata := prev.Format == next.Format &&
		prev.Size == next.Size &&
		prev.ModTimeUnixNano == next.ModTimeUnixNano &&
		prev.SourceHash == next.SourceHash &&
		prev.ContentHash == next.ContentHash &&
		prev.Device == next.Device &&
		prev.Inode == next.Inode &&
		prev.CtimeUnixNano == next.CtimeUnixNano &&
		prev.IdentityStrong == next.IdentityStrong
	if !sameMetadata {
		return true
	}
	if prev.VerifiedAtUnixNano <= 0 {
		return true
	}
	prevVerifiedAt := time.Unix(0, prev.VerifiedAtUnixNano)
	verifiedAge := now.Sub(prevVerifiedAt)
	if verifyInterval <= 0 || verifiedAge < 0 || verifiedAge >= verifyInterval {
		return true
	}
	if curID.Strong {
		wasOutside := importTimestampsOutsideCoarseWindow(modTime, curID.CtimeUnixNano, prevVerifiedAt)
		nowOutside := importTimestampsOutsideCoarseWindow(modTime, curID.CtimeUnixNano, now)
		if !wasOutside && nowOutside {
			return true
		}
	}
	return false
}

func (h *BooksHandler) importFile(ctx context.Context, root *os.Root, path string,
	info fs.FileInfo, format, ext string,
) error {
	if err := ctx.Err(); err != nil {
		return err
	}

	hooks := h.importHooks()
	nowFn := h.importNow
	verifyInterval := h.importVerifyInterval()
	importRoot := filepath.Clean(h.cfg.ImportDir)
	relPath := filepath.ToSlash(path)
	size := info.Size()
	modTime := info.ModTime()
	modTimeNano := modTime.UnixNano()
	curID := h.inspectImportIdentity(info)

	rec, err := h.db.GetImportDedupRecord(importRoot, relPath)
	if err != nil {
		return errCheckDuplicate
	}

	// Zero-read fast path: skip opening and hashing only when strong file
	// identity, metadata, verification freshness, coarse-timestamp separation,
	// and the target book in the library all strictly match.
	if canSkipImportHash(rec, format, info, curID, nowFn(), verifyInterval) {
		existing, err := h.findDuplicateBook(ctx, rec.ContentHash)
		if err != nil {
			return errCheckDuplicate
		}
		if existing != nil && normalizeBookFormat(existing.Format, existing.Filename) == format {
			current, statErr := root.Lstat(path)
			if statErr != nil || !current.Mode().IsRegular() || !h.sameImportFile(current, info) {
				return errWriteBook
			}
			if hooks.fastPathHits != nil {
				hooks.fastPathHits.Add(1)
			}
			return storage.ErrDuplicateBookContent
		}
	}

	file, err := root.Open(path)
	if err != nil {
		return err
	}
	defer file.Close()
	unchanged := func() bool {
		opened, err := file.Stat()
		if err != nil || !h.sameImportFile(opened, info) {
			return false
		}
		current, err := root.Lstat(path)
		return err == nil && h.sameImportFile(current, info)
	}
	if !unchanged() {
		return errWriteBook
	}

	hashReader := &countingImportSectionReader{
		SectionReader: io.NewSectionReader(file, 0, size),
		readBytes:     hooks.readBytes,
		hashBytes:     hooks.hashBytes,
	}
	sourceHash, err := hashBookContext(ctx, hashReader)
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return errWriteBook
	}
	if !unchanged() {
		return errWriteBook
	}

	saveDedupRecord := func(contentHash string, forceRefresh bool) {
		if contentHash == "" {
			return
		}
		verifiedNow := nowFn()
		next := storage.ImportDedupRecord{
			Format:             format,
			Size:               size,
			ModTimeUnixNano:    modTimeNano,
			SourceHash:         sourceHash,
			ContentHash:        contentHash,
			Device:             curID.Device,
			Inode:              curID.Inode,
			CtimeUnixNano:      curID.CtimeUnixNano,
			IdentityStrong:     curID.Strong,
			VerifiedAtUnixNano: verifiedNow.UnixNano(),
		}
		if rec != nil {
			if forceRefresh {
				if *rec == next {
					return
				}
			} else if !shouldPersistImportDedupRecord(*rec, next, curID, modTime, verifiedNow, verifyInterval) {
				return
			}
		}
		if putErr := h.db.PutImportDedupRecord(importRoot, relPath, next); putErr != nil {
			logger.Warn("Failed to persist import dedup record", slog.Any("error", putErr))
		}
	}

	if rec != nil && rec.Format == format && rec.SourceHash == sourceHash && rec.ContentHash != "" {
		existing, err := h.findDuplicateBook(ctx, rec.ContentHash)
		if err != nil {
			return errCheckDuplicate
		}
		if existing != nil && normalizeBookFormat(existing.Format, existing.Filename) == format {
			saveDedupRecord(existing.ContentHash, false)
			return storage.ErrDuplicateBookContent
		}
	} else {
		existing, err := h.findDuplicateBook(ctx, sourceHash)
		if err != nil {
			return errCheckDuplicate
		}
		if existing != nil && normalizeBookFormat(existing.Format, existing.Filename) == format {
			saveDedupRecord(existing.ContentHash, false)
			return storage.ErrDuplicateBookContent
		}
		mappedHash, err := h.db.LookupImportContentHash(format, sourceHash)
		if err != nil {
			return errCheckDuplicate
		}
		if mappedHash != "" && mappedHash != sourceHash {
			existing, err := h.findDuplicateBook(ctx, mappedHash)
			if err != nil {
				return errCheckDuplicate
			}
			if existing != nil && normalizeBookFormat(existing.Format, existing.Filename) == format {
				saveDedupRecord(existing.ContentHash, false)
				return storage.ErrDuplicateBookContent
			}
		}
	}

	src := importSource{
		countingImportSectionReader: &countingImportSectionReader{
			SectionReader: io.NewSectionReader(file, 0, size),
			readBytes:     hooks.readBytes,
		},
		Closer: file,
	}
	book, err := h.ingestBook(ctx, src, info.Name(), size, format, ext, unchanged)
	switch {
	case err == nil:
		if book != nil {
			saveDedupRecord(book.ContentHash, true)
		}
		return nil
	case errors.Is(err, storage.ErrDuplicateBookContent):
		if book != nil && normalizeBookFormat(book.Format, book.Filename) == format {
			saveDedupRecord(book.ContentHash, false)
		}
		return err
	default:
		if rec != nil && ctx.Err() == nil {
			if delErr := h.db.DeleteImportDedupRecord(importRoot, relPath); delErr != nil {
				logger.Warn("Failed to delete stale import dedup record", slog.Any("error", delErr))
			}
		}
		return err
	}
}
