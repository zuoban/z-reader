package bookrender

import (
	"archive/zip"
	"bufio"
	"bytes"
	"context"
	"encoding/xml"
	"fmt"
	"image"
	_ "image/gif"
	_ "image/jpeg"
	_ "image/png"
	"io"
	"io/fs"
	"os"
	"path"
	"slices"
	"strings"

	_ "golang.org/x/image/webp"

	"z-reader/backend/models"
)

const (
	maxCBZPixels = 40_000_000
	maxCBZSide   = 32768
)

type comicPage struct {
	file *zip.File
	name string
	kind string
}

type comicArchive struct {
	pages []comicPage
	info  *zip.File
}

// Compare digit runs as integers without converting arbitrarily long names to int.
func compareComicPages(a, b comicPage) int {
	x, y := a.name, b.name
	for len(x) > 0 && len(y) > 0 {
		if x[0] >= '0' && x[0] <= '9' && y[0] >= '0' && y[0] <= '9' {
			left, right := leadingNumber(x), leadingNumber(y)
			x, y = x[len(left):], y[len(right):]
			left, right = strings.TrimLeft(left, "0"), strings.TrimLeft(right, "0")
			if len(left) != len(right) {
				return len(left) - len(right)
			}
			if diff := strings.Compare(left, right); diff != 0 {
				return diff
			}
			continue
		}
		if x[0] != y[0] {
			return int(x[0]) - int(y[0])
		}
		x, y = x[1:], y[1:]
	}
	if len(x) != len(y) {
		return len(x) - len(y)
	}
	return strings.Compare(a.file.Name, b.file.Name)
}

func leadingNumber(s string) string {
	i := 0
	for i < len(s) && s[i] >= '0' && s[i] <= '9' {
		i++
	}
	return s[:i]
}

func openComic(r io.ReaderAt, size, limit int64) (comicArchive, error) {
	var comic comicArchive
	reader, err := zip.NewReader(r, size)
	if err != nil {
		return comic, err
	}
	if len(reader.File) > maxEPUBArchiveEntries {
		return comic, fmt.Errorf("too many comic entries")
	}
	if limit <= 0 || limit > maxEPUBExpandedBytes {
		limit = maxEPUBExpandedBytes
	}
	seen := make(map[string]bool, len(reader.File))
	for _, f := range reader.File {
		name := strings.TrimSuffix(f.Name, "/")
		if !fs.ValidPath(name) || name == "." || strings.ContainsAny(name, "\\:\x00") ||
			len(name) > 1024 || f.Flags&1 != 0 || (f.Method != zip.Store && f.Method != zip.Deflate) ||
			(!f.Mode().IsRegular() && !f.Mode().IsDir()) || seen[name] {
			return comic, fmt.Errorf("unsafe comic entry")
		}
		seen[name] = true
		if f.UncompressedSize64 > uint64(limit) {
			return comic, fmt.Errorf("comic expanded size exceeds limit")
		}
		limit -= int64(f.UncompressedSize64)
		if f.Mode().IsDir() {
			continue
		}
		name = strings.ToLower(name)
		if strings.HasPrefix(name, ".") || strings.Contains(name, "/.") ||
			strings.HasPrefix(name, "__macosx/") {
			continue
		}
		base := path.Base(name)
		if base == "comicinfo.xml" {
			comic.info = f
			continue
		}
		if base == "mimetype" || base == "[content_types].xml" ||
			strings.HasSuffix(name, "meta-inf/container.xml") {
			return comic, fmt.Errorf("not a comic archive")
		}
		kind := strings.TrimPrefix(path.Ext(base), ".")
		switch kind {
		case "jpg":
			kind = "jpeg"
		case "jpeg", "png", "gif", "webp":
		default:
			continue
		}
		if f.UncompressedSize64 > uint64(maxResourceBytes) {
			return comic, fmt.Errorf("comic page exceeds limit")
		}
		comic.pages = append(comic.pages, comicPage{file: f, name: name, kind: kind})
	}
	if len(comic.pages) == 0 {
		return comic, fmt.Errorf("no comic pages")
	}
	slices.SortFunc(comic.pages, compareComicPages)
	return comic, nil
}

func decodeComicDimensions(wantKind string, r io.Reader) (image.Config, error) {
	cfg, kind, err := image.DecodeConfig(r)
	if err != nil || kind != wantKind || cfg.Width <= 0 || cfg.Height <= 0 ||
		cfg.Width > maxCBZSide || cfg.Height > maxCBZSide || cfg.Width*cfg.Height > maxCBZPixels {
		return image.Config{}, fmt.Errorf("invalid comic image or dimensions")
	}
	return cfg, nil
}

func (p comicPage) dimensions(r io.Reader) (image.Config, error) {
	return decodeComicDimensions(p.kind, r)
}

func (p comicPage) inspect(checkCRC bool) (image.Config, error) {
	r, err := p.file.Open()
	if err != nil {
		return image.Config{}, err
	}
	defer r.Close()
	buffered := bufio.NewReader(r)
	cfg, err := p.dimensions(buffered)
	if err == nil && checkCRC {
		// Reading through EOF verifies declared lengths and CRC without decoding pixels.
		_, err = io.Copy(io.Discard, buffered)
	}
	return cfg, err
}

// ValidateCBZ validates every page while the upload is still temporary.
func ValidateCBZ(r io.ReaderAt, size, limit int64) error {
	comic, err := openComic(r, size, limit)
	if err != nil {
		return err
	}
	for _, p := range comic.pages {
		if _, err := p.inspect(true); err != nil {
			return err
		}
	}
	return nil
}

func (c comicArchive) page(index int) ([]byte, string, error) {
	if index < 0 || index >= len(c.pages) {
		return nil, "", ErrPageNotFound
	}
	p := c.pages[index]
	data, err := readZipLimited(p.file, maxResourceBytes)
	if err != nil {
		return nil, "", err
	}
	if _, err := p.dimensions(bytes.NewReader(data)); err != nil {
		return nil, "", err
	}
	return data, "image/" + p.kind, nil
}

// ComicPageImage returns the original image, independent of the display width.
func ComicPageImage(ctx context.Context, source PDFPageSource, index int) ([]byte, string, error) {
	return defaultComicIndexCache.pageImage(ctx, source, index)
}

func openStoredComic(file *os.File) (comicArchive, error) {
	info, err := file.Stat()
	if err != nil {
		return comicArchive{}, err
	}
	return openComic(file, info.Size(), maxEPUBExpandedBytes)
}

// CBZPreview uses the first page as cover. Missing or malformed optional metadata
// leaves the existing filename-based title intact.
func CBZPreview(file *os.File) (title, author string, cover []byte, mime string, err error) {
	comic, err := openStoredComic(file)
	if err != nil {
		return "", "", nil, "", err
	}
	if comic.info != nil {
		var info struct {
			XMLName xml.Name `xml:"ComicInfo"`
			Title   string
			Writer  string
		}
		raw, readErr := readZipLimited(comic.info, 1<<20)
		if readErr == nil && xml.Unmarshal(raw, &info) == nil {
			title, author = strings.TrimSpace(info.Title), strings.TrimSpace(info.Writer)
		}
	}
	cover, mime, err = comic.page(0)
	return
}

func buildComicManifest(ctx context.Context, book *models.Book, file *os.File, info os.FileInfo) (*BookManifest, error) {
	idx, err := defaultComicIndexCache.getOrLoad(ctx, file, info, book.ID)
	if err != nil {
		return nil, err
	}
	sections := make([]ManifestSection, len(idx.pages))
	br := bufio.NewReaderSize(nil, 4096)
	for i, p := range idx.pages {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		cfg, err := inspectComicEntry(file, idx.fileSize, p, br)
		if err != nil {
			return nil, err
		}
		sections[i] = ManifestSection{
			Index: i, ID: fmt.Sprintf("page-%d", i), Label: fmt.Sprintf("第 %d 页", i+1),
			Weight: 1000, Linear: true, Width: float64(cfg.Width), Height: float64(cfg.Height),
		}
	}
	weight := int64(len(sections)) * 1000
	assignSectionFractions(sections, weight)
	return &BookManifest{
		BookID: book.ID, ContentHash: book.ContentHash, Format: "cbz", Mode: ModePaged,
		Title: book.Title, Author: book.Author, Dir: "ltr", TotalWeight: weight,
		TOC: []ManifestTOCItem{}, Sections: sections,
	}, nil
}
