//go:build linux || darwin

package backup

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"z-reader/backend/models"
	"z-reader/backend/storage"
)

const restoreTestSession = "isolated-restore-test-session"

func retryRestoreFixture(t *testing.T) (string, RestoreConfig) {
	t.Helper()
	db, backupCfg := newConsistencyFixture(t)
	seedBackupBook(t, db, backupCfg.UploadDir, "book")
	if err := db.SaveSession(&models.Session{
		Token: restoreTestSession, ExpiresAt: time.Now().Add(time.Hour),
	}); err != nil {
		t.Fatal(err)
	}
	source, err := Create(db, backupCfg)
	if err != nil {
		t.Fatal(err)
	}
	dbRoot := t.TempDir()
	uploadRoot := t.TempDir()
	if mount := os.Getenv("Z_READER_TEST_RESTORE_UPLOAD_MOUNT"); mount != "" {
		uploadRoot, err = os.MkdirTemp(mount, "zreader-restore-test-")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			if err := os.RemoveAll(uploadRoot); err != nil {
				t.Error(err)
			}
		})
		dbDevice := restoreFileInfo(t, dbRoot).Sys().(*syscall.Stat_t).Dev
		uploadDevice := restoreFileInfo(t, uploadRoot).Sys().(*syscall.Stat_t).Dev
		if dbDevice == uploadDevice {
			t.Fatal("requested mount must be on a different device from the database fixture")
		}
	}
	return source, RestoreConfig{
		DBPath:    filepath.Join(dbRoot, "db-parent", "data.db"),
		UploadDir: filepath.Join(uploadRoot, "upload-parent", "uploads"),
	}
}

// The subprocess is killed inside the publication operation, bypassing all
// defers. The parent invokes the public API again with the same arguments.
func TestRestoreInterruptedChild(t *testing.T) {
	step := restoreStep(os.Getenv("Z_READER_TEST_RESTORE_STEP"))
	if step == "" {
		return
	}
	config := RestoreConfig{
		DBPath:    os.Getenv("Z_READER_TEST_RESTORE_DB"),
		UploadDir: os.Getenv("Z_READER_TEST_RESTORE_UPLOADS"),
	}
	if err := restore(os.Getenv("Z_READER_TEST_RESTORE_SOURCE"), config, func(at restoreStep) {
		if at == step {
			if err := syscall.Kill(os.Getpid(), syscall.SIGKILL); err != nil {
				t.Fatal(err)
			}
			// Self-signalling may return before the kernel delivers the signal.
			time.Sleep(20 * time.Second)
			t.Fatal("survived SIGKILL")
		}
	}); err != nil {
		t.Fatal(err)
	}
	t.Fatalf("restore returned without reaching %q", step)
}

func interruptRestore(t *testing.T, source string, config RestoreConfig, step restoreStep) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestRestoreInterruptedChild$")
	cmd.Env = append(os.Environ(),
		"Z_READER_TEST_RESTORE_STEP="+string(step),
		"Z_READER_TEST_RESTORE_SOURCE="+source,
		"Z_READER_TEST_RESTORE_DB="+config.DBPath,
		"Z_READER_TEST_RESTORE_UPLOADS="+config.UploadDir,
	)
	out, err := cmd.CombinedOutput()
	var exit *exec.ExitError
	if ctx.Err() != nil || !errors.As(err, &exit) ||
		exit.Sys().(syscall.WaitStatus).Signal() != syscall.SIGKILL {
		t.Fatalf("restore subprocess at %q = %v, output %s", step, err, out)
	}
}

func TestRestoreSourceWithSymlinkAndDotDot(t *testing.T) {
	for _, spelling := range []string{"absolute", "relative"} {
		t.Run(spelling, func(t *testing.T) {
			source, config := retryRestoreFixture(t)
			decoyDB, decoyConfig := newConsistencyFixture(t)
			seedBackupBook(t, decoyDB, decoyConfig.UploadDir, "decoy")
			decoy, err := Create(decoyDB, decoyConfig)
			if err != nil {
				t.Fatal(err)
			}

			parent := t.TempDir()
			actual := filepath.Join(parent, "actual", "backup")
			child := filepath.Join(parent, "actual", "child")
			if err := os.MkdirAll(child, 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.Rename(source, actual); err != nil {
				t.Fatal(err)
			}
			if err := os.Rename(decoy, filepath.Join(parent, "backup")); err != nil {
				t.Fatal(err)
			}
			alias := filepath.Join(parent, "link")
			if err := os.Symlink(filepath.Join("actual", "child"), alias); err != nil {
				t.Fatal(err)
			}
			if spelling == "relative" {
				t.Chdir(parent)
				alias = "link"
			}
			input := alias + "/../backup"
			if err := Verify(input); err != nil {
				t.Fatal(err)
			}
			if err := Verify(filepath.Clean(input)); err != nil {
				t.Fatalf("decoy backup must also verify: %v", err)
			}

			interruptRestore(t, input, config, restoreMainPublished)
			if err := Restore(actual, config); err != nil {
				t.Fatalf("retry through canonical source: %v", err)
			}
			assertRestoreResult(t, config)
			assertNoRestoreState(t, config)
		})
	}
}

func TestRestoreRetryAfterProcessInterruption(t *testing.T) {
	for _, tc := range []struct {
		step      restoreStep
		published int
	}{
		{restoreRecorded, 0},
		{restoreCopied, 0},
		{restoreStaged, 0},
		{restoreMainPublished, 1},
		{restoreSessPublished, 2},
		{restoreUploadsMoved, 3},
		{restoreCommitted, 3},
		{restoreMarkerRemoved, 3},
		{restoreStagesRemoved, 3},
	} {
		t.Run(string(tc.step), func(t *testing.T) {
			source, config := retryRestoreFixture(t)
			interruptRestore(t, source, config, tc.step)
			targets := []string{config.DBPath, config.DBPath + ".sessions", config.UploadDir}
			var published []fs.FileInfo
			for i, path := range targets {
				if i >= tc.published {
					assertRestoreAbsent(t, path)
				} else {
					published = append(published, restoreFileInfo(t, path))
				}
			}

			if err := Restore(source, config); err != nil {
				t.Fatal(err)
			}
			for i, info := range published {
				if !os.SameFile(info, restoreFileInfo(t, targets[i])) {
					t.Errorf("retry replaced %s", targets[i])
				}
			}
			assertRestoreResult(t, config)
			assertNoRestoreState(t, config)
			if err := Restore(source, config); err == nil || !strings.Contains(err.Error(), "already exists") {
				t.Fatalf("restore after cleanup = %v, want existing target error", err)
			}
		})
	}
}

func TestRestoreRetryRefusesChangedSourceAndTargets(t *testing.T) {
	source, config := retryRestoreFixture(t)
	interruptRestore(t, source, config, restoreMainPublished)
	original := restoreFileInfo(t, config.DBPath)
	otherSource, _ := retryRestoreFixture(t)
	for _, input := range []struct {
		source string
		config RestoreConfig
	}{
		{otherSource, config},
		{source, RestoreConfig{DBPath: config.DBPath, UploadDir: config.UploadDir + "-other"}},
	} {
		if err := Restore(input.source, input.config); err == nil || !strings.Contains(err.Error(), "does not match") {
			t.Fatalf("mismatched transaction restore = %v", err)
		}
	}
	if err := os.Rename(source, otherSource+"-moved"); err != nil {
		t.Fatal(err)
	}
	if err := Restore(otherSource+"-moved", config); err == nil || !strings.Contains(err.Error(), "does not match") {
		t.Fatalf("identical backup at another source = %v", err)
	}
	if err := os.Rename(otherSource+"-moved", source); err != nil {
		t.Fatal(err)
	}
	book := filepath.Join(source, "uploads", "book.pdf")
	if err := os.Chmod(book, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(book, []byte("modified"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := Restore(source, config); err == nil || !strings.Contains(err.Error(), "verify backup before restore") {
		t.Fatalf("tampered backup restore = %v", err)
	}
	assertRestoreAbsent(t, config.DBPath+".sessions")
	assertRestoreAbsent(t, config.UploadDir)
	if !os.SameFile(original, restoreFileInfo(t, config.DBPath)) {
		t.Fatal("failed retries changed the already published database")
	}
	if err := os.WriteFile(book, []byte("book.pdf"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := Restore(source, config); err != nil {
		t.Fatal(err)
	}
	assertRestoreResult(t, config)
	assertNoRestoreState(t, config)
}

func TestRestoreRetryDoesNotAdoptForeignDatabaseWithIdenticalBytes(t *testing.T) {
	source, config := retryRestoreFixture(t)
	interruptRestore(t, source, config, restoreMainPublished)
	content, err := os.ReadFile(config.DBPath)
	if err != nil {
		t.Fatal(err)
	}
	foreign := config.DBPath + ".foreign"
	if err := os.WriteFile(foreign, content, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(foreign, config.DBPath); err != nil {
		t.Fatal(err)
	}
	original := restoreFileInfo(t, config.DBPath)
	if err := Restore(source, config); !errors.Is(err, os.ErrExist) {
		t.Fatalf("restore with foreign database = %v", err)
	}
	if !os.SameFile(original, restoreFileInfo(t, config.DBPath)) {
		t.Fatal("foreign database was changed")
	}
	assertBackupFile(t, filepath.Dir(config.DBPath), filepath.Base(config.DBPath), string(content))
	assertRestoreAbsent(t, config.DBPath+".sessions")
	assertRestoreAbsent(t, config.UploadDir)
	assertNoRestoreState(t, config)
}

func TestRestoreRetryDoesNotAdoptForeignUploadsWithCopiedMarker(t *testing.T) {
	source, config := retryRestoreFixture(t)
	interruptRestore(t, source, config, restoreUploadsMoved)
	moved := config.UploadDir + "-moved"
	if err := os.Rename(config.UploadDir, moved); err != nil {
		t.Fatal(err)
	}
	if err := os.CopyFS(config.UploadDir, os.DirFS(moved)); err != nil {
		t.Fatal(err)
	}
	original := restoreFileInfo(t, config.UploadDir)
	markers, err := filepath.Glob(filepath.Join(config.UploadDir, restorePrefix+"*"))
	if err != nil || len(markers) != 1 {
		t.Fatalf("test fixture markers = %v, %v", markers, err)
	}
	marker := restoreFileInfo(t, markers[0])

	if err := Restore(source, config); err == nil {
		t.Fatal("restore adopted uploads with an unrelated marker inode")
	}
	if !os.SameFile(original, restoreFileInfo(t, config.UploadDir)) ||
		!os.SameFile(marker, restoreFileInfo(t, markers[0])) {
		t.Fatal("foreign upload directory or marker was changed")
	}
	assertBackupFile(t, config.UploadDir, "book.pdf", "book.pdf")
	assertRestoreAbsent(t, config.DBPath)
	assertRestoreAbsent(t, config.DBPath+".sessions")
}

func TestRestoreCollisionDuringPublicationRollsBackOwnedLinks(t *testing.T) {
	for _, collision := range []string{"sessions", "uploads"} {
		t.Run(collision, func(t *testing.T) {
			source, config := retryRestoreFixture(t)
			var path string
			var original fs.FileInfo
			err := restore(source, config, func(step restoreStep) {
				if collision == "sessions" && step == restoreMainPublished {
					path = config.DBPath + ".sessions"
					if err := os.WriteFile(path, []byte("foreign"), 0600); err != nil {
						t.Fatal(err)
					}
				} else if collision == "uploads" && step == restoreSessPublished {
					path = config.UploadDir
					if err := os.Mkdir(path, 0700); err != nil {
						t.Fatal(err)
					}
				} else {
					return
				}
				original = restoreFileInfo(t, path)
			})
			if !errors.Is(err, os.ErrExist) {
				t.Fatalf("restore with competing %s = %v", collision, err)
			}
			if !os.SameFile(original, restoreFileInfo(t, path)) {
				t.Fatal("competing destination was replaced")
			}
			assertRestoreAbsent(t, config.DBPath)
			if collision == "sessions" {
				assertRestoreAbsent(t, config.UploadDir)
				assertBackupFile(t, filepath.Dir(path), filepath.Base(path), "foreign")
			} else {
				assertRestoreAbsent(t, config.DBPath+".sessions")
				entries, err := os.ReadDir(path)
				if err != nil || len(entries) != 0 {
					t.Fatalf("competing uploads = %v, %v", entries, err)
				}
			}
			assertNoRestoreState(t, config)
		})
	}
}

func TestRestoreConcurrentDifferentDatabasesSharingUploads(t *testing.T) {
	source, first := retryRestoreFixture(t)
	second := RestoreConfig{DBPath: filepath.Join(t.TempDir(), "data.db"), UploadDir: first.UploadDir}
	type result struct {
		config RestoreConfig
		err    error
	}
	staged, release := make(chan struct{}, 2), make(chan struct{})
	results := make(chan result, 2)
	for _, cfg := range []RestoreConfig{first, second} {
		go func() {
			err := restore(source, cfg, func(step restoreStep) {
				if step == restoreSessPublished {
					staged <- struct{}{}
					<-release
				}
			})
			results <- result{cfg, err}
		}()
	}
	for range 2 {
		select {
		case <-staged:
		case early := <-results:
			close(release)
			t.Fatalf("restore ended before concurrent upload publication: %v", early.err)
		case <-time.After(10 * time.Second):
			close(release)
			t.Fatal("restores did not both reach upload publication")
		}
	}
	close(release)
	// Both calls must finish before inspecting the shared upload parent.
	completed := []result{<-results, <-results}
	finished := 0
	for _, res := range completed {
		if res.err == nil {
			finished++
			assertRestoreResult(t, res.config)
		} else {
			if !errors.Is(res.err, os.ErrExist) {
				t.Errorf("competing restore = %v", res.err)
			}
			assertRestoreAbsent(t, res.config.DBPath)
			assertRestoreAbsent(t, res.config.DBPath+".sessions")
		}
		assertNoRestoreState(t, res.config)
	}
	if finished != 1 {
		t.Fatalf("successful restores = %d, want 1", finished)
	}
}

func TestRestoreRetryRebuildsAfterSourceChangesDuringStaging(t *testing.T) {
	source, config := retryRestoreFixture(t)
	book := filepath.Join(source, "uploads", "book.pdf")
	if err := os.Chmod(book, 0600); err != nil {
		t.Fatal(err)
	}
	err := restore(source, config, func(step restoreStep) {
		if step == restoreRecorded {
			if err := os.WriteFile(book, []byte("changed after verification"), 0600); err != nil {
				t.Fatal(err)
			}
		}
	})
	if err == nil || !strings.Contains(err.Error(), "checksum changed during restore") {
		t.Fatalf("restore with changed source during staging = %v", err)
	}
	assertRestoreAbsent(t, config.DBPath)
	assertRestoreAbsent(t, config.DBPath+".sessions")
	assertRestoreAbsent(t, config.UploadDir)
	assertNoRestoreState(t, config)

	if err := os.WriteFile(book, []byte("book.pdf"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := Restore(source, config); err != nil {
		t.Fatal(err)
	}
	assertRestoreResult(t, config)
	assertNoRestoreState(t, config)
}

func TestRestoreRetryAfterStagingCollision(t *testing.T) {
	for _, tc := range []struct {
		name       string
		checkpoint restoreStep
	}{
		{"destination appeared before staging", restoreRecorded},
		{"readiness entry appeared before publication", restoreCopied},
	} {
		t.Run(tc.name, func(t *testing.T) {
			source, config := retryRestoreFixture(t)
			err := restore(source, config, func(step restoreStep) {
				if step != tc.checkpoint {
					return
				}
				path := config.DBPath
				if step == restoreCopied {
					stage := findRestoreEntry(t, filepath.Dir(config.DBPath), restorePrefix+"*-db")
					path = filepath.Join(stage, "ready")
				}
				if err := os.WriteFile(path, []byte("collision"), 0600); err != nil {
					t.Fatal(err)
				}
			})
			if tc.checkpoint == restoreRecorded {
				if err == nil || !strings.Contains(err.Error(), "restore target already exists") {
					t.Fatalf("restore with destination collision = %v", err)
				}
				assertBackupFile(t, filepath.Dir(config.DBPath), filepath.Base(config.DBPath), "collision")
				if err := os.Remove(config.DBPath); err != nil {
					t.Fatal(err)
				}
			} else if !errors.Is(err, fs.ErrExist) {
				t.Fatalf("restore with readiness collision = %v", err)
			}
			assertRestoreAbsent(t, config.DBPath)
			assertRestoreAbsent(t, config.DBPath+".sessions")
			assertRestoreAbsent(t, config.UploadDir)
			assertNoRestoreState(t, config)

			if err := Restore(source, config); err != nil {
				t.Fatal(err)
			}
			assertRestoreResult(t, config)
			assertNoRestoreState(t, config)
		})
	}
}

func TestRestoreRetryAfterCommitOrCleanupFailure(t *testing.T) {
	for _, tc := range []struct {
		name       string
		checkpoint restoreStep
		want       error
	}{
		{"commit record already exists", restoreUploadsMoved, fs.ErrExist},
		{"ready directory is not empty during cleanup", restoreCommitted, syscall.ENOTEMPTY},
	} {
		t.Run(tc.name, func(t *testing.T) {
			source, config := retryRestoreFixture(t)
			parent := filepath.Dir(config.DBPath)
			var obstruction string
			err := restore(source, config, func(step restoreStep) {
				switch step {
				case restoreRecorded:
					if tc.checkpoint == restoreUploadsMoved {
						obstruction = findRestoreEntry(t, parent, restorePrefix+"*") + ".done"
					}
				case tc.checkpoint:
					if tc.checkpoint == restoreCommitted {
						stage := findRestoreEntry(t, parent, restorePrefix+"*-db")
						obstruction = filepath.Join(stage, "ready", "obstruction")
					}
					if err := os.WriteFile(obstruction, []byte("obstruction"), 0600); err != nil {
						t.Fatal(err)
					}
				}
			})
			if !errors.Is(err, tc.want) {
				t.Fatalf("restore with obstruction = %v, want %v", err, tc.want)
			}
			targets := []string{config.DBPath, config.DBPath + ".sessions", config.UploadDir}
			var published []fs.FileInfo
			for _, path := range targets {
				published = append(published, restoreFileInfo(t, path))
			}
			if tc.checkpoint == restoreUploadsMoved {
				if err := Restore(source, config); err == nil || !strings.Contains(err.Error(), "read restore transaction") {
					t.Fatalf("retry with unreadable commit record = %v", err)
				}
				assertBackupFile(t, parent, filepath.Base(obstruction), "obstruction")
			}
			if err := os.Remove(obstruction); err != nil {
				t.Fatal(err)
			}
			if err := Restore(source, config); err != nil {
				t.Fatal(err)
			}
			for i, path := range targets {
				if !os.SameFile(published[i], restoreFileInfo(t, path)) {
					t.Errorf("retry replaced %s", path)
				}
			}
			assertRestoreResult(t, config)
			assertNoRestoreState(t, config)
		})
	}
}

func TestRestoreRetryRefusesChangedDatabaseAfterUploadPublication(t *testing.T) {
	source, config := retryRestoreFixture(t)
	interruptRestore(t, source, config, restoreUploadsMoved)
	original := restoreFileInfo(t, config.DBPath)
	uploads := restoreFileInfo(t, config.UploadDir)
	moved := config.DBPath + ".moved"
	if err := os.Rename(config.DBPath, moved); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(config.DBPath, []byte("foreign"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := Restore(source, config); err == nil || !strings.Contains(err.Error(), "published restore target changed") {
		t.Fatalf("retry after database replacement = %v", err)
	}
	assertBackupFile(t, filepath.Dir(config.DBPath), filepath.Base(config.DBPath), "foreign")
	if !os.SameFile(uploads, restoreFileInfo(t, config.UploadDir)) {
		t.Fatal("failed retry replaced the published uploads")
	}

	if err := os.Rename(moved, config.DBPath); err != nil {
		t.Fatal(err)
	}
	if err := Restore(source, config); err != nil {
		t.Fatal(err)
	}
	if !os.SameFile(original, restoreFileInfo(t, config.DBPath)) {
		t.Fatal("retry replaced the published database")
	}
	assertRestoreResult(t, config)
	assertNoRestoreState(t, config)
}

func TestRestoreRetryRejectsUnreadablePendingRecord(t *testing.T) {
	source, config := retryRestoreFixture(t)
	interruptRestore(t, source, config, restoreRecorded)
	parent := filepath.Dir(config.DBPath)
	record := findRestoreEntry(t, parent, restorePrefix+"*")
	saved := filepath.Join(parent, "saved-record")
	if err := os.Rename(record, saved); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(record, []byte("foreign record"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := Restore(source, config); err == nil || !strings.Contains(err.Error(), "read restore transaction") {
		t.Fatalf("retry with unreadable pending record = %v", err)
	}
	assertBackupFile(t, parent, filepath.Base(record), "foreign record")
	assertRestoreAbsent(t, config.DBPath)
	assertRestoreAbsent(t, config.DBPath+".sessions")
	assertRestoreAbsent(t, config.UploadDir)

	if err := os.Rename(saved, record); err != nil {
		t.Fatal(err)
	}
	if err := Restore(source, config); err != nil {
		t.Fatal(err)
	}
	assertRestoreResult(t, config)
	assertNoRestoreState(t, config)
}

func TestRestoreRejectsUnsafeTargetsBeforeCreatingState(t *testing.T) {
	source, config := retryRestoreFixture(t)
	root := t.TempDir()
	alias := filepath.Join(root, "source-alias")
	broken := filepath.Join(root, "broken")
	if err := os.Symlink(source, alias); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(root, "missing"), broken); err != nil {
		t.Fatal(err)
	}

	for _, tc := range []struct {
		name, db, uploads, want string
	}{
		{"reserved database", filepath.Join(root, restorePrefix+"db"), config.UploadDir, "invalid restore target"},
		{"reserved uploads", config.DBPath, filepath.Join(root, restorePrefix+"uploads"), "invalid restore target"},
		{"dangling parent", config.DBPath, filepath.Join(broken, "uploads"), ""},
		{"overlap with sessions", config.DBPath, config.DBPath + ".sessions", "restore targets overlap"},
		{"source alias", config.DBPath, filepath.Join(alias, "new-uploads"), "outside the backup source"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			err := Restore(source, RestoreConfig{DBPath: tc.db, UploadDir: tc.uploads})
			if tc.want == "" {
				if !errors.Is(err, fs.ErrNotExist) {
					t.Fatalf("restore with dangling parent = %v, want missing path error", err)
				}
			} else if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("restore with unsafe target = %v, want %q", err, tc.want)
			}
			assertRestoreAbsent(t, filepath.Dir(config.DBPath))
			assertRestoreAbsent(t, filepath.Dir(config.UploadDir))
			assertRestoreAbsent(t, filepath.Join(source, "new-uploads"))
			assertRestoreAbsent(t, filepath.Join(root, "missing"))
		})
	}
}

func findRestoreEntry(t *testing.T, parent, pattern string) string {
	t.Helper()
	entries, err := filepath.Glob(filepath.Join(parent, pattern))
	if err != nil || len(entries) != 1 {
		t.Fatalf("restore entries matching %q in %s = %v, error %v", pattern, parent, entries, err)
	}
	return entries[0]
}

func restoreFileInfo(t *testing.T, path string) fs.FileInfo {
	t.Helper()
	info, err := os.Lstat(path)
	if err != nil {
		t.Fatal(err)
	}
	return info
}

func assertRestoreAbsent(t *testing.T, path string) {
	t.Helper()
	if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected %s to be absent, got %v", path, err)
	}
}

func assertRestoreResult(t *testing.T, config RestoreConfig) {
	t.Helper()
	assertBackupFile(t, config.UploadDir, "book.pdf", "book.pdf")
	assertBackupFile(t, config.UploadDir, "book.jpg", "book.jpg")
	assertBackupFile(t, config.UploadDir, "book.thumb.jpg", "book.thumb.jpg")
	db, err := storage.Open(config.DBPath)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if books, err := db.ListBooksPaginated(storage.PersonalLibrary, 0, 0); err != nil || len(books) != 1 || books[0].ID != "book" {
		t.Fatalf("restored books = %v, error %v", books, err)
	}
	if session, err := db.GetSession(restoreTestSession); err != nil || session != nil {
		t.Fatalf("restored session present = %t, error %v", session != nil, err)
	}
}

func assertNoRestoreState(t *testing.T, config RestoreConfig) {
	t.Helper()
	for _, dir := range []string{filepath.Dir(config.DBPath), filepath.Dir(config.UploadDir), config.UploadDir} {
		entries, err := filepath.Glob(filepath.Join(dir, restorePrefix+"*"))
		if err != nil || len(entries) != 0 {
			t.Fatalf("restore entries in %s = %v, error %v", dir, entries, err)
		}
	}
}
