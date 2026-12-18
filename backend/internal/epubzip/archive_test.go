package epubzip

import (
	"archive/zip"
	"bytes"
	"errors"
	"io"
	"strings"
	"testing"
)

type testZipEntry struct {
	name string
	body string
}

func buildTestArchive(t *testing.T, entries []testZipEntry) (*zip.Reader, *Archive) {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for _, entry := range entries {
		w, err := zw.Create(entry.name)
		if err != nil {
			t.Fatalf("create zip entry %q: %v", entry.name, err)
		}
		if !strings.HasSuffix(entry.name, "/") && entry.body != "" {
			if _, err := io.WriteString(w, entry.body); err != nil {
				t.Fatalf("write zip entry %q: %v", entry.name, err)
			}
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatalf("close zip writer: %v", err)
	}
	zr, err := zip.NewReader(bytes.NewReader(buf.Bytes()), int64(buf.Len()))
	if err != nil {
		t.Fatalf("open zip reader: %v", err)
	}
	return zr, New(zr)
}

func readZipFile(file *zip.File, limit int64) ([]byte, error) {
	rc, err := file.Open()
	if err != nil {
		return nil, err
	}
	defer rc.Close()
	return io.ReadAll(io.LimitReader(rc, limit))
}

func TestArchiveNewEntriesAndLookup(t *testing.T) {
	zr, archive := buildTestArchive(t, []testZipEntry{
		{name: "OEBPS/"},
		{name: `OEBPS\first.xhtml`, body: "first"},
		{name: "OEBPS/first.xhtml", body: "second"},
		{name: "OEBPS/Chapter1.xhtml", body: "upper"},
		{name: "OEBPS/chapter1.xhtml", body: "lower"},
		{name: "OEBPS/\u212aelvin.xhtml", body: "kelvin"},
	})

	if len(archive.Entries()) != len(zr.File) {
		t.Fatalf("Entries() len = %d, want %d", len(archive.Entries()), len(zr.File))
	}

	for _, invalid := range []string{"", ".", "..", "../secret", "/../../secret"} {
		if got := archive.Lookup(invalid); got != nil {
			t.Fatalf("Lookup(%q) = %v, want nil", invalid, got.Name)
		}
	}

	// Directory entries must not match file lookups.
	if got := archive.Lookup("OEBPS"); got != nil {
		t.Fatalf("Lookup(%q) matched directory %q", "OEBPS", got.Name)
	}

	// Duplicate paths retain the first archive entry.
	first := archive.Lookup("OEBPS/first.xhtml")
	if first == nil {
		t.Fatal("Lookup(OEBPS/first.xhtml) = nil")
	}
	data, err := readZipFile(first, 64)
	if err != nil || string(data) != "first" {
		t.Fatalf("Lookup(OEBPS/first.xhtml) read = (%q, %v), want %q", data, err, "first")
	}

	// Exact match takes precedence over case-folded alternative.
	exactLower := archive.Lookup("OEBPS/chapter1.xhtml")
	if exactLower == nil || exactLower.Name != "OEBPS/chapter1.xhtml" {
		t.Fatalf("exact Lookup got %v, want OEBPS/chapter1.xhtml", exactLower)
	}

	// Case-folded fallback keeps first matching entry and handles Unicode simple folding.
	folded := archive.Lookup("oebps/CHAPTER1.XHTML")
	if folded == nil || folded.Name != "OEBPS/Chapter1.xhtml" {
		t.Fatalf("folded Lookup got %v, want OEBPS/Chapter1.xhtml", folded)
	}
	unicodeFolded := archive.Lookup("oebps/kelvin.xhtml")
	if unicodeFolded == nil || unicodeFolded.Name != "OEBPS/\u212aelvin.xhtml" {
		t.Fatalf("unicode folded Lookup got %v, want OEBPS/\u212aelvin.xhtml", unicodeFolded)
	}

	if missing := archive.Lookup("OEBPS/missing.xhtml"); missing != nil {
		t.Fatalf("Lookup(missing) = %v, want nil", missing.Name)
	}
}

func TestArchiveFindPackageFallbacks(t *testing.T) {
	t.Run("uses first existing rootfile from container.xml", func(t *testing.T) {
		_, archive := buildTestArchive(t, []testZipEntry{
			{
				name: "META-INF/container.xml",
				body: `<container><rootfiles><rootfile full-path="OPS/missing.opf"/><rootfile full-path=" OPS/book.opf "/></rootfiles></container>`,
			},
			{name: "OPS/book.opf", body: "<package/>"},
			{name: "OEBPS/content.opf", body: "<package/>"},
		})

		got := archive.FindPackage(1024, readZipFile)
		if got == nil || got.Name != "OPS/book.opf" {
			t.Fatalf("FindPackage() = %v, want OPS/book.opf", got)
		}
	})

	t.Run("falls back to OEBPS/content.opf when container read fails or XML is invalid", func(t *testing.T) {
		_, badXML := buildTestArchive(t, []testZipEntry{
			{name: "META-INF/container.xml", body: "<broken"},
			{name: "OEBPS/content.opf", body: "<package/>"},
			{name: "alt/package.OPF", body: "<package/>"},
		})
		if got := badXML.FindPackage(1024, readZipFile); got == nil || got.Name != "OEBPS/content.opf" {
			t.Fatalf("FindPackage() on malformed XML = %v, want OEBPS/content.opf", got)
		}

		gotErr := badXML.FindPackage(1024, func(*zip.File, int64) ([]byte, error) {
			return nil, errors.New("read error")
		})
		if gotErr == nil || gotErr.Name != "OEBPS/content.opf" {
			t.Fatalf("FindPackage() on read error = %v, want OEBPS/content.opf", gotErr)
		}
	})

	t.Run("falls back to any .opf suffix case-insensitively or returns nil", func(t *testing.T) {
		_, anyOPF := buildTestArchive(t, []testZipEntry{
			{name: "nested/Custom.OPF", body: "<package/>"},
		})
		if got := anyOPF.FindPackage(1024, readZipFile); got == nil || got.Name != "nested/Custom.OPF" {
			t.Fatalf("FindPackage() = %v, want nested/Custom.OPF", got)
		}

		_, noOPF := buildTestArchive(t, []testZipEntry{
			{name: "chapter1.xhtml", body: "<html/>"},
		})
		if got := noOPF.FindPackage(1024, readZipFile); got != nil {
			t.Fatalf("FindPackage() = %v, want nil", got)
		}
	})
}

func TestArchivePathHelpers(t *testing.T) {
	if got := CleanPath(`///OEBPS\sub\..\chapter.xhtml`); got != "OEBPS/chapter.xhtml" {
		t.Fatalf("CleanPath() = %q, want OEBPS/chapter.xhtml", got)
	}
	if got := Dir("chapter.xhtml"); got != "" {
		t.Fatalf("Dir(chapter.xhtml) = %q, want empty", got)
	}
	if got := Dir("OEBPS/Text/chapter.xhtml"); got != "OEBPS/Text" {
		t.Fatalf("Dir(OEBPS/Text/chapter.xhtml) = %q, want OEBPS/Text", got)
	}

	resolveCases := []struct {
		base string
		href string
		want string
		ok   bool
	}{
		{"OEBPS/Text", "  ", "", false},
		{"OEBPS/Text", "chap%201.xhtml?foo=1#p2", "OEBPS/Text/chap 1.xhtml", true},
		{"OEBPS/Text", "../Styles\\main.css", "OEBPS/Styles/main.css", true},
		{"OEBPS/Text", "/META-INF/container.xml", "META-INF/container.xml", true},
		{"", "chapter1.xhtml#top", "chapter1.xhtml", true},
		{"OEBPS", "../../etc/passwd", "", false},
		{"OEBPS", "../.", "", false},
	}
	for _, tc := range resolveCases {
		got, ok := ResolvePath(tc.base, tc.href)
		if got != tc.want || ok != tc.ok {
			t.Errorf("ResolvePath(%q, %q) = (%q, %v), want (%q, %v)", tc.base, tc.href, got, ok, tc.want, tc.ok)
		}
	}

	if FoldName("k") != FoldName("K") || FoldName("k") != FoldName("\u212a") {
		t.Fatalf("FoldName failed to match ASCII/Unicode fold group: %q %q %q", FoldName("k"), FoldName("K"), FoldName("\u212a"))
	}
}
