//go:build !unix

package handlers

import "io/fs"

func inspectImportFileIdentity(fs.FileInfo) importFileIdentity {
	return importFileIdentity{}
}
