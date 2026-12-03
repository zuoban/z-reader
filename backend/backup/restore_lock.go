//go:build linux || darwin

package backup

import (
	"errors"
	"os"
	"path/filepath"

	"golang.org/x/sys/unix"
)

const restorePlatformSupported = true

func resolveRestoreSource(root *os.Root) (string, error) {
	path := root.Name()
	if !filepath.IsAbs(path) {
		wd, err := os.Getwd()
		if err != nil {
			return "", err
		}
		// Concatenate without cleaning so a symlink is resolved before any ..
		path = wd + string(filepath.Separator) + path
	}
	return filepath.EvalSymlinks(path)
}

// Lock the directory itself to avoid a lockfile whose removal could allow two
// processes to lock different inodes for the same database destinations.
func lockRestoreDirectory(path string) (*os.File, error) {
	dir, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	for {
		err = unix.Flock(int(dir.Fd()), unix.LOCK_EX)
		if !errors.Is(err, unix.EINTR) {
			break
		}
	}
	if err != nil {
		return nil, errors.Join(err, dir.Close())
	}
	return dir, nil
}
