package backup

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"strings"
)

// LatestSnapshot selects the newest published snapshot. Callers must verify or
// restore it. A damaged latest backup must not silently become an older RPO.
func LatestSnapshot(dir string) (string, Manifest, error) {
	if dir == "" {
		return "", Manifest{}, errors.New("backup directory is required")
	}
	paths := listBackupDirsDescending(dir)
	if len(paths) == 0 {
		return "", Manifest{}, fmt.Errorf("no published backups accessible in %s", dir)
	}
	root, err := os.OpenRoot(paths[0])
	if err != nil {
		return "", Manifest{}, err
	}
	defer root.Close()
	manifest, err := readBackupManifest(root)
	return paths[0], manifest, err
}

// ReplicateLatest copies a verified backup to a separate, pre-existing mount.
// Only previous replicas can supply hard links. Source retention is independent.
func ReplicateLatest(ctx context.Context, from, to string) (string, error) {
	if from == "" || to == "" {
		return "", errors.New("both source and replica directories are required")
	}
	source, err := filepath.EvalSymlinks(from)
	if err != nil {
		return "", err
	}
	target, err := filepath.EvalSymlinks(to)
	if err != nil {
		return "", err
	}
	source, err = filepath.Abs(source)
	if err != nil {
		return "", err
	}
	target, err = filepath.Abs(target)
	if err != nil {
		return "", err
	}
	if withinRestorePath(source, target) || withinRestorePath(target, source) {
		return "", errors.New("source and replica directories must be disjoint")
	}
	marker, err := os.Lstat(filepath.Join(target, ".z-reader-replica"))
	if err != nil || !marker.Mode().IsRegular() {
		return "", errors.New("missing regular .z-reader-replica marker on destination volume")
	}
	path, manifest, err := LatestSnapshot(source)
	if err != nil {
		return "", err
	}
	root, err := os.OpenRoot(path)
	if err != nil {
		return "", err
	}
	defer root.Close()
	buf := make([]byte, hashBufferSize)
	if err := verifyManifest(ctx, root, manifest, buf); err != nil {
		return "", fmt.Errorf("verify source: %w", err)
	}
	final := filepath.Join(target, filepath.Base(path))
	if info, err := os.Lstat(final); err == nil {
		if !info.IsDir() {
			return "", errors.New("replica path is not a directory")
		}
		previous, ok := readManifest(final)
		if !ok || !previous.CreatedAt.Equal(manifest.CreatedAt) || !maps.Equal(previous.Files, manifest.Files) {
			return "", errors.New("existing replica has a different manifest")
		}
		return final, VerifyContext(ctx, final)
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", err
	}
	stage, err := os.MkdirTemp(target, ".replica-")
	if err != nil {
		return "", err
	}
	defer os.RemoveAll(stage)
	previous, prior, _ := latestManifest(target)
	var priorRoot *os.Root
	if previous != "" {
		if opened, err := os.OpenRoot(previous); err == nil {
			priorRoot = opened
			defer priorRoot.Close()
		}
	}
	if err := os.Mkdir(filepath.Join(stage, "uploads"), 0700); err != nil {
		return "", err
	}
	verifiedDigests := make(map[string]string, len(manifest.Files))
	for name, expectedDigest := range manifest.Files {
		if err := ctx.Err(); err != nil {
			return "", err
		}
		dest := filepath.Join(stage, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(dest), 0700); err != nil {
			return "", err
		}
		writtenDigest, err := copyReplicaFile(ctx, root, name, expectedDigest, dest, buf, priorRoot, prior)
		if err != nil {
			return "", err
		}
		if writtenDigest != "" {
			verifiedDigests[name] = writtenDigest
		}
	}
	data, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		return "", err
	}
	if err := writeSyncedFile(filepath.Join(stage, manifestName), data, 0600); err != nil {
		return "", err
	}
	if err := verifyContextWithDigests(ctx, stage, verifiedDigests); err != nil {
		return "", fmt.Errorf("verify replica: %w", err)
	}
	if err := renameRestoreNoReplace(stage, final); err != nil {
		return "", fmt.Errorf("publish replica: %w", err)
	}
	syncDirBestEffort(target)
	return final, nil
}

func copyReplicaFile(ctx context.Context, root *os.Root, name, expectedDigest, dest string, buf []byte,
	priorRoot *os.Root, prior Manifest) (string, error) {
	file, err := openRegularBackupFile(root, name)
	if err != nil {
		return "", err
	}
	defer file.Close()
	if relative, upload := strings.CutPrefix(name, "uploads/"); priorRoot != nil && upload {
		info, err := file.Stat()
		if err != nil {
			return "", err
		}
		digest, linked, err := tryHardLinkFromPreviousBackup(ctx, file, info, expectedDigest, relative,
			dest, priorRoot, priorRoot.Name(), prior, buf)
		if err != nil {
			return "", err
		}
		if linked {
			return digest, nil
		}
		if _, err := file.Seek(0, 0); err != nil {
			return "", err
		}
	}
	return writeCopiedFile(ctx, file, dest, 0400, buf, true)
}
