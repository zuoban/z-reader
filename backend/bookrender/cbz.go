package bookrender

import (
	"archive/zip"
	"bufio"
	"bytes"
	"cmp"
	"context"
	"encoding/binary"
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
	"strconv"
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

// comicPageResult carries a single extracted CBZ page image and its validated
// MIME type for singleflight coalescing across concurrent page requests.
type comicPageResult struct {
	data        []byte
	contentType string
}

func normalizeComicCacheExt(ext string) string {
	e := strings.ToLower(strings.TrimSpace(ext))
	e = strings.TrimPrefix(e, ".")
	switch e {
	case "jpg", "jpeg":
		return "jpg"
	case "png":
		return "png"
	case "gif":
		return "gif"
	case "webp":
		return "webp"
	case "", "img":
		return "img"
	default:
		return ""
	}
}

// cbzPageCacheFilename builds a safe, normalized cache filename for a CBZ page.
// width <= 0 represents the original page image (e.g. "cbz-p0.jpg" or "cbz-p0.img").
// Returns "" if pageIdx < 0 or ext is not a supported image extension.
func cbzPageCacheFilename(pageIdx, width int, ext string) string {
	if pageIdx < 0 {
		return ""
	}
	normExt := normalizeComicCacheExt(ext)
	if normExt == "" {
		return ""
	}
	var buf [40]byte
	b := append(buf[:0], "cbz-p"...)
	b = strconv.AppendInt(b, int64(pageIdx), 10)
	if width > 0 {
		b = append(b, "-w"...)
		b = strconv.AppendInt(b, int64(width), 10)
	}
	b = append(b, '.')
	b = append(b, normExt...)
	return string(b)
}

// cbzPageCacheName maps a CBZ page index and MIME type to a safe cache filename.
// An empty mime produces the format-agnostic name "cbz-p<index>.img".
// Returns "" for negative indices or unsupported/unsafe MIME types.
func cbzPageCacheName(index int, mime string) string {
	if index < 0 {
		return ""
	}
	var ext string
	switch strings.ToLower(strings.TrimSpace(mime)) {
	case "":
		ext = "img"
	case "image/jpeg":
		ext = "jpg"
	case "image/png":
		ext = "png"
	case "image/gif":
		ext = "gif"
	case "image/webp":
		ext = "webp"
	default:
		return ""
	}
	return cbzPageCacheFilename(index, 0, ext)
}

// validCachedComicPageImage validates a cached CBZ page payload by inspecting
// its magic bytes, structural trailer/length completeness, and image.DecodeConfig
// format/pixel limits so corrupted disk cache files are rejected and rebuilt.
func validCachedComicPageImage(data []byte) (string, bool) {
	if len(data) == 0 || int64(len(data)) > maxResourceBytes {
		return "", false
	}
	var wantKind string
	switch {
	case len(data) >= 4 && data[0] == 0xff && data[1] == 0xd8 && data[2] == 0xff:
		trimmed := bytes.TrimRight(data, "\x00 \t\r\n")
		if len(trimmed) < 4 || trimmed[len(trimmed)-2] != 0xff || trimmed[len(trimmed)-1] != 0xd9 {
			return "", false
		}
		wantKind = "jpeg"
	case bytes.HasPrefix(data, []byte("\x89PNG\r\n\x1a\n")):
		const pngEnd = "\x00\x00\x00\x00IEND\xaeB`\x82"
		trimmed := bytes.TrimRight(data, "\x00")
		if !bytes.HasSuffix(trimmed, []byte(pngEnd)) {
			return "", false
		}
		wantKind = "png"
	case bytes.HasPrefix(data, []byte("GIF87a")) || bytes.HasPrefix(data, []byte("GIF89a")):
		trimmed := bytes.TrimRight(data, "\x00")
		if len(trimmed) < 14 || trimmed[len(trimmed)-1] != 0x3b {
			return "", false
		}
		wantKind = "gif"
	case len(data) >= 12 && string(data[0:4]) == "RIFF" && string(data[8:12]) == "WEBP":
		riffSize := uint64(binary.LittleEndian.Uint32(data[4:8]))
		if riffSize < 4 || uint64(len(data)) < riffSize+8 {
			return "", false
		}
		wantKind = "webp"
	default:
		return "", false
	}

	if _, err := decodeComicDimensions(wantKind, bytes.NewReader(data)); err != nil {
		return "", false
	}
	return "image/" + wantKind, true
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
	return buildComicManifestWithCache(ctx, defaultComicIndexCache, book, file, info)
}

func buildComicManifestWithCache(
	ctx context.Context, cache *comicIndexCache, book *models.Book, file *os.File, info os.FileInfo,
) (*BookManifest, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if cache == nil {
		cache = defaultComicIndexCache
	}
	if info == nil {
		var statErr error
		info, statErr = file.Stat()
		if statErr != nil {
			return nil, statErr
		}
	}
	idx, err := cache.getOrLoad(ctx, file, info, book.ID)
	if err != nil {
		return nil, err
	}
	sections := make([]ManifestSection, len(idx.pages))
	br := bufio.NewReaderSize(nil, 4096)

	// Inspect page headers in ascending archive offset order when pages are
	// stored out of natural order so cold-open I/O stays sequential while
	// preserving deterministic logical page order in sections.
	monotonic := true
	for i := 1; i < len(idx.pages); i++ {
		if idx.pages[i].dataOffset < idx.pages[i-1].dataOffset {
			monotonic = false
			break
		}
	}

	inspectPage := func(pageIdx int) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		cfg, err := inspectComicEntry(file, idx.fileSize, idx.pages[pageIdx], br)
		if err != nil {
			return err
		}
		sections[pageIdx] = ManifestSection{
			Index: pageIdx, ID: fmt.Sprintf("page-%d", pageIdx), Label: fmt.Sprintf("第 %d 页", pageIdx+1),
			Weight: 1000, Linear: true, Width: float64(cfg.Width), Height: float64(cfg.Height),
		}
		return nil
	}

	if monotonic {
		for i := range idx.pages {
			if err := inspectPage(i); err != nil {
				return nil, err
			}
		}
	} else {
		order := make([]int, len(idx.pages))
		for i := range order {
			order[i] = i
		}
		slices.SortFunc(order, func(a, b int) int {
			return cmp.Or(
				cmp.Compare(idx.pages[a].dataOffset, idx.pages[b].dataOffset),
				cmp.Compare(a, b),
			)
		})
		for _, pageIdx := range order {
			if err := inspectPage(pageIdx); err != nil {
				return nil, err
			}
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
