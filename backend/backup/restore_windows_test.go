package backup

import (
	"errors"
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/windows"
)

func TestWindowsRestoreRenameNoReplace(t *testing.T) {
	root := t.TempDir()
	staged := filepath.Join(root, "staged")
	target := filepath.Join(root, "uploads")
	for _, dir := range []string{staged, target} {
		if err := os.Mkdir(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(staged, "book.epub"), []byte("book"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := renameRestoreNoReplace(staged, target); err == nil {
		t.Fatal("rename replaced an existing empty directory")
	}
	assertBackupFile(t, staged, "book.epub", "book")
	if err := os.Remove(target); err != nil {
		t.Fatal(err)
	}
	if err := renameRestoreNoReplace(staged, target); err != nil {
		t.Fatal(err)
	}
	assertBackupFile(t, target, "book.epub", "book")
}

func TestWindowsRestoreLockReleasedOnClose(t *testing.T) {
	dir := t.TempDir()
	lock, err := lockRestoreDirectory(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if lock != nil {
			lock.Close()
		}
	}()
	contender, err := os.OpenFile(filepath.Join(dir, restoreLockName), os.O_RDWR, 0600)
	if err != nil {
		t.Fatal(err)
	}
	defer contender.Close()
	var offset windows.Overlapped
	flags := uint32(windows.LOCKFILE_EXCLUSIVE_LOCK | windows.LOCKFILE_FAIL_IMMEDIATELY)
	err = windows.LockFileEx(windows.Handle(contender.Fd()), flags, 0, 1, 0, &offset)
	if !errors.Is(err, windows.ERROR_LOCK_VIOLATION) {
		t.Fatalf("second lock while held = %v, want lock violation", err)
	}
	err = lock.Close()
	lock = nil
	if err != nil {
		t.Fatal(err)
	}
	if err := windows.LockFileEx(windows.Handle(contender.Fd()), flags, 0, 1, 0, &offset); err != nil {
		t.Fatalf("second lock after close: %v", err)
	}
}
