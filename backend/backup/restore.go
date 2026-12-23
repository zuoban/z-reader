package backup

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"z-reader/backend/storage"
)

const restorePrefix = ".zreader-restore-"

var errRestorePlatform = errors.New("safe restore is supported on Linux, macOS and Windows")

type restoreStep string

const (
	restoreRecorded      restoreStep = "recorded"
	restoreCopied        restoreStep = "copied"
	restoreStaged        restoreStep = "staged"
	restoreMainPublished restoreStep = "main-published"
	restoreSessPublished restoreStep = "session-published"
	restoreUploadsMoved  restoreStep = "uploads-moved"
	restoreCommitted     restoreStep = "committed"
	restoreMarkerRemoved restoreStep = "marker-removed"
	restoreStagesRemoved restoreStep = "stages-removed"
)

// Restore verifies a backup, clears its staged sessions, and publishes it to
// empty targets. With the app stopped, rerun with the same source and targets
// after a process interruption to resume an unfinished restore.
func Restore(source string, config RestoreConfig) error {
	return restore(source, config, func(restoreStep) {})
}

func restore(source string, config RestoreConfig, checkpoint func(restoreStep)) error {
	if config.DBPath == "" {
		return fmt.Errorf("database path is required")
	}
	if config.UploadDir == "" {
		return fmt.Errorf("upload directory is required")
	}
	if source == "" {
		return fmt.Errorf("backup source is required")
	}
	if !restorePlatformSupported {
		return errRestorePlatform
	}
	root, err := os.OpenRoot(source)
	if err != nil {
		return err
	}
	defer root.Close()
	source, err = canonicalRestoreSource(root)
	if err != nil {
		return err
	}
	manifest, err := readBackupManifest(root)
	if err != nil {
		return fmt.Errorf("read backup before restore: %w", err)
	}
	buf := make([]byte, hashBufferSize)
	if err := verifyManifest(context.Background(), root, manifest, buf); err != nil {
		return fmt.Errorf("verify backup before restore: %w", err)
	}

	db, err := canonicalRestoreTarget(config.DBPath)
	if err != nil {
		return err
	}
	uploads, err := canonicalRestoreTarget(config.UploadDir)
	if err != nil {
		return err
	}
	for _, target := range []string{db, db + ".sessions"} {
		if withinRestorePath(uploads, target) || withinRestorePath(target, uploads) {
			return fmt.Errorf("restore targets overlap: %s and %s", target, uploads)
		}
	}
	if withinRestorePath(source, db) || withinRestorePath(source, db+".sessions") ||
		withinRestorePath(source, uploads) {
		return fmt.Errorf("restore targets must be outside the backup source")
	}

	dbParent := filepath.Dir(db)
	if err := os.MkdirAll(dbParent, 0700); err != nil {
		return err
	}
	lock, err := lockRestoreDirectory(dbParent)
	if err != nil {
		return fmt.Errorf("lock restore database parent: %w", err)
	}
	defer lock.Close()

	// The manifest's normalized JSON includes every verified digest. Also bind
	// the record to the source location and both destinations.
	identity, err := json.Marshal(struct {
		Source, DB, Uploads string
		Manifest            Manifest
	}{source, db, uploads, manifest})
	if err != nil {
		return err
	}
	txn := restoreTransaction{
		db: db, uploads: uploads, checkpoint: checkpoint,
		pending:     filepath.Join(dbParent, fmt.Sprintf("%s%x", restorePrefix, sha256.Sum256([]byte(filepath.Base(db))))),
		fingerprint: fmt.Sprintf("%x", sha256.Sum256(identity)),
	}
	return txn.run(root, manifest, buf)
}

func canonicalRestoreSource(root *os.Root) (string, error) {
	path, err := resolveRestoreSource(root)
	if err != nil {
		return "", fmt.Errorf("resolve backup source: %w", err)
	}
	opened, err := root.Stat(".")
	if err != nil {
		return "", err
	}
	resolved, err := os.Stat(path)
	if err != nil {
		return "", err
	}
	if !os.SameFile(opened, resolved) {
		return "", fmt.Errorf("backup source changed while resolving %s", root.Name())
	}
	return path, nil
}

// Resolve the target's parent, never the final component: an existing symlink
// at a destination is itself a collision. Parents may not have been created.
func canonicalRestoreTarget(path string) (string, error) {
	path, err := filepath.Abs(path)
	if err != nil {
		return "", err
	}
	base := filepath.Base(path)
	if filepath.Dir(path) == path || strings.HasPrefix(strings.ToLower(base), restorePrefix) {
		return "", fmt.Errorf("invalid restore target: %s", path)
	}
	parent, err := canonicalRestoreParent(filepath.Dir(path))
	if err != nil {
		return "", err
	}
	return filepath.Join(parent, base), nil
}

func canonicalRestoreParent(path string) (string, error) {
	resolved, err := filepath.EvalSymlinks(path)
	if !errors.Is(err, os.ErrNotExist) || filepath.Dir(path) == path {
		return resolved, err
	}
	// Another restore may have created the directory since EvalSymlinks ran.
	// Resolve it again if it exists. A broken link still returns an error.
	if _, statErr := os.Lstat(path); statErr == nil {
		return filepath.EvalSymlinks(path)
	} else if !errors.Is(statErr, os.ErrNotExist) {
		return "", statErr
	}
	parent, err := canonicalRestoreParent(filepath.Dir(path))
	if err != nil {
		return "", err
	}
	return filepath.Join(parent, filepath.Base(path)), nil
}

func withinRestorePath(dir, path string) bool {
	rel, err := filepath.Rel(comparableRestorePath(dir), comparableRestorePath(path))
	return err == nil && filepath.IsLocal(rel)
}

func comparableRestorePath(path string) string {
	if filepath.Separator != '\\' {
		return path
	}
	if rest, ok := strings.CutPrefix(path, `\\?\UNC\`); ok {
		return `\\` + rest
	}
	if rest, ok := strings.CutPrefix(path, `\\?\`); ok && len(rest) >= 2 && rest[1] == ':' {
		return rest
	}
	return path
}

type restoreTransaction struct {
	db, uploads string
	pending     string
	fingerprint string
	dbStage     string
	uploadStage string
	marker      string
	checkpoint  func(restoreStep)
}

func (t *restoreTransaction) setStagePaths(id string) {
	t.dbStage = filepath.Join(filepath.Dir(t.db), restorePrefix+id+"-db")
	t.uploadStage = filepath.Join(filepath.Dir(t.uploads), restorePrefix+id+"-uploads")
	t.marker = restorePrefix + id
}

func (t *restoreTransaction) run(root *os.Root, manifest Manifest, buf []byte) error {
	done := t.pending + ".done"
	completed, err := t.load(done)
	if err != nil {
		return err
	}
	if completed {
		return t.finish(done)
	}
	existing, err := t.load(t.pending)
	if err != nil {
		return err
	}
	if !existing {
		if err := t.begin(); err != nil {
			return err
		}
	}

	ready := filepath.Join(t.dbStage, "ready")
	if _, err := os.Lstat(ready); errors.Is(err, os.ErrNotExist) {
		// Publication cannot have started. Discard any interrupted copy and
		// rebuild it from the verified source before creating the ready entry.
		if err := t.prepare(root, manifest, buf, ready); err != nil {
			return errors.Join(err, t.discard(t.pending))
		}
	} else if err != nil {
		return err
	}

	mainStage := filepath.Join(t.dbStage, "data.db")
	sessStage := mainStage + ".sessions"
	if owned, err := t.ownsUploads(); err != nil {
		return err
	} else if owned {
		// The upload rename was the last publication step. Only proceed to
		// cleanup if both earlier destinations still match their anchors.
		for _, pair := range [][2]string{{mainStage, t.db}, {sessStage, t.db + ".sessions"}} {
			same, err := sameRestoreFile(pair[0], pair[1])
			if err != nil {
				return err
			}
			if !same {
				return fmt.Errorf("published restore target changed: %s", pair[1])
			}
		}
	} else if err := publishRestore(filepath.Join(t.uploadStage, "tree"), t.uploads,
		mainStage, t.db, sessStage, t.db+".sessions", t.checkpoint); err != nil {
		if errors.Is(err, errRestoreRollback) {
			return err // Keep the anchors if any rollback operation failed.
		}
		return errors.Join(err, t.discard(t.pending))
	}

	// Switch to cleanup-only atomically, before removing any ownership evidence.
	if err := renameRestoreNoReplace(t.pending, done); err != nil {
		return fmt.Errorf("commit restore: %w", err)
	}
	t.checkpoint(restoreCommitted)
	return t.finish(done)
}

func (t *restoreTransaction) load(path string) (bool, error) {
	record, err := os.Readlink(path)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("read restore transaction: %w", err)
	}
	id, ok := strings.CutPrefix(record, "v1-"+t.fingerprint+"-")
	decoded, err := hex.DecodeString(id)
	if !ok || err != nil || len(decoded) != 16 || id != strings.ToLower(id) {
		return false, fmt.Errorf("restore transaction does not match the backup source, manifest or targets: %s", path)
	}
	t.setStagePaths(id)
	return true, nil
}

func (t *restoreTransaction) begin() error {
	var randomID [16]byte
	rand.Read(randomID[:])
	id := hex.EncodeToString(randomID[:])
	t.setStagePaths(id)
	for _, path := range []string{t.db, t.db + ".sessions", t.uploads, t.dbStage, t.uploadStage} {
		if err := requireAbsent(path); err != nil {
			return err
		}
	}
	// The symlink encodes a small immutable record. Creation is exclusive and
	// atomic, including the contents, so there is no half-written first record.
	if err := os.Symlink("v1-"+t.fingerprint+"-"+id, t.pending); err != nil {
		return fmt.Errorf("record restore transaction: %w", err)
	}
	t.checkpoint(restoreRecorded)
	return nil
}

func (t *restoreTransaction) prepare(root *os.Root, manifest Manifest, buf []byte, ready string) error {
	for _, path := range []string{t.db, t.db + ".sessions", t.uploads} {
		if err := requireAbsent(path); err != nil {
			return err
		}
	}
	if err := t.removeStages(); err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(t.uploads), 0700); err != nil {
		return err
	}
	for _, dir := range []string{t.dbStage, t.uploadStage, filepath.Join(t.uploadStage, "tree")} {
		if err := os.Mkdir(dir, 0700); err != nil {
			return err
		}
	}
	for name, expected := range manifest.Files {
		var target string
		switch name {
		case "data.db", "data.db.sessions":
			target = filepath.Join(t.dbStage, name)
		default:
			target = filepath.Join(t.uploadStage, "tree", filepath.FromSlash(strings.TrimPrefix(name, "uploads/")))
			if err := os.MkdirAll(filepath.Dir(target), 0700); err != nil {
				return err
			}
		}
		if err := copyVerifiedFile(root, name, target, expected, buf); err != nil {
			return fmt.Errorf("restore %s: %w", name, err)
		}
	}
	sessions, err := storage.OpenSession(filepath.Join(t.dbStage, "data.db.sessions"))
	if err != nil {
		return fmt.Errorf("open restored session database: %w", err)
	}
	if err := errors.Join(sessions.ClearSessions(), sessions.Close()); err != nil {
		return fmt.Errorf("clear restored sessions: %w", err)
	}
	anchor := filepath.Join(t.uploadStage, "anchor")
	if err := writeSyncedFile(anchor, nil, 0600); err != nil {
		return err
	}
	if err := os.Link(anchor, filepath.Join(t.uploadStage, "tree", t.marker)); err != nil {
		return err
	}
	syncDirBestEffort(filepath.Join(t.uploadStage, "tree"))
	t.checkpoint(restoreCopied)
	if err := os.Mkdir(ready, 0700); err != nil {
		return err
	}
	t.checkpoint(restoreStaged)
	return nil
}

func (t *restoreTransaction) ownsUploads() (bool, error) {
	info, err := os.Lstat(t.uploads)
	if errors.Is(err, os.ErrNotExist) || (err == nil && !info.IsDir()) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return sameRestoreFile(filepath.Join(t.uploadStage, "anchor"), filepath.Join(t.uploads, t.marker))
}

func (t *restoreTransaction) finish(done string) error {
	owned, err := t.ownsUploads()
	if err != nil {
		return err
	}
	if owned {
		if err := os.Remove(filepath.Join(t.uploads, t.marker)); err != nil {
			return err
		}
	}
	t.checkpoint(restoreMarkerRemoved)
	return t.discard(done)
}

func (t *restoreTransaction) removeStages() error {
	return errors.Join(os.RemoveAll(t.dbStage), os.RemoveAll(t.uploadStage))
}

func (t *restoreTransaction) discard(record string) error {
	// Remove readiness first, so an interrupted abort cannot resume publication
	// with stages that were only partly removed.
	if err := os.Remove(filepath.Join(t.dbStage, "ready")); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err := t.removeStages(); err != nil {
		return err
	}
	t.checkpoint(restoreStagesRemoved)
	return os.Remove(record)
}

var errRestoreRollback = errors.New("restore rollback failed")

func publishRestore(uploadTempDir, uploadDir, mainTemp, mainPath, sessionTemp, sessionPath string,
	checkpoints ...func(restoreStep)) (err error) {
	checkpoint := func(step restoreStep) {
		for _, notify := range checkpoints {
			notify(step)
		}
	}
	defer func() {
		if err == nil {
			return
		}
		rollback := errors.Join(removeRestoreLink(mainTemp, mainPath), removeRestoreLink(sessionTemp, sessionPath))
		if rollback != nil {
			err = errors.Join(err, fmt.Errorf("%w: %w", errRestoreRollback, rollback))
		}
	}()
	if err := publishRestoreLink(mainTemp, mainPath); err != nil {
		return err
	}
	syncDirBestEffort(filepath.Dir(mainPath))
	checkpoint(restoreMainPublished)
	if err := publishRestoreLink(sessionTemp, sessionPath); err != nil {
		return err
	}
	syncDirBestEffort(filepath.Dir(sessionPath))
	checkpoint(restoreSessPublished)
	if err := renameRestoreNoReplace(uploadTempDir, uploadDir); err != nil {
		return fmt.Errorf("publish restored uploads: %w", err)
	}
	syncDirBestEffort(filepath.Dir(uploadDir))
	checkpoint(restoreUploadsMoved)
	return nil
}

func sameRestoreFile(anchor, path string) (bool, error) {
	left, err := os.Lstat(anchor)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	right, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return left.Mode().IsRegular() && right.Mode().IsRegular() && os.SameFile(left, right), nil
}

func publishRestoreLink(anchor, path string) error {
	err := os.Link(anchor, path)
	if !errors.Is(err, os.ErrExist) {
		return err
	}
	same, checkErr := sameRestoreFile(anchor, path)
	if same {
		return nil
	}
	return errors.Join(err, checkErr)
}

func removeRestoreLink(anchor, path string) error {
	same, err := sameRestoreFile(anchor, path)
	if err != nil || !same {
		return err
	}
	return os.Remove(path)
}
