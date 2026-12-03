//go:build !linux && !darwin && !windows

package backup

import "os"

const restorePlatformSupported = false

func resolveRestoreSource(*os.Root) (string, error) {
	return "", errRestorePlatform
}

func lockRestoreDirectory(string) (*os.File, error) {
	return nil, errRestorePlatform
}

func renameRestoreNoReplace(string, string) error {
	return errRestorePlatform
}
