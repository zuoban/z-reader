package backup

import (
	"context"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"go.etcd.io/bbolt"

	"z-reader/backend/models"
	"z-reader/backend/storage"
)

func openSnapshot(root *os.Root, name string) (*bbolt.DB, error) {
	db, err := bbolt.Open(name, 0600, &bbolt.Options{
		ReadOnly: true,
		Timeout:  time.Second,
		OpenFile: func(name string, _ int, _ os.FileMode) (*os.File, error) {
			return openRegularBackupFile(root, name)
		},
	})
	if err != nil {
		return nil, fmt.Errorf("open snapshot %s: %w", name, err)
	}
	return db, nil
}

func visitSnapshotUploadsWithHash(
	root *os.Root,
	snapshot string,
	visit func(name, contentHash string) error,
) error {
	db, err := openSnapshot(root, snapshot)
	if err != nil {
		return err
	}
	defer db.Close()
	seen := make(map[string]struct{})
	return db.View(func(tx *bbolt.Tx) error {
		books := tx.Bucket(storage.BooksBucket)
		if books == nil {
			return fmt.Errorf("snapshot is missing the books bucket")
		}
		return books.ForEach(func(id, data []byte) error {
			var book models.Book
			if err := book.UnmarshalDB(data); err != nil {
				return fmt.Errorf("read snapshot book %q: %w", id, err)
			}
			if strings.TrimSpace(book.Filename) == "" {
				return fmt.Errorf("snapshot book %q has no filename", id)
			}
			type uploadRef struct {
				name        string
				contentHash string
			}
			refs := []uploadRef{
				{name: book.Filename, contentHash: strings.TrimSpace(book.ContentHash)},
				{name: book.CoverPath},
				{name: book.CoverThumbPath},
			}
			for _, ref := range refs {
				if ref.name == "" {
					continue
				}
				if !safeRelativePath(ref.name) {
					return fmt.Errorf("snapshot book %q has unsafe upload path %q", id, ref.name)
				}
				name := filepath.Clean(ref.name)
				if _, ok := seen[name]; ok {
					continue
				}
				if err := visit(name, ref.contentHash); err != nil {
					return fmt.Errorf("snapshot book %q upload %q: %w", id, name, err)
				}
				seen[name] = struct{}{}
			}
			return nil
		})
	})
}

func visitSnapshotUploads(root *os.Root, snapshot string, visit func(name string) error) error {
	return visitSnapshotUploadsWithHash(root, snapshot, func(name, _ string) error {
		return visit(name)
	})
}

func copySnapshotUploadsWithDedup(
	ctx context.Context,
	snapshot, source, destination, prevBackupDir string,
	prevManifest Manifest,
	digests map[string]string,
) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	root, err := os.OpenRoot(source)
	if err != nil {
		return err
	}
	defer root.Close()
	if err := os.MkdirAll(destination, 0700); err != nil {
		return err
	}
	snapshotRoot, err := os.OpenRoot(filepath.Dir(snapshot))
	if err != nil {
		return err
	}
	defer snapshotRoot.Close()
	var prevRoot *os.Root
	if prevBackupDir != "" {
		if opened, err := os.OpenRoot(prevBackupDir); err == nil {
			prevRoot = opened
			defer prevRoot.Close()
		}
	}
	var readBuffer []byte
	return visitSnapshotUploadsWithHash(snapshotRoot, filepath.Base(snapshot), func(name, dbContentHash string) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		input, err := openRegularBackupFile(root, name)
		if err != nil {
			return err
		}
		defer input.Close()
		target := filepath.Join(destination, name)
		if err := os.MkdirAll(filepath.Dir(target), 0700); err != nil {
			return err
		}
		info, err := input.Stat()
		if err != nil {
			return err
		}
		manifestKey := filepath.ToSlash(filepath.Join("uploads", name))
		if readBuffer == nil {
			readBuffer = make([]byte, hashBufferSize)
		}
		digest, linked, err := tryHardLinkFromPreviousBackup(
			ctx, input, info, dbContentHash, name, target, prevRoot, prevBackupDir, prevManifest, readBuffer,
		)
		if err != nil {
			return err
		}
		if linked {
			if digests != nil {
				digests[manifestKey] = digest
			}
			return nil
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if _, err := input.Seek(0, io.SeekStart); err != nil {
			return err
		}
		writtenDigest, err := writeCopiedFile(ctx, input, target, 0400, readBuffer, true)
		if err != nil {
			return err
		}
		if digests != nil {
			digests[manifestKey] = writtenDigest
		}
		return nil
	})
}

func tryHardLinkFromPreviousBackup(
	ctx context.Context,
	input *os.File,
	sourceInfo os.FileInfo,
	knownDigest string,
	name, target string,
	prevRoot *os.Root,
	prevBackupDir string,
	prevManifest Manifest,
	digestBuffer []byte,
) (string, bool, error) {
	if err := ctx.Err(); err != nil {
		return "", false, err
	}
	if prevRoot == nil || prevBackupDir == "" || len(prevManifest.Files) == 0 {
		return "", false, nil
	}
	manifestKey := filepath.ToSlash(filepath.Join("uploads", name))
	expectedDigest, ok := prevManifest.Files[manifestKey]
	if !ok || expectedDigest == "" {
		return "", false, nil
	}
	previous, err := openRegularBackupFile(prevRoot, manifestKey)
	if err != nil {
		return "", false, nil
	}
	defer previous.Close()
	prevInfo, err := previous.Stat()
	if err != nil || !prevInfo.Mode().IsRegular() || prevInfo.Size() != sourceInfo.Size() {
		return "", false, nil
	}

	// Fast path: when the caller supplies a verified/recorded immutable digest
	// matching the prior read-only (0400) backup manifest and the file hasn't
	// been modified since that backup, avoid re-reading gigabytes of unchanged data.
	var sourceDigest string
	if knownDigest != "" && knownDigest == expectedDigest &&
		prevInfo.Mode().Perm() == 0400 &&
		!prevManifest.CreatedAt.IsZero() && !sourceInfo.ModTime().After(prevManifest.CreatedAt) {
		sourceDigest = expectedDigest
	} else {
		sourceDigest, err = hashBackupReaderWithBuffer(ctx, input, digestBuffer)
		if err != nil {
			if ctx.Err() != nil {
				return "", false, ctx.Err()
			}
			return "", false, nil
		}
		if sourceDigest != expectedDigest {
			return sourceDigest, false, nil
		}
		// Only re-hash the prior backup copy if its read-only 0400 permission was altered.
		if prevInfo.Mode().Perm() != 0400 {
			prevDigest, err := hashBackupReaderWithBuffer(ctx, previous, digestBuffer)
			if err != nil {
				if ctx.Err() != nil {
					return "", false, ctx.Err()
				}
				return sourceDigest, false, nil
			}
			if prevDigest != sourceDigest {
				return sourceDigest, false, nil
			}
		}
	}
	if err := os.Link(filepath.Join(prevBackupDir, manifestKey), target); err != nil {
		return sourceDigest, false, nil
	}
	linkedInfo, err := os.Lstat(target)
	if err != nil || !os.SameFile(prevInfo, linkedInfo) {
		_ = os.Remove(target)
		return sourceDigest, false, nil
	}
	return sourceDigest, true, nil
}
