package storage

import (
	"encoding/json"
	"path/filepath"

	"go.etcd.io/bbolt"
)

const (
	importDedupKindPath = "p"
	importDedupKindHash = "h"
)

// ImportDedupRecord remembers the last successfully imported or deduplicated
// source file at a specific IMPORT_DIR relative path so restarts avoid
// re-reading, copying, and fsyncing unchanged files.
type ImportDedupRecord struct {
	Format             string `json:"format"`
	Size               int64  `json:"size"`
	ModTimeUnixNano    int64  `json:"mod_time_unix_nano"`
	SourceHash         string `json:"source_hash"`
	ContentHash        string `json:"content_hash"`
	Device             uint64 `json:"device,omitempty"`
	Inode              uint64 `json:"inode,omitempty"`
	CtimeUnixNano      int64  `json:"ctime_unix_nano,omitempty"`
	IdentityStrong     bool   `json:"identity_strong,omitempty"`
	VerifiedAtUnixNano int64  `json:"verified_at_unix_nano,omitempty"`
}

func initImportDedupBucket(tx *bbolt.Tx) error {
	_, err := tx.CreateBucketIfNotExists(ImportDedupBucket)
	return err
}

func importDedupPathKey(importRoot, relPath string) []byte {
	root := filepath.Clean(importRoot)
	rel := filepath.ToSlash(filepath.Clean(relPath))
	key := make([]byte, 0, len(importDedupKindPath)+len(root)+len(rel)+2*len(bookSortSeparator))
	key = append(key, importDedupKindPath...)
	key = append(key, bookSortSeparator...)
	key = append(key, root...)
	key = append(key, bookSortSeparator...)
	return append(key, rel...)
}

func importDedupHashKey(format, sourceHash string) []byte {
	key := make([]byte, 0, len(importDedupKindHash)+len(format)+len(sourceHash)+2*len(bookSortSeparator))
	key = append(key, importDedupKindHash...)
	key = append(key, bookSortSeparator...)
	key = append(key, format...)
	key = append(key, bookSortSeparator...)
	return append(key, sourceHash...)
}

// GetImportDedupRecord returns the persisted import dedup record for the given
// import root and relative path, or (nil, nil) when none exists.
func (db *DB) GetImportDedupRecord(importRoot, relPath string) (*ImportDedupRecord, error) {
	if importRoot == "" || relPath == "" {
		return nil, nil
	}
	var record *ImportDedupRecord
	err := db.View(func(tx *bbolt.Tx) error {
		bucket := tx.Bucket(ImportDedupBucket)
		if bucket == nil {
			return nil
		}
		data := bucket.Get(importDedupPathKey(importRoot, relPath))
		if data == nil {
			return nil
		}
		var value ImportDedupRecord
		if err := json.Unmarshal(data, &value); err != nil {
			return err
		}
		record = &value
		return nil
	})
	return record, err
}

// PutImportDedupRecord persists an import dedup record for (importRoot, relPath).
// When sourceHash differs from contentHash (e.g. normalized nested-root EPUBs),
// it also persists the deterministic format+sourceHash -> contentHash mapping.
func (db *DB) PutImportDedupRecord(importRoot, relPath string, rec ImportDedupRecord) error {
	if importRoot == "" || relPath == "" || rec.Format == "" || rec.SourceHash == "" || rec.ContentHash == "" {
		return nil
	}
	data, err := json.Marshal(rec)
	if err != nil {
		return err
	}
	return db.Update(func(tx *bbolt.Tx) error {
		bucket, err := tx.CreateBucketIfNotExists(ImportDedupBucket)
		if err != nil {
			return err
		}
		if err := bucket.Put(importDedupPathKey(importRoot, relPath), data); err != nil {
			return err
		}
		if rec.SourceHash != rec.ContentHash {
			if err := bucket.Put(importDedupHashKey(rec.Format, rec.SourceHash), []byte(rec.ContentHash)); err != nil {
				return err
			}
		}
		return nil
	})
}

// DeleteImportDedupRecord removes the persisted path record for (importRoot, relPath).
func (db *DB) DeleteImportDedupRecord(importRoot, relPath string) error {
	if importRoot == "" || relPath == "" {
		return nil
	}
	return db.Update(func(tx *bbolt.Tx) error {
		bucket := tx.Bucket(ImportDedupBucket)
		if bucket == nil {
			return nil
		}
		return bucket.Delete(importDedupPathKey(importRoot, relPath))
	})
}

// LookupImportContentHash resolves a persisted sourceHash -> contentHash mapping
// for normalized source archives (such as nested-root EPUBs).
func (db *DB) LookupImportContentHash(format, sourceHash string) (string, error) {
	if format == "" || sourceHash == "" {
		return "", nil
	}
	var contentHash string
	err := db.View(func(tx *bbolt.Tx) error {
		bucket := tx.Bucket(ImportDedupBucket)
		if bucket == nil {
			return nil
		}
		if data := bucket.Get(importDedupHashKey(format, sourceHash)); data != nil {
			contentHash = string(data)
		}
		return nil
	})
	return contentHash, err
}
