package bookrender

import (
	"archive/zip"
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"image"
	"image/gif"
	"image/jpeg"
	"image/png"
	"os"
	"testing"

	"z-reader/backend/models"
)

type comicEntry struct {
	name string
	data []byte
}

func testComic(t *testing.T, entries ...comicEntry) []byte {
	t.Helper()
	var buf bytes.Buffer
	w := zip.NewWriter(&buf)
	for _, entry := range entries {
		header := zip.FileHeader{Name: entry.name, Method: zip.Store}
		if entry.name == "link" {
			header.SetMode(os.ModeSymlink | 0777)
		}
		f, err := w.CreateHeader(&header)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.Write(entry.data); err != nil {
			t.Fatal(err)
		}
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestCBZValidation(t *testing.T) {
	var buf bytes.Buffer
	if err := png.Encode(&buf, image.NewGray(image.Rect(0, 0, 2, 4))); err != nil {
		t.Fatal(err)
	}
	page := comicEntry{"1.png", buf.Bytes()}
	for _, name := range []string{"../outside", "/absolute", `C:\drive`, `dir\..\evil`,
		"dir/./other", "dir//other", "link", "1.png", "mimetype", "META-INF/container.xml",
		"[Content_Types].xml", "2.jpg", "other.png"} {
		raw := testComic(t, page, comicEntry{name, []byte("not an image")})
		if err := ValidateCBZ(bytes.NewReader(raw), int64(len(raw)), 0); err == nil {
			t.Errorf("accepted unsafe or invalid entry %q", name)
		}
	}
	for _, name := range []string{"__MACOSX/1.png", ".hidden/1.png", "dir/._1.png", "readme.txt", "1.jpg", "1.svg"} {
		raw := testComic(t, comicEntry{name, page.data})
		if err := ValidateCBZ(bytes.NewReader(raw), int64(len(raw)), 0); err == nil {
			t.Errorf("accepted noncomic %q", name)
		}
	}
	raw := testComic(t, page, comicEntry{"notes.txt", []byte("x")})
	if err := ValidateCBZ(bytes.NewReader(raw), int64(len(raw)), int64(buf.Len())); err == nil {
		t.Fatal("ignored non-image expanded bytes")
	}
	raw[bytes.Index(raw, page.data)+buf.Len()-1] ^= 1
	if err := ValidateCBZ(bytes.NewReader(raw), int64(len(raw)), 0); err == nil {
		t.Fatal("accepted CRC failure")
	}
	for _, size := range []uint32{uint32(maxResourceBytes + 1), ^uint32(0)} {
		raw = testComic(t, page)
		dir := bytes.Index(raw, []byte("PK\x01\x02"))
		binary.LittleEndian.PutUint32(raw[dir+24:], size)
		if _, err := openComic(bytes.NewReader(raw), int64(len(raw)), 0); err == nil {
			t.Fatal("accepted oversized entry")
		}
	}
	for _, dims := range [][2]uint16{{65535, 1}, {10000, 10000}} {
		header := []byte("GIF89a\x00\x00\x00\x00\x00\x00\x00")
		binary.LittleEndian.PutUint16(header[6:], dims[0])
		binary.LittleEndian.PutUint16(header[8:], dims[1])
		raw = testComic(t, comicEntry{"big.gif", header})
		if err := ValidateCBZ(bytes.NewReader(raw), int64(len(raw)), 0); err == nil {
			t.Fatalf("accepted dimensions %v", dims)
		}
	}
}

func TestCBZPages(t *testing.T) {
	var first, second, third bytes.Buffer
	if err := jpeg.Encode(&first, image.NewGray(image.Rect(0, 0, 5, 6)), nil); err != nil {
		t.Fatal(err)
	}
	if err := png.Encode(&second, image.NewGray(image.Rect(0, 0, 7, 8))); err != nil {
		t.Fatal(err)
	}
	if err := gif.Encode(&third, image.NewGray(image.Rect(0, 0, 9, 10)), nil); err != nil {
		t.Fatal(err)
	}
	webp, err := base64.StdEncoding.DecodeString("UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA")
	if err != nil {
		t.Fatal(err)
	}
	raw := testComic(t,
		comicEntry{"vol10/1.gif", third.Bytes()}, comicEntry{"Vol2/page10.png", second.Bytes()},
		comicEntry{"vol2/Page2.JPG", first.Bytes()}, comicEntry{"__MACOSX/foo.jpg", nil},
		comicEntry{"vol999999999999999999999999/2.webp", webp},
		comicEntry{"ComicInfo.xml", []byte(`<ComicInfo><Title> Book </Title><Writer>A</Writer></ComicInfo>`)},
	)
	if err := ValidateCBZ(bytes.NewReader(raw), int64(len(raw)), 0); err != nil {
		t.Fatal(err)
	}
	file, err := os.CreateTemp(t.TempDir(), "*.cbz")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	if _, err := file.Write(raw); err != nil {
		t.Fatal(err)
	}
	title, author, cover, mime, err := CBZPreview(file)
	if err != nil || title != "Book" || author != "A" || mime != "image/jpeg" || !bytes.Equal(cover, first.Bytes()) {
		t.Fatalf("preview %q %q %q %v", title, author, mime, err)
	}
	engine := NewEngine(t.TempDir(), 1<<20)
	defer engine.Close()
	book := &models.Book{ID: "comic", Format: "cbz", Title: title, Author: author}
	manifest, err := engine.GetManifest(book, file)
	if err != nil || manifest.Format != "cbz" || manifest.Mode != ModePaged || len(manifest.Sections) != 4 {
		t.Fatalf("manifest %+v, %v", manifest, err)
	}
	source := testPDFPageSource(t, file.Name())
	for i, want := range []struct {
		mime string
		data []byte
		w, h float64
	}{
		{"image/jpeg", first.Bytes(), 5, 6}, {"image/png", second.Bytes(), 7, 8},
		{"image/gif", third.Bytes(), 9, 10}, {"image/webp", webp, 1, 1},
	} {
		page := manifest.Sections[i]
		if page.Index != i || page.Width != want.w || page.Height != want.h || page.EndFrac != float64(i+1)/4 {
			t.Fatalf("page %+v", page)
		}
		got, typ, err := ComicPageImage(t.Context(), source, i)
		if err != nil || typ != want.mime || !bytes.Equal(got, want.data) {
			t.Fatalf("page %d: %s %v", i, typ, err)
		}
	}
	if _, _, err := ComicPageImage(t.Context(), source, 4); !errors.Is(err, ErrPageNotFound) {
		t.Fatalf("out of bounds: %v", err)
	}
	var events []ContentSearchEvent
	err = engine.SearchContent(t.Context(), book, file, "Book", func(event ContentSearchEvent) error {
		events = append(events, event)
		return nil
	})
	if err != nil || len(events) != 1 || events[0].Type != "done" || events[0].HasText || *events[0].Total != 0 {
		t.Fatalf("unexpected search result %+v %v", events, err)
	}
}
