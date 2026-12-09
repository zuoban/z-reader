package bookrender

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"z-reader/backend/models"
)

func TestMOBISectionMemoInvalidation(t *testing.T) {
	engine := NewEngine("", 0) // Exercise the decoded edition, not the on-disk HTML.
	defer engine.Close()
	book := &models.Book{ID: "edition", Format: "mobi", ContentHash: "0123456789abcdef-first"}
	path := filepath.Join(t.TempDir(), "edition.mobi")
	mtime := time.Unix(1_700_000_000, 0)
	write := func(name, text string) {
		t.Helper()
		data := assembleTestPDB("Edition", [][]byte{testMOBI6Header(1), []byte("<p>" + text + "</p>")})
		if err := os.WriteFile(name, data, 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(name, mtime, mtime); err != nil {
			t.Fatal(err)
		}
	}
	check := func(want string) {
		t.Helper()
		file, err := os.Open(path)
		if err != nil {
			t.Fatal(err)
		}
		defer file.Close()
		section, err := engine.GetSection(book, file, 0)
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(section.HTML, want) {
			t.Fatalf("want %q in current edition, got %q", want, section.HTML)
		}
	}

	write(path, "first")
	check("first")
	write(path+".new", "other") // New inode; same ID, hash, path, size and mtime.
	if err := os.Rename(path+".new", path); err != nil {
		t.Fatal(err)
	}
	check("other")
	mtime = mtime.Add(time.Second)
	write(path, "third") // Same inode; mtime changed.
	check("third")
	write(path, "fresh")
	book.ContentHash = "0123456789abcdef-next" // Same disk-cache hash prefix.
	check("fresh")
	write(path, "final") // No stat or hash change; reparse explicitly purges the book.
	if err := engine.PurgeBook(book.ID); err != nil {
		t.Fatal(err)
	}
	check("final")
}

func TestMOBISectionMemoConcurrentChapters(t *testing.T) {
	engine := NewEngine("", 0)
	t.Cleanup(func() { engine.Close() })
	path := buildTestAZW3(t, nil)
	book := &models.Book{ID: "shared", Format: "azw3"}
	for index, want := range []string{"Hello AZW3 Reader", "Second AZW3 Section"} {
		t.Run(want, func(t *testing.T) {
			t.Parallel()
			file, err := os.Open(path)
			if err != nil {
				t.Fatal(err)
			}
			defer file.Close()
			section, err := engine.GetSection(book, file, index)
			if err != nil {
				t.Fatal(err)
			}
			if !strings.Contains(section.HTML, want) {
				t.Fatalf("chapter %d: want %q, got %q", index, want, section.HTML)
			}
		})
	}
}

func TestMOBISectionMemoDoesNotRetainDetachedDecodes(t *testing.T) {
	file, err := os.Open(buildTestMOBI6(t, nil))
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		t.Fatal(err)
	}
	book := &models.Book{ID: "sample", Format: "mobi"}
	for _, reason := range []string{
		"purge during decode", "backing arrays exceed budget", "sparse KF8 index exceeds budget",
		"nested MOBI directory exceeds budget",
	} {
		t.Run(reason, func(t *testing.T) {
			var memo mobiSectionMemo
			_, err := memo.load(book, info, func() (*mobiSections, error) {
				stale := &mobiSections{mobi6Sections: []mobi6Section{{}}}
				switch reason {
				case "purge during decode":
					memo.purge(book.ID) // Between cache miss and publication.
				case "sparse KF8 index exceeds budget":
					stale = testKF8FragmentBook(t, [4]int{100, 2, 100, 0}).mobiSections
					// All decoded arrays except the sparse FID index fit exactly.
					other := mobiSliceBytes(stale.kf8Secs) + mobiSliceBytes(stale.kf8Frags)
					raw := make([]byte, len(stale.rawText), maxMemoizedMOBIBytes-int(other))
					copy(raw, stale.rawText)
					stale.rawText = raw
				case "nested MOBI directory exceeds budget":
					stale.mobi6TOC = []ManifestTOCItem{{Subitems: []ManifestTOCItem{
						{Label: strings.Repeat("x", maxMemoizedMOBIBytes)},
					}}}
				default:
					// Text length fits, but its backing array plus the index does not.
					stale.rawText = make([]byte, maxMemoizedMOBIBytes/2+1, maxMemoizedMOBIBytes)
				}
				return stale, nil
			})
			if err != nil {
				t.Fatal(err)
			}
			data, err := memo.read(book, file, info)
			if err != nil {
				t.Fatal(err)
			}
			section, err := data.renderSection(book.ID, "v1", 0)
			if err != nil {
				t.Fatal(err)
			}
			if got := section.Section.HTML; !strings.Contains(got, "Hello MOBI Reader") {
				t.Fatalf("reopened stale edition: %q", got)
			}
		})
	}
}
