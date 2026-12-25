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
