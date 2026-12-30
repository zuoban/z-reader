package storage

import (
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"go.etcd.io/bbolt"
)

func TestImportDedupRecordIdentityRoundTrip(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "dedup.db")
	db, err := Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}

	verifiedAt := time.Date(2026, 6, 15, 10, 30, 0, 123456789, time.UTC).UnixNano()
	ctime := time.Date(2026, 6, 14, 9, 0, 0, 987654321, time.UTC).UnixNano()
	rec := ImportDedupRecord{
		Format:             "epub",
		Size:               8192,
		ModTimeUnixNano:    time.Date(2026, 6, 14, 8, 0, 0, 0, time.UTC).UnixNano(),
		SourceHash:         "src-hash-strong",
		ContentHash:        "cnt-hash-strong",
		Device:             42,
		Inode:              900123,
		CtimeUnixNano:      ctime,
		IdentityStrong:     true,
		VerifiedAtUnixNano: verifiedAt,
	}
	if err := db.PutImportDedupRecord("/nas/imports/", "sub/book.epub", rec); err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	db, err = Open(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })

	got, err := db.GetImportDedupRecord("/nas/imports", "sub/book.epub")
	if err != nil {
		t.Fatal(err)
	}
	if got == nil || *got != rec {
		t.Fatalf("round-trip record = %+v, want %+v", got, rec)
	}

	mapped, err := db.LookupImportContentHash("epub", "src-hash-strong")
	if err != nil || mapped != "cnt-hash-strong" {
		t.Fatalf("lookup content hash = %q, %v", mapped, err)
	}
}

func TestImportDedupRecordLegacyJSONCompatibility(t *testing.T) {
	db := openTestDB(t)

	legacyJSON := `{"format":"epub","size":4096,"mod_time_unix_nano":1700000000000000000,"source_hash":"legacy-src","content_hash":"legacy-cnt"}`
	if err := db.Update(func(tx *bbolt.Tx) error {
		bucket, err := tx.CreateBucketIfNotExists(ImportDedupBucket)
		if err != nil {
			return err
		}
		return bucket.Put(importDedupPathKey("/imports", "old.epub"), []byte(legacyJSON))
	}); err != nil {
		t.Fatal(err)
	}

	got, err := db.GetImportDedupRecord("/imports", "old.epub")
	if err != nil {
		t.Fatal(err)
	}
	if got == nil {
		t.Fatal("expected legacy record, got nil")
	}
	if got.Format != "epub" || got.Size != 4096 || got.ModTimeUnixNano != 1700000000000000000 ||
		got.SourceHash != "legacy-src" || got.ContentHash != "legacy-cnt" {
		t.Fatalf("legacy core fields mismatch: %+v", got)
	}
	if got.Device != 0 || got.Inode != 0 || got.CtimeUnixNano != 0 ||
		got.IdentityStrong || got.VerifiedAtUnixNano != 0 {
		t.Fatalf("expected zero identity/verification fields for legacy record, got %+v", got)
	}

	// Omitting empty new fields keeps serialized JSON compact for legacy-shape structs.
	encoded, err := json.Marshal(got)
	if err != nil {
		t.Fatal(err)
	}
	for _, omitted := range []string{"device", "inode", "ctime_unix_nano", "identity_strong", "verified_at_unix_nano"} {
		if strings.Contains(string(encoded), omitted) {
			t.Fatalf("expected %q to be omitted when zero, got %s", omitted, encoded)
		}
	}

	// Upgrading the legacy record persists strong identity and verification timestamp.
	upgraded := *got
	upgraded.Device = 7
	upgraded.Inode = 12345
	upgraded.CtimeUnixNano = 1700000010000000000
	upgraded.IdentityStrong = true
	upgraded.VerifiedAtUnixNano = 1700000020000000000
	if err := db.PutImportDedupRecord("/imports", "old.epub", upgraded); err != nil {
		t.Fatal(err)
	}
	gotUpgraded, err := db.GetImportDedupRecord("/imports", "old.epub")
	if err != nil || gotUpgraded == nil || *gotUpgraded != upgraded {
		t.Fatalf("upgraded record = %+v, %v; want %+v", gotUpgraded, err, upgraded)
	}
}
