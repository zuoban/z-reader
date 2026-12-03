package backup

import (
	"errors"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/windows"
)

const restorePlatformSupported = true
const restoreLockName = restorePrefix + "lock"

func resolveRestoreSource(root *os.Root) (string, error) {
	dir, err := root.Open(".")
	if err != nil {
		return "", err
	}
	defer dir.Close()
	buf := make([]uint16, 260)
	for {
		n, err := windows.GetFinalPathNameByHandle(windows.Handle(dir.Fd()), &buf[0], uint32(len(buf)), 0)
		if err != nil {
			return "", err
		}
		if n < uint32(len(buf)) {
			return comparableRestorePath(windows.UTF16ToString(buf[:n])), nil
		}
		// With an undersized buffer, the return value includes the NUL.
		buf = make([]uint16, n)
	}
}

func restoreWindowsPath(path string) (*uint16, error) {
	// Like os.Link, use the extended-length form when an absolute path
	// approaches the Win32 path limit.
	if len(path) >= 248 && !strings.HasPrefix(path, `\\?\`) && !strings.HasPrefix(path, `\\.\`) &&
		!strings.HasPrefix(path, `\??\`) {
		if rest, ok := strings.CutPrefix(path, `\\`); ok {
			path = `\\?\UNC\` + rest
		} else {
			path = `\\?\` + path
		}
	}
	return windows.UTF16PtrFromString(path)
}

type restoreDirectoryLock struct {
	handle windows.Handle
}

func (lock *restoreDirectoryLock) Close() error {
	var offset windows.Overlapped
	err := windows.UnlockFileEx(lock.handle, 0, 1, 0, &offset)
	return errors.Join(err, windows.CloseHandle(lock.handle))
}

func lockRestoreDirectory(dir string) (*restoreDirectoryLock, error) {
	path := filepath.Join(dir, restoreLockName)
	name, err := restoreWindowsPath(path)
	if err != nil {
		return nil, err
	}
	// Windows locks byte ranges in files. Keep the lock file and deny delete
	// sharing so other restores always lock the same file while it is open.
	handle, err := windows.CreateFile(name, windows.GENERIC_READ|windows.GENERIC_WRITE,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE, nil, windows.OPEN_ALWAYS,
		windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return nil, err
	}
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(handle, &info); err != nil {
		return nil, errors.Join(err, windows.CloseHandle(handle))
	}
	if info.FileAttributes&(windows.FILE_ATTRIBUTE_REPARSE_POINT|windows.FILE_ATTRIBUTE_DIRECTORY) != 0 {
		err := &os.PathError{Op: "lock", Path: path, Err: os.ErrInvalid}
		return nil, errors.Join(err, windows.CloseHandle(handle))
	}
	var offset windows.Overlapped
	if err := windows.LockFileEx(handle, windows.LOCKFILE_EXCLUSIVE_LOCK, 0, 1, 0, &offset); err != nil {
		return nil, errors.Join(err, windows.CloseHandle(handle))
	}
	return &restoreDirectoryLock{handle: handle}, nil
}

func renameRestoreNoReplace(source, target string) error {
	from, err := restoreWindowsPath(source)
	if err != nil {
		return err
	}
	to, err := restoreWindowsPath(target)
	if err != nil {
		return err
	}
	// Zero flags forbid replacing the destination or copying across volumes.
	return windows.MoveFileEx(from, to, 0)
}
