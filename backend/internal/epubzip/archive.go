// Package epubzip locates EPUB documents and resources in an opened ZIP archive.
package epubzip

import (
	"archive/zip"
	"encoding/xml"
	"net/url"
	"path"
	"strings"
	"sync"
	"unicode"
)

type Archive struct {
	entries    []*zip.File
	exact      map[string]*zip.File
	folded     map[string]*zip.File
	foldedOnce sync.Once
}

// New indexes entries without changing their order or names in the ZIP.
func New(reader *zip.Reader) *Archive {
	a := &Archive{
		entries: reader.File,
		exact:   make(map[string]*zip.File, len(reader.File)),
	}
	for _, file := range a.entries {
		if strings.HasSuffix(file.Name, "/") {
			continue
		}
		name := CleanPath(file.Name)
		if a.exact[name] == nil {
			a.exact[name] = file
		}
	}
	return a
}

// Entries returns the original entries in ZIP order, including directories.
func (a *Archive) Entries() []*zip.File {
	return a.entries
}

// Lookup prefers an exact cleaned name, then the earliest case-folded match.
func (a *Archive) Lookup(name string) *zip.File {
	name = CleanPath(name)
	if !isEntryPath(name) {
		return nil
	}
	if file := a.exact[name]; file != nil {
		return file
	}
	a.foldedOnce.Do(func() {
		a.folded = make(map[string]*zip.File, len(a.exact))
		for _, file := range a.entries {
			if strings.HasSuffix(file.Name, "/") {
				continue
			}
			key := FoldName(CleanPath(file.Name))
			if a.folded[key] == nil {
				a.folded[key] = file
			}
		}
	})
	return a.folded[FoldName(name)]
}

// FindPackage selects the first existing container rootfile, then the common
// package path, then the first raw ZIP name with an OPF suffix. The caller
// supplies its bounded reader for the container and reads the selected OPF.
func (a *Archive) FindPackage(limit int64, readEntry func(*zip.File, int64) ([]byte, error)) *zip.File {
	if file := a.Lookup("META-INF/container.xml"); file != nil {
		if data, err := readEntry(file, limit); err == nil {
			var container struct {
				Rootfiles []struct {
					FullPath string `xml:"full-path,attr"`
				} `xml:"rootfiles>rootfile"`
			}
			if xml.Unmarshal(data, &container) == nil {
				for _, rootfile := range container.Rootfiles {
					if file := a.Lookup(strings.TrimSpace(rootfile.FullPath)); file != nil {
						return file
					}
				}
			}
		}
	}
	if file := a.Lookup("OEBPS/content.opf"); file != nil {
		return file
	}
	const extension = ".opf"
	for _, file := range a.entries {
		name := file.Name
		if len(name) >= len(extension) && strings.EqualFold(name[len(name)-len(extension):], extension) {
			return file
		}
	}
	return nil
}

func CleanPath(name string) string {
	return path.Clean(strings.TrimLeft(strings.ReplaceAll(name, "\\", "/"), "/"))
}

func Dir(name string) string {
	dir := path.Dir(CleanPath(name))
	if dir == "." {
		return ""
	}
	return dir
}

// ResolvePath resolves an EPUB href against an archive directory.
func ResolvePath(baseDir, href string) (string, bool) {
	ref := strings.TrimSpace(href)
	if ref == "" {
		return "", false
	}
	if idx := strings.IndexAny(ref, "#?"); idx >= 0 {
		ref = ref[:idx]
	}
	if unescaped, err := url.PathUnescape(ref); err == nil {
		ref = unescaped
	}
	ref = strings.ReplaceAll(ref, "\\", "/")
	if baseDir != "" && !strings.HasPrefix(ref, "/") {
		ref = baseDir + "/" + ref
	}
	cleaned := path.Clean(strings.TrimLeft(ref, "/"))
	if !isEntryPath(cleaned) {
		return "", false
	}
	return cleaned, true
}

func isEntryPath(name string) bool {
	return name != "." && name != ".." && !strings.HasPrefix(name, "../")
}

// FoldName canonicalizes the same Unicode case-fold groups as strings.EqualFold.
func FoldName(name string) string {
	return strings.Map(func(char rune) rune {
		if char <= unicode.MaxASCII {
			if 'a' <= char && char <= 'z' {
				return char - ('a' - 'A')
			}
			return char
		}
		canonical := char
		for next := unicode.SimpleFold(char); next != char; next = unicode.SimpleFold(next) {
			canonical = min(canonical, next)
		}
		return canonical
	}, name)
}
