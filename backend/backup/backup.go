package backup

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"z-reader/backend/storage"
)

const (
	manifestName   = "manifest.json"
	hashBufferSize = 64 * 1024
)

type Config struct {
	Dir           string
	UploadDir     string
	RetentionDays int
}

// RestoreConfig identifies a new, empty application data location to restore
// into. Restore refuses to overwrite existing files so an operator cannot
// accidentally replace a running library.
type RestoreConfig struct {
	DBPath    string
	UploadDir string
}

type Manifest struct {
	CreatedAt time.Time         `json:"created_at"`
	Files     map[string]string `json:"files"`
}

// Create writes an online database snapshot and a copy of uploaded files into
// an atomically-published backup directory, then verifies its checksums.
// Unchanged uploads that already exist in the latest backup are hard-linked
// from that backup to save disk space while keeping live uploads isolated.
// If retention cleanup fails, Create returns the published path and the error.
func Create(db *storage.DB, config Config) (string, error) {
	return CreateContext(context.Background(), db, config)
}

// CreateContext creates and verifies a backup like Create, aborting early and
// cleaning up any staged temporary directory if ctx is canceled.
func CreateContext(ctx context.Context, db *storage.DB, config Config) (string, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return "", err
	}
	prevDir, prevManifest, _ := latestManifest(config.Dir)
	verifiedDigests := make(map[string]string)
	return createWithVerifiedDigests(ctx, db, config, nil, verifiedDigests, func(ctx context.Context, snapshot, source, destination string) error {
		return copySnapshotUploadsWithDedup(ctx, snapshot, source, destination, prevDir, prevManifest, verifiedDigests)
	})
}

// LatestVerifiedTimeContext returns the creation timestamp of the newest
// valid published backup in dir, stopping early if ctx is canceled.
// To avoid multi-gigabyte startup I/O storms on large libraries, it verifies
// manifest integrity, both bbolt snapshots (including SHA-256), and upload
// presence without re-hashing every immutable upload file; full byte-level
// verification remains in VerifyContext.
func LatestVerifiedTimeContext(ctx context.Context, dir string) (time.Time, bool) {
	if dir == "" || ctx.Err() != nil {
		return time.Time{}, false
	}
	candidates := listBackupDirsDescending(dir)
	for _, candidate := range candidates {
		if ctx.Err() != nil {
			return time.Time{}, false
		}
		manifest, ok := readManifest(candidate)
		if !ok || manifest.CreatedAt.IsZero() {
			continue
		}
		if err := verifyPublishedBackupFast(ctx, candidate, manifest); err != nil {
			continue
		}
		return manifest.CreatedAt, true
	}
	return time.Time{}, false
}

func verifyPublishedBackupFast(ctx context.Context, path string, manifest Manifest) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	root, err := os.OpenRoot(path)
	if err != nil {
		return err
	}
	defer root.Close()
	buf := make([]byte, hashBufferSize)
	for relativePath, expected := range manifest.Files {
		if err := ctx.Err(); err != nil {
			return err
		}
		if !validManifestFile(relativePath) {
			return fmt.Errorf("unsafe manifest path %q", relativePath)
		}
		file, err := openRegularBackupFile(root, relativePath)
		if err != nil {
			return err
		}
		if relativePath == "data.db" || relativePath == "data.db.sessions" {
			actual, hashErr := hashBackupReaderWithBuffer(ctx, file, buf)
			file.Close()
			if hashErr != nil {
				return hashErr
			}
			if actual != expected {
				return fmt.Errorf("checksum mismatch for %s", relativePath)
			}
			continue
		}
		file.Close()
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	uploads, err := root.Lstat("uploads")
	if err != nil || !uploads.IsDir() {
		return fmt.Errorf("invalid snapshot uploads directory")
	}
	if err := visitSnapshotUploads(root, "data.db", func(name string) error {
		relativePath := filepath.ToSlash(filepath.Join("uploads", name))
		if _, ok := manifest.Files[relativePath]; !ok {
			return fmt.Errorf("%s is missing from the manifest", relativePath)
		}
		return nil
	}); err != nil {
		return err
	}
	sessions, err := openSnapshot(root, "data.db.sessions")
	if err != nil {
		return err
	}
	return sessions.Close()
}

func listBackupDirsDescending(dir string) []string {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil
	}
	var names []string
	for _, entry := range entries {
		if entry.IsDir() && strings.HasPrefix(entry.Name(), "backup-") {
			names = append(names, entry.Name())
		}
	}
	slices.Sort(names)
	slices.Reverse(names)
	paths := make([]string, 0, len(names))
	for _, name := range names {
		paths = append(paths, filepath.Join(dir, name))
	}
	return paths
}

func readManifest(dir string) (Manifest, bool) {
	root, err := os.OpenRoot(dir)
	if err != nil {
		return Manifest{}, false
	}
	defer root.Close()
	manifest, err := readBackupManifest(root)
	return manifest, err == nil
}

func latestManifest(dir string) (string, Manifest, bool) {
	if dir == "" {
		return "", Manifest{}, false
	}
	for _, candidate := range listBackupDirsDescending(dir) {
		if manifest, ok := readManifest(candidate); ok {
			return candidate, manifest, true
		}
	}
	return "", Manifest{}, false
}

func create(db *storage.DB, config Config, copyUploads func(snapshot, source, destination string) error) (string, error) {
	return createWithDigests(context.Background(), db, config, nil, func(_ context.Context, snapshot, source, destination string) error {
		return copyUploads(snapshot, source, destination)
	})
}

func createWithDigests(
	ctx context.Context,
	db *storage.DB,
	config Config,
	precomputedDigests map[string]string,
	copyUploads func(ctx context.Context, snapshot, source, destination string) error,
) (string, error) {
	return createWithVerifiedDigests(ctx, db, config, precomputedDigests, nil, copyUploads)
}

func createWithVerifiedDigests(
	ctx context.Context,
	db *storage.DB,
	config Config,
	precomputedDigests map[string]string,
	verifiedDigests map[string]string,
	copyUploads func(ctx context.Context, snapshot, source, destination string) error,
) (string, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if config.Dir == "" {
		return "", fmt.Errorf("backup directory is required")
	}
	if config.UploadDir == "" {
		return "", fmt.Errorf("upload directory is required")
	}
	if err := os.MkdirAll(config.Dir, 0700); err != nil {
		return "", err
	}

	createdAt := time.Now().UTC()
	name := "backup-" + createdAt.Format("20060102T150405.000000000Z")
	temporaryDir, err := os.MkdirTemp(config.Dir, "."+name+"-")
	if err != nil {
		return "", err
	}
	defer os.RemoveAll(temporaryDir)

	snapshot := filepath.Join(temporaryDir, "data.db")
	if err := db.WithUploadFilesRetained(func() error {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := db.BackupToContext(ctx, snapshot); err != nil {
			return fmt.Errorf("snapshot main database: %w", err)
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := copyUploads(ctx, snapshot, config.UploadDir, filepath.Join(temporaryDir, "uploads")); err != nil {
			return fmt.Errorf("copy snapshot uploads: %w", err)
		}
		return nil
	}); err != nil {
		return "", err
	}
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if err := db.SessionBackupToContext(ctx, filepath.Join(temporaryDir, "data.db.sessions")); err != nil {
		return "", fmt.Errorf("snapshot session database: %w", err)
	}
	if err := ctx.Err(); err != nil {
		return "", err
	}

	manifestDigests := make(map[string]string, len(precomputedDigests)+len(verifiedDigests))
	maps.Copy(manifestDigests, precomputedDigests)
	maps.Copy(manifestDigests, verifiedDigests)
	manifest, err := buildManifestWithDigests(ctx, temporaryDir, createdAt, manifestDigests)
	if err != nil {
		return "", err
	}
	if err := ctx.Err(); err != nil {
		return "", err
	}
	data, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		return "", err
	}
	if err := writeSyncedFile(filepath.Join(temporaryDir, manifestName), data, 0600); err != nil {
		return "", err
	}
	if err := verifyContextWithDigests(ctx, temporaryDir, verifiedDigests); err != nil {
		return "", fmt.Errorf("verify created backup: %w", err)
	}
	if err := ctx.Err(); err != nil {
		return "", err
	}

	finalDir := filepath.Join(config.Dir, name)
	if err := os.Rename(temporaryDir, finalDir); err != nil {
		return "", err
	}
	syncDirBestEffort(config.Dir)
	if err := removeExpired(config.Dir, config.RetentionDays); err != nil {
		return finalDir, fmt.Errorf("remove expired backups: %w", err)
	}
	return finalDir, nil
}

// Verify checks the manifest digests, opens both database snapshots in
// read-only mode, and checks that all referenced uploads are in the manifest.
func Verify(path string) error {
	return VerifyContext(context.Background(), path)
}

// VerifyContext checks a backup directory like Verify, aborting early if ctx
// is canceled.
func VerifyContext(ctx context.Context, path string) error {
	return verifyContextWithDigests(ctx, path, nil)
}

func verifyContextWithDigests(ctx context.Context, path string, verifiedDigests map[string]string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	root, err := os.OpenRoot(path)
	if err != nil {
		return err
	}
	defer root.Close()
	manifest, err := readBackupManifest(root)
	if err != nil {
		return err
	}
	return verifyManifestWithDigests(ctx, root, manifest, make([]byte, hashBufferSize), verifiedDigests)
}

func readBackupManifest(root *os.Root) (Manifest, error) {
	var manifest Manifest
	file, err := openRegularBackupFile(root, manifestName)
	if err != nil {
		return manifest, err
	}
	defer file.Close()
	data, err := io.ReadAll(file)
	if err != nil {
		return manifest, err
	}
	if err := json.Unmarshal(data, &manifest); err != nil {
		return manifest, err
	}
	if manifest.CreatedAt.IsZero() {
		return manifest, fmt.Errorf("invalid backup manifest")
	}
	for _, name := range []string{"data.db", "data.db.sessions"} {
		if _, ok := manifest.Files[name]; !ok {
			return manifest, fmt.Errorf("%s is missing from the manifest", name)
		}
	}
	return manifest, nil
}

func verifyManifest(ctx context.Context, root *os.Root, manifest Manifest, readBuffer []byte) error {
	return verifyManifestWithDigests(ctx, root, manifest, readBuffer, nil)
}

func verifyManifestWithDigests(ctx context.Context, root *os.Root, manifest Manifest, readBuffer []byte, verifiedDigests map[string]string) error {
	for relativePath, expected := range manifest.Files {
		if err := ctx.Err(); err != nil {
			return err
		}
		if !validManifestFile(relativePath) {
			return fmt.Errorf("unsafe manifest path %q", relativePath)
		}
		if verified, ok := verifiedDigests[relativePath]; ok && verified != "" && verified == expected {
			if info, statErr := root.Lstat(relativePath); statErr == nil && info.Mode().IsRegular() {
				continue
			}
		}
		file, err := openRegularBackupFile(root, relativePath)
		if err != nil {
			return err
		}
		actual, err := hashBackupReaderWithBuffer(ctx, file, readBuffer)
		file.Close()
		if err != nil {
			return err
		}
		if actual != expected {
			return fmt.Errorf("checksum mismatch for %s", relativePath)
		}
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	uploads, err := root.Lstat("uploads")
	if err != nil {
		return fmt.Errorf("open snapshot uploads: %w", err)
	}
	if !uploads.IsDir() {
		return fmt.Errorf("snapshot uploads is not a directory")
	}
	if err := fs.WalkDir(root.FS(), "uploads", func(name string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if !entry.IsDir() {
			if _, ok := manifest.Files[name]; !ok {
				return fmt.Errorf("%s is missing from the manifest", name)
			}
		}
		return nil
	}); err != nil {
		return err
	}
	if err := visitSnapshotUploads(root, "data.db", func(name string) error {
		relativePath := filepath.Join("uploads", name)
		if _, ok := manifest.Files[filepath.ToSlash(relativePath)]; !ok {
			return fmt.Errorf("%s is missing from the manifest", relativePath)
		}
		return nil
	}); err != nil {
		return err
	}
	sessions, err := openSnapshot(root, "data.db.sessions")
	if err != nil {
		return err
	}
	return sessions.Close()
}

func copyVerifiedFile(root *os.Root, name, target, expected string, readBuffer []byte) error {
	input, err := openRegularBackupFile(root, name)
	if err != nil {
		return err
	}
	defer input.Close()
	digest, err := writeCopiedFile(nil, input, target, 0600, readBuffer, true)
	if err != nil {
		return err
	}
	if digest != expected {
		return fmt.Errorf("checksum changed during restore")
	}
	return nil
}

func requireAbsent(path string) error {
	_, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	return fmt.Errorf("restore target already exists: %s", path)
}

func buildManifest(root string, createdAt time.Time) (Manifest, error) {
	return buildManifestWithDigests(context.Background(), root, createdAt, nil)
}

func buildManifestWithDigests(ctx context.Context, root string, createdAt time.Time, precomputed map[string]string) (Manifest, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	manifest := Manifest{CreatedAt: createdAt, Files: make(map[string]string)}
	hashBuffer := make([]byte, hashBufferSize)
	err := filepath.WalkDir(root, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if entry.IsDir() {
			return nil
		}
		relativePath, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		if !safeRelativePath(relativePath) {
			return fmt.Errorf("unsafe backup path %q", relativePath)
		}
		key := filepath.ToSlash(relativePath)
		if digest, ok := precomputed[key]; ok && digest != "" {
			manifest.Files[key] = digest
			return nil
		}
		digest, err := fileSHA256WithBuffer(ctx, path, hashBuffer)
		if err != nil {
			return err
		}
		manifest.Files[key] = digest
		return nil
	})
	return manifest, err
}

type contextReader struct {
	ctx context.Context
	r   io.Reader
}

func (cr contextReader) Read(p []byte) (int, error) {
	if err := cr.ctx.Err(); err != nil {
		return 0, err
	}
	return cr.r.Read(p)
}

func writeCopiedFile(ctx context.Context, input io.Reader, destination string, perm os.FileMode, readBuffer []byte, withDigest bool) (string, error) {
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return "", err
		}
		// Wrap input in contextReader so a file's WriteTo cannot bypass readBuffer
		// and cancellation is checked before each chunk read.
		input = contextReader{ctx: ctx, r: input}
	}
	output, err := os.OpenFile(destination, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, perm)
	if err != nil {
		return "", err
	}
	// Hide ReadFrom so the destination file uses the supplied buffer.
	dst := io.Writer(struct{ io.Writer }{output})
	var hasher interface{ Sum([]byte) []byte }
	if withDigest {
		h := sha256.New()
		hasher = h
		dst = io.MultiWriter(dst, h)
	}
	_, copyErr := io.CopyBuffer(dst, input, readBuffer)
	if copyErr == nil && ctx != nil {
		copyErr = ctx.Err()
	}
	var syncErr error
	if copyErr == nil {
		syncErr = output.Sync()
	}
	closeErr := output.Close()
	if copyErr != nil {
		return "", copyErr
	}
	if syncErr != nil {
		return "", syncErr
	}
	if closeErr != nil {
		return "", closeErr
	}
	if hasher == nil {
		return "", nil
	}
	return hex.EncodeToString(hasher.Sum(nil)), nil
}

func writeSyncedFile(path string, data []byte, perm os.FileMode) error {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, perm)
	if err != nil {
		return err
	}
	_, writeErr := f.Write(data)
	var syncErr error
	if writeErr == nil {
		syncErr = f.Sync()
	}
	closeErr := f.Close()
	return errors.Join(writeErr, syncErr, closeErr)
}

func syncDirBestEffort(dir string) {
	f, err := os.Open(dir)
	if err != nil {
		return
	}
	_ = f.Sync()
	_ = f.Close()
}

func fileSHA256WithBuffer(ctx context.Context, path string, buf []byte) (string, error) {
	root, err := os.OpenRoot(filepath.Dir(path))
	if err != nil {
		return "", err
	}
	defer root.Close()
	file, err := openRegularBackupFile(root, filepath.Base(path))
	if err != nil {
		return "", err
	}
	defer file.Close()
	return hashBackupReaderWithBuffer(ctx, file, buf)
}

func validManifestFile(name string) bool {
	return fs.ValidPath(name) && filepath.ToSlash(filepath.Clean(name)) == name &&
		(name == "data.db" || name == "data.db.sessions" || strings.HasPrefix(name, "uploads/"))
}

func openRegularBackupFile(root *os.Root, name string) (*os.File, error) {
	info, err := root.Lstat(name)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("%s is not a regular backup file", name)
	}
	file, err := root.Open(name)
	if err != nil {
		return nil, err
	}
	current, err := file.Stat()
	if err != nil || !os.SameFile(info, current) {
		file.Close()
		return nil, fmt.Errorf("%s changed while opening backup file", name)
	}
	return file, nil
}

func hashBackupReaderWithBuffer(ctx context.Context, file io.Reader, buf []byte) (string, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	hash := sha256.New()
	if _, err := io.CopyBuffer(hash, contextReader{ctx: ctx, r: file}, buf); err != nil {
		return "", err
	}
	if err := ctx.Err(); err != nil {
		return "", err
	}
	return hex.EncodeToString(hash.Sum(nil)), nil
}

func safeRelativePath(path string) bool {
	return path != "" && !strings.Contains(path, "\\") && filepath.IsLocal(path) && filepath.Clean(path) != "."
}

func backupCreatedAt(dirPath string, entry fs.DirEntry) (time.Time, bool) {
	if manifest, ok := readManifest(dirPath); ok && !manifest.CreatedAt.IsZero() {
		return manifest.CreatedAt, true
	}
	if ts, ok := parseBackupDirTime(entry.Name()); ok {
		return ts, true
	}
	info, err := entry.Info()
	if err != nil {
		return time.Time{}, false
	}
	return info.ModTime(), true
}

func parseBackupDirTime(name string) (time.Time, bool) {
	raw, ok := strings.CutPrefix(name, "backup-")
	if !ok || raw == "" {
		return time.Time{}, false
	}
	ts, err := time.Parse("20060102T150405.999999999Z", raw)
	if err != nil {
		return time.Time{}, false
	}
	return ts, true
}

func removeExpired(root string, retentionDays int) error {
	entries, err := os.ReadDir(root)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) && retentionDays <= 0 {
			return nil
		}
		return err
	}
	now := time.Now()
	staleTempCutoff := now.Add(-24 * time.Hour)
	var expired []string
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		name := entry.Name()
		dirPath := filepath.Join(root, name)
		if strings.HasPrefix(name, ".backup-") {
			if info, infoErr := entry.Info(); infoErr == nil && info.ModTime().Before(staleTempCutoff) {
				expired = append(expired, dirPath)
			}
			continue
		}
		if retentionDays <= 0 || !strings.HasPrefix(name, "backup-") {
			continue
		}
		cutoff := now.AddDate(0, 0, -retentionDays)
		if createdAt, ok := backupCreatedAt(dirPath, entry); ok && createdAt.Before(cutoff) {
			expired = append(expired, dirPath)
		}
	}
	slices.Sort(expired)
	var errs []error
	for _, path := range expired {
		if err := os.RemoveAll(path); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}
