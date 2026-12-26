//go:build linux || darwin || windows

package backup

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestReplicateLatest(t *testing.T) {
	db, cfg := newConsistencyFixture(t)
	book := seedBackupBook(t, db, cfg.UploadDir, "sample")
	target := t.TempDir()
	ctx := t.Context()
	publish := func() string {
		t.Helper()
		path, err := ReplicateLatest(ctx, cfg.Dir, target)
		if err != nil {
			t.Fatal(err)
		}
		return path
	}
	if err := os.WriteFile(filepath.Join(target, ".z-reader-replica"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := ReplicateLatest(ctx, t.TempDir(), target); err == nil {
		t.Fatal("accepted empty backup directory")
	}
	source, err := Create(db, cfg)
	if err != nil {
		t.Fatal(err)
	}
	for _, dest := range []string{source, cfg.Dir, filepath.Dir(cfg.Dir), t.TempDir(), filepath.Join(target, "absent")} {
		if _, err := ReplicateLatest(ctx, cfg.Dir, dest); err == nil {
			t.Fatalf("accepted unsafe or unmounted destination %q", dest)
		}
	}
	canceled, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := ReplicateLatest(canceled, cfg.Dir, target); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancellation: %v", err)
	}
	first := publish()
	if publish() != first {
		t.Fatal("replay created a second replica")
	}
	upload := func(dir string) string { return filepath.Join(dir, "uploads", book.Filename) }
	original, err := os.Stat(upload(source))
	if err != nil {
		t.Fatal(err)
	}
	copyInfo, err := os.Stat(upload(first))
	if err != nil || os.SameFile(original, copyInfo) {
		t.Fatalf("replica not independent: %v", err)
	}
	corrupt := func(path string) {
		t.Helper()
		if err := os.Chmod(path, 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte("corrupt"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	corrupt(upload(first))
	if _, err := ReplicateLatest(ctx, cfg.Dir, target); err == nil || Verify(first) == nil {
		t.Fatal("accepted or overwrote damaged replica")
	}
	if _, err := Create(db, cfg); err != nil {
		t.Fatal(err)
	}
	second := publish()
	if err := Verify(second); err != nil {
		t.Fatal(err)
	}
	third, err := Create(db, cfg)
	if err != nil {
		t.Fatal(err)
	}
	corrupt(filepath.Join(third, "data.db"))
	if _, err := ReplicateLatest(ctx, cfg.Dir, target); err == nil || len(listBackupDirsDescending(target)) != 2 {
		t.Fatal("damaged source was published or silently skipped")
	}
}

func TestReplicaConflictsAndUnchangedUploads(t *testing.T) {
	db, cfg := newConsistencyFixture(t)
	book := seedBackupBook(t, db, cfg.UploadDir, "unchanged")
	target := t.TempDir()
	if _, _, err := LatestSnapshot(""); err == nil {
		t.Fatal("accepted empty source")
	}
	for _, source := range []string{"", filepath.Join(target, "absent")} {
		if _, err := ReplicateLatest(t.Context(), source, target); err == nil {
			t.Fatalf("accepted source %q", source)
		}
	}
	if err := os.WriteFile(filepath.Join(target, ".z-reader-replica"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	source, err := Create(db, cfg)
	if err != nil {
		t.Fatal(err)
	}
	dest := filepath.Join(target, filepath.Base(source))
	if err := os.WriteFile(dest, []byte("occupied"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, directory := range []bool{false, true} {
		if directory {
			if err := os.Mkdir(dest, 0700); err != nil {
				t.Fatal(err)
			}
		}
		if _, err := ReplicateLatest(t.Context(), cfg.Dir, target); err == nil {
			t.Fatal("overwrote existing destination")
		}
		if err := os.Remove(dest); err != nil {
			t.Fatal(err)
		}
	}
	first, err := ReplicateLatest(t.Context(), cfg.Dir, target)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := Create(db, cfg); err != nil {
		t.Fatal(err)
	}
	second, err := ReplicateLatest(t.Context(), cfg.Dir, target)
	if err != nil {
		t.Fatal(err)
	}
	upload := func(dir string) os.FileInfo {
		t.Helper()
		info, err := os.Stat(filepath.Join(dir, "uploads", book.Filename))
		if err != nil {
			t.Fatal(err)
		}
		return info
	}
	if first == second || !os.SameFile(upload(first), upload(second)) {
		t.Fatal("expected unchanged upload to be linked across replicas")
	}
}
