package handlers

import (
	"context"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"time"

	"z-reader/backend/logger"
	"z-reader/backend/storage"
)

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
		case !sameImportFile(old.info, info):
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

func sameImportFile(a, b fs.FileInfo) bool {
	return a != nil && b != nil && os.SameFile(a, b) &&
		a.Size() == b.Size() && a.ModTime().Equal(b.ModTime())
}

// Limit reads even if a writer appends data after the size check.
type importSource struct {
	*io.SectionReader
	io.Closer
}

func (h *BooksHandler) importFile(ctx context.Context, root *os.Root, path string,
	info fs.FileInfo, format, ext string,
) error {
	file, err := root.Open(path)
	if err != nil {
		return err
	}
	defer file.Close()
	unchanged := func() bool {
		opened, err := file.Stat()
		if err != nil || !sameImportFile(opened, info) {
			return false
		}
		current, err := root.Lstat(path)
		return err == nil && sameImportFile(current, info)
	}
	if !unchanged() {
		return errWriteBook
	}
	src := importSource{io.NewSectionReader(file, 0, info.Size()), file}
	_, err = h.ingestBook(ctx, src, info.Name(), info.Size(), format, ext, unchanged)
	return err
}
