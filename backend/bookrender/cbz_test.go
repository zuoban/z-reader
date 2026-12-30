package bookrender

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"hash/crc32"
	"image"
	"image/color"
	"image/gif"
	"image/jpeg"
	"image/png"
	"math/rand/v2"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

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

func testComicWithMethod(tb testing.TB, method uint16, entries ...comicEntry) []byte {
	tb.Helper()
	var buf bytes.Buffer
	w := zip.NewWriter(&buf)
	for _, entry := range entries {
		header := zip.FileHeader{Name: entry.name, Method: method}
		f, err := w.CreateHeader(&header)
		if err != nil {
			tb.Fatal(err)
		}
		if _, err := f.Write(entry.data); err != nil {
			tb.Fatal(err)
		}
	}
	if err := w.Close(); err != nil {
		tb.Fatal(err)
	}
	return buf.Bytes()
}

func testComicNoDataDescriptor(tb testing.TB, entries ...comicEntry) []byte {
	tb.Helper()
	var buf bytes.Buffer
	w := zip.NewWriter(&buf)
	for _, entry := range entries {
		header := zip.FileHeader{
			Name:               entry.name,
			Method:             zip.Store,
			CRC32:              crc32.ChecksumIEEE(entry.data),
			CompressedSize64:   uint64(len(entry.data)),
			UncompressedSize64: uint64(len(entry.data)),
		}
		f, err := w.CreateRaw(&header)
		if err != nil {
			tb.Fatal(err)
		}
		if _, err := f.Write(entry.data); err != nil {
			tb.Fatal(err)
		}
	}
	if err := w.Close(); err != nil {
		tb.Fatal(err)
	}
	return buf.Bytes()
}

func testPNGBytes(tb testing.TB, w, h int, shade uint8) []byte {
	tb.Helper()
	img := image.NewGray(image.Rect(0, 0, w, h))
	for i := range img.Pix {
		img.Pix[i] = shade
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		tb.Fatal(err)
	}
	return buf.Bytes()
}

func testJPEGBytes(tb testing.TB, w, h int, seed uint64) []byte {
	tb.Helper()
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	rng := rand.New(rand.NewPCG(seed, seed^0x9e3779b97f4a7c15))
	for y := range h {
		for x := range w {
			img.SetRGBA(x, y, color.RGBA{
				R: uint8((x*7 + y*3 + int(rng.Uint32()&31)) & 0xff),
				G: uint8((x*5 + y*11 + int(rng.Uint32()&31)) & 0xff),
				B: uint8((x*13 + y*2 + int(rng.Uint32()&31)) & 0xff),
				A: 255,
			})
		}
	}
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: 80}); err != nil {
		tb.Fatal(err)
	}
	return buf.Bytes()
}

func writeTempCBZ(tb testing.TB, dir, name string, raw []byte) string {
	tb.Helper()
	p := filepath.Join(dir, name)
	if err := os.WriteFile(p, raw, 0o600); err != nil {
		tb.Fatal(err)
	}
	return p
}

func comicSourceForPath(path string) PDFPageSource {
	return PDFPageSource{
		Open: func() (*os.File, error) {
			return os.Open(path)
		},
	}
}

func comicPageImageUncached(ctx context.Context, source PDFPageSource, index int) ([]byte, string, error) {
	file, err := source.openVerified(ctx)
	if err != nil {
		return nil, "", err
	}
	defer file.Close()
	comic, err := openStoredComic(file)
	if err != nil {
		return nil, "", err
	}
	return comic.page(index)
}

func TestCBZCacheReuseAndManifestWarming(t *testing.T) {
	p0 := testJPEGBytes(t, 16, 16, 1)
	p1 := testPNGBytes(t, 10, 12, 42)
	var p2Buf bytes.Buffer
	if err := gif.Encode(&p2Buf, image.NewGray(image.Rect(0, 0, 8, 9)), nil); err != nil {
		t.Fatal(err)
	}
	p2 := p2Buf.Bytes()
	p3, err := base64.StdEncoding.DecodeString("UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA")
	if err != nil {
		t.Fatal(err)
	}

	entries := []comicEntry{
		{"ch10/page1.gif", p2},
		{"ch2/page10.png", p1},
		{"ch2/page2.JPG", p0},
		{"ch99/page1.webp", p3},
	}
	want := []struct {
		mime string
		data []byte
	}{
		{"image/jpeg", p0},
		{"image/png", p1},
		{"image/gif", p2},
		{"image/webp", p3},
	}

	for _, tc := range []struct {
		name string
		raw  []byte
	}{
		{"Store", testComicWithMethod(t, zip.Store, entries...)},
		{"Deflate", testComicWithMethod(t, zip.Deflate, entries...)},
		{"StoreNoDescriptor", testComicNoDataDescriptor(t, entries...)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path := writeTempCBZ(t, t.TempDir(), "comic.cbz", tc.raw)
			cache := newComicIndexCache(4, 1<<20)
			source := comicSourceForPath(path)

			for i, w := range want {
				got, mime, err := cache.pageImage(t.Context(), source, i)
				if err != nil || mime != w.mime || !bytes.Equal(got, w.data) {
					t.Fatalf("page %d: mime=%q err=%v match=%v", i, mime, err, bytes.Equal(got, w.data))
				}
			}
			if _, _, err := cache.pageImage(t.Context(), source, -1); !errors.Is(err, ErrPageNotFound) {
				t.Fatalf("negative page index: %v", err)
			}
			if _, _, err := cache.pageImage(t.Context(), source, len(want)); !errors.Is(err, ErrPageNotFound) {
				t.Fatalf("out-of-bounds page index: %v", err)
			}
			if loads := cache.loads.Load(); loads != 1 {
				t.Fatalf("expected exactly 1 directory load across all page turns, got %d", loads)
			}
		})
	}

	// Verify Engine.GetManifest warms defaultComicIndexCache and Engine.PurgeBook evicts it.
	path := writeTempCBZ(t, t.TempDir(), "manifest.cbz", testComicWithMethod(t, zip.Deflate, entries...))
	file, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		t.Fatal(err)
	}
	engine := NewEngine(t.TempDir(), 4<<20)
	defer engine.Close()
	book := &models.Book{ID: "cbz-warm-test", Format: "cbz", Title: "Warm"}

	manifest, err := engine.GetManifest(book, file)
	if err != nil || len(manifest.Sections) != len(want) {
		t.Fatalf("GetManifest: %+v err=%v", manifest, err)
	}
	if defaultComicIndexCache.get(info) == nil {
		t.Fatal("expected GetManifest to warm defaultComicIndexCache")
	}
	loadsBefore := defaultComicIndexCache.loads.Load()
	got, mime, err := ComicPageImage(t.Context(), comicSourceForPath(path), 1)
	if err != nil || mime != want[1].mime || !bytes.Equal(got, want[1].data) {
		t.Fatalf("ComicPageImage after manifest warm: mime=%q err=%v", mime, err)
	}
	if defaultComicIndexCache.loads.Load() != loadsBefore {
		t.Fatal("expected ComicPageImage to hit cache warmed by GetManifest")
	}
	if err := engine.PurgeBook(book.ID); err != nil {
		t.Fatal(err)
	}
	if defaultComicIndexCache.get(info) != nil {
		t.Fatal("expected PurgeBook to evict cached CBZ directory")
	}
}

func TestCBZCacheConcurrentReads(t *testing.T) {
	const pageCount = 24
	pages := make([][]byte, pageCount)
	entries := make([]comicEntry, pageCount)
	for i := range pageCount {
		pages[i] = testPNGBytes(t, 8+i%5, 8+i%7, uint8(i*9+1))
		entries[i] = comicEntry{fmt.Sprintf("page_%03d.png", i+1), pages[i]}
	}

	dir := t.TempDir()
	storePath := writeTempCBZ(t, dir, "store.cbz", testComicWithMethod(t, zip.Store, entries...))
	deflatePath := writeTempCBZ(t, dir, "deflate.cbz", testComicWithMethod(t, zip.Deflate, entries...))

	// 1. Concurrent cold reads on the same CBZ should coalesce cleanly under -race.
	for _, tc := range []struct {
		name string
		path string
	}{
		{"Store", storePath},
		{"Deflate", deflatePath},
	} {
		t.Run("Coalesce_"+tc.name, func(t *testing.T) {
			cache := newComicIndexCache(4, 1<<20)
			source := comicSourceForPath(tc.path)
			const workers = 24
			start := make(chan struct{})
			var wg sync.WaitGroup
			errCh := make(chan error, workers)
			for w := range workers {
				wg.Add(1)
				go func(worker int) {
					defer wg.Done()
					<-start
					for round := range 4 {
						idx := (worker + round*7) % pageCount
						got, mime, err := cache.pageImage(t.Context(), source, idx)
						if err != nil {
							errCh <- fmt.Errorf("worker %d page %d: %w", worker, idx, err)
							return
						}
						if mime != "image/png" || !bytes.Equal(got, pages[idx]) {
							errCh <- fmt.Errorf("worker %d page %d: content mismatch", worker, idx)
							return
						}
					}
				}(w)
			}
			close(start)
			wg.Wait()
			close(errCh)
			for err := range errCh {
				t.Fatal(err)
			}
			if loads := cache.loads.Load(); loads != 1 {
				t.Fatalf("expected coalesced single directory load, got %d", loads)
			}
		})
	}

	// 2. Concurrent reads across more distinct CBZs than cache capacity trigger eviction under -race.
	t.Run("ConcurrentEviction", func(t *testing.T) {
		const archiveCount = 8
		paths := make([]string, archiveCount)
		expected := make([][]byte, archiveCount)
		for i := range archiveCount {
			img := testPNGBytes(t, 10+i, 12+i, uint8(i*23+5))
			expected[i] = img
			method := uint16(zip.Store)
			if i%2 == 1 {
				method = zip.Deflate
			}
			paths[i] = writeTempCBZ(t, dir, fmt.Sprintf("vol-%d.cbz", i),
				testComicWithMethod(t, method, comicEntry{"1.png", img}))
		}
		cache := newComicIndexCache(3, 1<<20)
		var wg sync.WaitGroup
		errCh := make(chan error, 32)
		for w := range 32 {
			wg.Add(1)
			go func(worker int) {
				defer wg.Done()
				for step := range 16 {
					vol := (worker + step) % archiveCount
					got, mime, err := cache.pageImage(t.Context(), comicSourceForPath(paths[vol]), 0)
					if err != nil {
						errCh <- err
						return
					}
					if mime != "image/png" || !bytes.Equal(got, expected[vol]) {
						errCh <- fmt.Errorf("volume %d mismatch", vol)
						return
					}
				}
			}(w)
		}
		wg.Wait()
		close(errCh)
		for err := range errCh {
			t.Fatal(err)
		}
		n, totalBytes := cache.stats()
		if n > 3 || totalBytes > 1<<20 {
			t.Fatalf("cache exceeded bounds: entries=%d bytes=%d", n, totalBytes)
		}
	})
}

func TestCBZCacheEvictionAndBounds(t *testing.T) {
	dir := t.TempDir()
	makeVol := func(name string, pageCount int, shade uint8) (string, []byte) {
		img := testPNGBytes(t, 8, 8, shade)
		entries := make([]comicEntry, pageCount)
		for i := range pageCount {
			entries[i] = comicEntry{fmt.Sprintf("p%03d.png", i), img}
		}
		return writeTempCBZ(t, dir, name, testComicWithMethod(t, zip.Store, entries...)), img
	}

	// Entry-count LRU bound.
	pathA, imgA := makeVol("a.cbz", 2, 10)
	pathB, imgB := makeVol("b.cbz", 2, 20)
	pathC, imgC := makeVol("c.cbz", 2, 30)

	cache := newComicIndexCache(2, 1<<20)
	checkRead := func(p string, want []byte) {
		t.Helper()
		got, mime, err := cache.pageImage(t.Context(), comicSourceForPath(p), 0)
		if err != nil || mime != "image/png" || !bytes.Equal(got, want) {
			t.Fatalf("read %s: mime=%q err=%v", p, mime, err)
		}
	}

	checkRead(pathA, imgA) // loads=1, LRU: [A]
	checkRead(pathB, imgB) // loads=2, LRU: [B, A]
	checkRead(pathA, imgA) // hit (loads=2), LRU: [A, B]
	checkRead(pathC, imgC) // loads=3, evicts B -> LRU: [C, A]
	if n, _ := cache.stats(); n != 2 {
		t.Fatalf("expected 2 entries, got %d", n)
	}
	checkRead(pathA, imgA) // A must still be cached (loads=3)
	if loads := cache.loads.Load(); loads != 3 {
		t.Fatalf("expected A to remain cached (loads=3), got %d", loads)
	}
	checkRead(pathB, imgB) // B was evicted -> must reload (loads=4)
	if loads := cache.loads.Load(); loads != 4 {
		t.Fatalf("expected B reload after eviction (loads=4), got %d", loads)
	}

	// Byte-budget LRU bound.
	big1, imgBig1 := makeVol("big1.cbz", 40, 40)
	big2, imgBig2 := makeVol("big2.cbz", 40, 50)
	oneEntryBytes := estimateComicIndexBytes(make([]comicPageEntry, 40))
	byteBoundCache := newComicIndexCache(16, oneEntryBytes+64)
	if got, _, err := byteBoundCache.pageImage(t.Context(), comicSourceForPath(big1), 0); err != nil || !bytes.Equal(got, imgBig1) {
		t.Fatalf("big1: %v", err)
	}
	if got, _, err := byteBoundCache.pageImage(t.Context(), comicSourceForPath(big2), 0); err != nil || !bytes.Equal(got, imgBig2) {
		t.Fatalf("big2: %v", err)
	}
	if n, totalBytes := byteBoundCache.stats(); n != 1 || totalBytes > oneEntryBytes+64 {
		t.Fatalf("byte budget violated: entries=%d bytes=%d max=%d", n, totalBytes, oneEntryBytes+64)
	}

	// Oversized single entry still serves the page without exceeding budget.
	tinyCache := newComicIndexCache(16, oneEntryBytes-1)
	if got, _, err := tinyCache.pageImage(t.Context(), comicSourceForPath(big1), 0); err != nil || !bytes.Equal(got, imgBig1) {
		t.Fatalf("oversized single index read failed: %v", err)
	}
	if n, totalBytes := tinyCache.stats(); n != 0 || totalBytes != 0 {
		t.Fatalf("expected oversized index not to be stored, got entries=%d bytes=%d", n, totalBytes)
	}
}

func TestCBZCacheFileReplacementVersionIsolation(t *testing.T) {
	t.Run("AtomicRenameSameSizeAndMtime", func(t *testing.T) {
		dir := t.TempDir()
		path := filepath.Join(dir, "comic.cbz")
		// Build two different CBZs with the exact same uncompressed/compressed byte length.
		v1Img := testPNGBytes(t, 12, 12, 11)
		v2Img := testPNGBytes(t, 12, 12, 22)
		if len(v1Img) != len(v2Img) {
			t.Fatalf("expected identical PNG sizes for solid images, got %d vs %d", len(v1Img), len(v2Img))
		}
		raw1 := testComicWithMethod(t, zip.Store, comicEntry{"1.png", v1Img})
		raw2 := testComicWithMethod(t, zip.Store, comicEntry{"1.png", v2Img})
		if len(raw1) != len(raw2) {
			t.Fatalf("expected identical CBZ sizes, got %d vs %d", len(raw1), len(raw2))
		}
		if err := os.WriteFile(path, raw1, 0o600); err != nil {
			t.Fatal(err)
		}
		fixedTime := time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)
		if err := os.Chtimes(path, fixedTime, fixedTime); err != nil {
			t.Fatal(err)
		}

		cache := newComicIndexCache(4, 1<<20)
		source := comicSourceForPath(path)
		got1, _, err := cache.pageImage(t.Context(), source, 0)
		if err != nil || !bytes.Equal(got1, v1Img) {
			t.Fatalf("v1 read failed: %v", err)
		}

		// Atomically replace with v2 having the exact same size and mtime (different inode).
		tmpPath := filepath.Join(dir, "comic.cbz.tmp")
		if err := os.WriteFile(tmpPath, raw2, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(tmpPath, fixedTime, fixedTime); err != nil {
			t.Fatal(err)
		}
		if err := os.Rename(tmpPath, path); err != nil {
			t.Fatal(err)
		}

		got2, _, err := cache.pageImage(t.Context(), source, 0)
		if err != nil || !bytes.Equal(got2, v2Img) {
			t.Fatalf("v2 read after atomic rename failed or returned stale data: err=%v stale=%v", err, bytes.Equal(got2, v1Img))
		}
		if loads := cache.loads.Load(); loads != 2 {
			t.Fatalf("expected reload after atomic replace (loads=2), got %d", loads)
		}
	})

	t.Run("InPlaceOverwrite", func(t *testing.T) {
		dir := t.TempDir()
		path := filepath.Join(dir, "comic.cbz")
		v1Img := testPNGBytes(t, 8, 8, 33)
		v2Page0 := testPNGBytes(t, 14, 10, 44)
		v2Page1 := testPNGBytes(t, 16, 12, 55)

		if err := os.WriteFile(path, testComicWithMethod(t, zip.Store, comicEntry{"1.png", v1Img}), 0o600); err != nil {
			t.Fatal(err)
		}
		cache := newComicIndexCache(4, 1<<20)
		source := comicSourceForPath(path)

		got1, _, err := cache.pageImage(t.Context(), source, 0)
		if err != nil || !bytes.Equal(got1, v1Img) {
			t.Fatalf("v1 read failed: %v", err)
		}

		raw2 := testComicWithMethod(t, zip.Deflate, comicEntry{"1.png", v2Page0}, comicEntry{"2.png", v2Page1})
		if err := os.WriteFile(path, raw2, 0o600); err != nil {
			t.Fatal(err)
		}

		got2, _, err := cache.pageImage(t.Context(), source, 1)
		if err != nil || !bytes.Equal(got2, v2Page1) {
			t.Fatalf("v2 page 1 after in-place overwrite failed: %v", err)
		}
		if loads := cache.loads.Load(); loads != 2 {
			t.Fatalf("expected reload after overwrite (loads=2), got %d", loads)
		}
		if n, _ := cache.stats(); n != 1 {
			t.Fatalf("expected in-place overwrite to replace stale inode entry (entries=1), got %d", n)
		}
	})

	t.Run("StaleSourceInfoRejected", func(t *testing.T) {
		dir := t.TempDir()
		path := filepath.Join(dir, "comic.cbz")
		v1Img := testPNGBytes(t, 8, 8, 66)
		v2Img := testPNGBytes(t, 9, 9, 77)
		if err := os.WriteFile(path, testComicWithMethod(t, zip.Store, comicEntry{"1.png", v1Img}), 0o600); err != nil {
			t.Fatal(err)
		}
		staleSource := testPDFPageSource(t, path)
		cache := newComicIndexCache(4, 1<<20)
		if _, _, err := cache.pageImage(t.Context(), staleSource, 0); err != nil {
			t.Fatalf("initial read: %v", err)
		}

		tmpPath := filepath.Join(dir, "comic.cbz.new")
		if err := os.WriteFile(tmpPath, testComicWithMethod(t, zip.Store, comicEntry{"1.png", v2Img}), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Rename(tmpPath, path); err != nil {
			t.Fatal(err)
		}
		if _, _, err := cache.pageImage(t.Context(), staleSource, 0); err == nil {
			t.Fatal("expected stale PDFPageSource.Info to be rejected after file replacement")
		}
	})
}

func TestCBZCacheCorruptedCRCOnFastPath(t *testing.T) {
	p0 := testPNGBytes(t, 8, 8, 12)
	p1 := testPNGBytes(t, 12, 10, 88)

	t.Run("StoreCorruptedPayloadWhileCached", func(t *testing.T) {
		raw := testComicWithMethod(t, zip.Store, comicEntry{"1.png", p0}, comicEntry{"2.png", p1})
		path := writeTempCBZ(t, t.TempDir(), "corrupt-store.cbz", raw)
		origInfo, err := os.Stat(path)
		if err != nil {
			t.Fatal(err)
		}

		cache := newComicIndexCache(4, 1<<20)
		source := comicSourceForPath(path)

		// Warm cache with valid page 0.
		if got, _, err := cache.pageImage(t.Context(), source, 0); err != nil || !bytes.Equal(got, p0) {
			t.Fatalf("warm page 0: %v", err)
		}

		// Flip a payload byte inside page 1 on disk while preserving size and mtime
		// so page 1 is guaranteed to hit the cached directory fast path.
		mutated := bytes.Clone(raw)
		pos := bytes.Index(mutated, p1)
		if pos < 0 {
			t.Fatal("page 1 bytes not found in store archive")
		}
		mutated[pos+len(p1)-1] ^= 0xff
		if err := os.WriteFile(path, mutated, 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(path, origInfo.ModTime(), origInfo.ModTime()); err != nil {
			t.Fatal(err)
		}

		_, _, err = cache.pageImage(t.Context(), source, 1)
		if !errors.Is(err, zip.ErrChecksum) {
			t.Fatalf("expected zip.ErrChecksum on corrupted cached Store page, got %v", err)
		}
		if loads := cache.loads.Load(); loads != 1 {
			t.Fatalf("expected cached fast path (loads=1), got %d", loads)
		}
	})

	t.Run("StoreNoDescriptorCorruptedCRC", func(t *testing.T) {
		raw := testComicNoDataDescriptor(t, comicEntry{"1.png", p0}, comicEntry{"2.png", p1})
		pos := bytes.Index(raw, p1)
		if pos < 0 {
			t.Fatal("page 1 bytes not found")
		}
		raw[pos+len(p1)-1] ^= 1
		path := writeTempCBZ(t, t.TempDir(), "corrupt-nodesc.cbz", raw)

		cache := newComicIndexCache(4, 1<<20)
		source := comicSourceForPath(path)
		if got, _, err := cache.pageImage(t.Context(), source, 0); err != nil || !bytes.Equal(got, p0) {
			t.Fatalf("page 0: %v", err)
		}
		if _, _, err := cache.pageImage(t.Context(), source, 1); !errors.Is(err, zip.ErrChecksum) {
			t.Fatalf("expected zip.ErrChecksum, got %v", err)
		}
		if loads := cache.loads.Load(); loads != 1 {
			t.Fatalf("expected cached fast path (loads=1), got %d", loads)
		}
	})

	t.Run("DeflateCorruptedCRCOnFastPath", func(t *testing.T) {
		// Create a valid deflated CBZ, then tamper with page 1's stored CRC32 in both the
		// central directory and data descriptor so decompression succeeds and ONLY IEEE CRC32
		// verification on the decompressed page bytes can detect the corruption.
		raw := testComicWithMethod(t, zip.Deflate, comicEntry{"1.png", p0}, comicEntry{"2.png", p1})
		origCRC := crc32.ChecksumIEEE(p1)
		badCRC := origCRC ^ 1

		zr, err := zip.NewReader(bytes.NewReader(raw), int64(len(raw)))
		if err != nil {
			t.Fatal(err)
		}
		page1File := zr.File[1]
		dataOff, err := page1File.DataOffset()
		if err != nil {
			t.Fatal(err)
		}
		descOff := dataOff + int64(page1File.CompressedSize64)
		if binary.LittleEndian.Uint32(raw[descOff:descOff+4]) == zipDataDescriptorSignature {
			binary.LittleEndian.PutUint32(raw[descOff+4:descOff+8], badCRC)
		} else {
			binary.LittleEndian.PutUint32(raw[descOff:descOff+4], badCRC)
		}
		// Patch second central directory header's CRC32 (offset +16 inside PK\x01\x02 entry).
		firstCD := bytes.Index(raw, []byte("PK\x01\x02"))
		secondCD := firstCD + 4 + bytes.Index(raw[firstCD+4:], []byte("PK\x01\x02"))
		if binary.LittleEndian.Uint32(raw[secondCD+16:secondCD+20]) != origCRC {
			t.Fatalf("unexpected central directory CRC layout")
		}
		binary.LittleEndian.PutUint32(raw[secondCD+16:secondCD+20], badCRC)

		path := writeTempCBZ(t, t.TempDir(), "corrupt-deflate.cbz", raw)
		cache := newComicIndexCache(4, 1<<20)
		source := comicSourceForPath(path)

		if got, _, err := cache.pageImage(t.Context(), source, 0); err != nil || !bytes.Equal(got, p0) {
			t.Fatalf("page 0: %v", err)
		}
		if _, _, err := cache.pageImage(t.Context(), source, 1); !errors.Is(err, zip.ErrChecksum) {
			t.Fatalf("expected zip.ErrChecksum on cached Deflate page, got %v", err)
		}
		if loads := cache.loads.Load(); loads != 1 {
			t.Fatalf("expected cached fast path (loads=1), got %d", loads)
		}
	})

	t.Run("StoreCorruptedDataDescriptorOnFastPath", func(t *testing.T) {
		raw := testComicWithMethod(t, zip.Store, comicEntry{"1.png", p0}, comicEntry{"2.png", p1})
		zr, err := zip.NewReader(bytes.NewReader(raw), int64(len(raw)))
		if err != nil {
			t.Fatal(err)
		}
		page1File := zr.File[1]
		dataOff, err := page1File.DataOffset()
		if err != nil {
			t.Fatal(err)
		}
		descOff := dataOff + int64(page1File.CompressedSize64)
		if binary.LittleEndian.Uint32(raw[descOff:descOff+4]) == zipDataDescriptorSignature {
			raw[descOff+4] ^= 1
		} else {
			raw[descOff] ^= 1
		}
		path := writeTempCBZ(t, t.TempDir(), "corrupt-desc.cbz", raw)
		cache := newComicIndexCache(4, 1<<20)
		source := comicSourceForPath(path)
		if got, _, err := cache.pageImage(t.Context(), source, 0); err != nil || !bytes.Equal(got, p0) {
			t.Fatalf("page 0: %v", err)
		}
		if _, _, err := cache.pageImage(t.Context(), source, 1); !errors.Is(err, zip.ErrChecksum) {
			t.Fatalf("expected zip.ErrChecksum for corrupted data descriptor, got %v", err)
		}
		if loads := cache.loads.Load(); loads != 1 {
			t.Fatalf("expected cached fast path (loads=1), got %d", loads)
		}
	})

	t.Run("DeflateDeclaredSizeTooSmallOnFastPath", func(t *testing.T) {
		raw := testComicWithMethod(t, zip.Deflate, comicEntry{"1.png", p0}, comicEntry{"2.png", p1})
		firstCD := bytes.Index(raw, []byte("PK\x01\x02"))
		secondCD := firstCD + 4 + bytes.Index(raw[firstCD+4:], []byte("PK\x01\x02"))
		// Shrink declared uncompressed size by 1 byte so actual stream expands to want+1 bytes.
		binary.LittleEndian.PutUint32(raw[secondCD+24:secondCD+28], uint32(len(p1)-1))
		path := writeTempCBZ(t, t.TempDir(), "overlong-deflate.cbz", raw)
		cache := newComicIndexCache(4, 1<<20)
		source := comicSourceForPath(path)
		if got, _, err := cache.pageImage(t.Context(), source, 0); err != nil || !bytes.Equal(got, p0) {
			t.Fatalf("page 0: %v", err)
		}
		if _, _, err := cache.pageImage(t.Context(), source, 1); !errors.Is(err, zip.ErrFormat) {
			t.Fatalf("expected zip.ErrFormat when deflate stream exceeds declared size, got %v", err)
		}
		if loads := cache.loads.Load(); loads != 1 {
			t.Fatalf("expected cached fast path (loads=1), got %d", loads)
		}
	})

	t.Run("InvalidDimensionsAndCorruptLocalHeaderOnFastPath", func(t *testing.T) {
		bigGIF := []byte("GIF89a\x00\x00\x00\x00\x00\x00\x00")
		binary.LittleEndian.PutUint16(bigGIF[6:], 65535)
		binary.LittleEndian.PutUint16(bigGIF[8:], 1)
		raw := testComicWithMethod(t, zip.Store, comicEntry{"1.png", p0}, comicEntry{"2.gif", bigGIF})
		path := writeTempCBZ(t, t.TempDir(), "bigdim.cbz", raw)

		cache := newComicIndexCache(4, 1<<20)
		source := comicSourceForPath(path)
		if got, _, err := cache.pageImage(t.Context(), source, 0); err != nil || !bytes.Equal(got, p0) {
			t.Fatalf("page 0: %v", err)
		}
		if _, _, err := cache.pageImage(t.Context(), source, 1); err == nil {
			t.Fatal("expected oversized dimensions on cached page 1 to fail")
		}

		// Corrupt page 1's local header signature while keeping page 0 valid.
		raw2 := testComicWithMethod(t, zip.Store, comicEntry{"1.png", p0}, comicEntry{"2.png", p1})
		secondLFH := 4 + bytes.Index(raw2[4:], []byte("PK\x03\x04"))
		raw2[secondLFH] = 'X'
		path2 := writeTempCBZ(t, t.TempDir(), "badlfh.cbz", raw2)
		source2 := comicSourceForPath(path2)
		if got, _, err := cache.pageImage(t.Context(), source2, 0); err != nil || !bytes.Equal(got, p0) {
			t.Fatalf("page 0 should still succeed when page 1 local header is corrupt: %v", err)
		}
		if _, _, err := cache.pageImage(t.Context(), source2, 1); !errors.Is(err, zip.ErrFormat) {
			t.Fatalf("expected zip.ErrFormat on corrupt local header, got %v", err)
		}
	})
}

func TestCBZCacheContextCancellation(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	var opens atomic.Int32
	source := PDFPageSource{
		Open: func() (*os.File, error) {
			opens.Add(1)
			return nil, errors.New("should not open on canceled context")
		},
	}
	cache := newComicIndexCache(4, 1<<20)
	if _, _, err := cache.pageImage(ctx, source, 0); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled, got %v", err)
	}
	if opens.Load() != 0 {
		t.Fatalf("expected 0 open calls on canceled context, got %d", opens.Load())
	}
}

func BenchmarkComicPageTurn(b *testing.B) {
	// Realistic JPEG page image (~15-20 KiB) so CRC32 + image.DecodeConfig + file I/O run realistically.
	pageData := testJPEGBytes(b, 320, 480, 42)
	for _, method := range []struct {
		name string
		code uint16
	}{
		{"Store", zip.Store},
		{"Deflate", zip.Deflate},
	} {
		for _, pageCount := range []int{50, 300} {
			b.Run(fmt.Sprintf("%s/%dPages", method.name, pageCount), func(b *testing.B) {
				entries := make([]comicEntry, pageCount)
				for i := range pageCount {
					entries[i] = comicEntry{
						name: fmt.Sprintf("vol%02d/page_%03d.jpg", i/20+1, i+1),
						data: pageData,
					}
				}
				raw := testComicWithMethod(b, method.code, entries...)
				path := writeTempCBZ(b, b.TempDir(), "bench.cbz", raw)
				source := comicSourceForPath(path)
				ctx := context.Background()

				b.Run("OldUncached", func(b *testing.B) {
					b.ReportAllocs()
					i := 0
					for b.Loop() {
						got, mime, err := comicPageImageUncached(ctx, source, i%pageCount)
						if err != nil || mime != "image/jpeg" || len(got) != len(pageData) {
							b.Fatalf("uncached page %d: mime=%q len=%d err=%v", i%pageCount, mime, len(got), err)
						}
						i++
					}
				})

				b.Run("NewCached", func(b *testing.B) {
					cache := newComicIndexCache(maxMemoizedComicArchives, maxMemoizedComicBytes)
					// Warm the directory cache once (matching page 1..N after opening page 0 / manifest).
					if _, _, err := cache.pageImage(ctx, source, 0); err != nil {
						b.Fatal(err)
					}
					b.ResetTimer()
					b.ReportAllocs()
					i := 0
					for b.Loop() {
						got, mime, err := cache.pageImage(ctx, source, i%pageCount)
						if err != nil || mime != "image/jpeg" || len(got) != len(pageData) {
							b.Fatalf("cached page %d: mime=%q len=%d err=%v", i%pageCount, mime, len(got), err)
						}
						i++
					}
				})

				b.Run("NewColdOpen", func(b *testing.B) {
					b.ReportAllocs()
					for b.Loop() {
						cache := newComicIndexCache(maxMemoizedComicArchives, maxMemoizedComicBytes)
						got, mime, err := cache.pageImage(ctx, source, 0)
						if err != nil || mime != "image/jpeg" || len(got) != len(pageData) {
							b.Fatalf("cold page 0: mime=%q len=%d err=%v", mime, len(got), err)
						}
					}
				})
			})
		}
	}
}

func TestComicIndexCacheInstanceIsolationAndPurgeBook(t *testing.T) {
	dir := t.TempDir()
	imgA0 := testJPEGBytes(t, 12, 16, 101)
	imgA1 := testPNGBytes(t, 14, 18, 77)
	imgB0 := testPNGBytes(t, 20, 24, 33)

	// Store page 10 before page 2 so archive byte offsets differ from natural page order.
	pathA := writeTempCBZ(t, dir, "book-a.cbz", testComicWithMethod(t, zip.Deflate,
		comicEntry{"vol2/page10.png", imgA1},
		comicEntry{"vol2/page2.jpg", imgA0},
	))
	pathB := writeTempCBZ(t, dir, "book-b.cbz", testComicWithMethod(t, zip.Store,
		comicEntry{"01.png", imgB0},
	))

	cache1 := newDefaultComicIndexCache()
	cache2 := newDefaultComicIndexCache()

	// Build manifest with cache1 (exercises offset-ordered cold-open scan and bookID tagging).
	fileA, err := os.Open(pathA)
	if err != nil {
		t.Fatal(err)
	}
	infoA, err := fileA.Stat()
	if err != nil {
		_ = fileA.Close()
		t.Fatal(err)
	}
	bookA := &models.Book{ID: "comic-a", Format: "cbz", Title: "Comic A", Author: "Author A"}
	manifestA, err := cache1.buildManifest(t.Context(), bookA, fileA, infoA)
	_ = fileA.Close()
	if err != nil {
		t.Fatalf("buildManifest(comic-a): %v", err)
	}
	if len(manifestA.Sections) != 2 ||
		manifestA.Sections[0].Width != 12 || manifestA.Sections[0].Height != 16 ||
		manifestA.Sections[1].Width != 14 || manifestA.Sections[1].Height != 18 {
		t.Fatalf("unexpected offset-ordered manifest sections: %+v", manifestA.Sections)
	}
	if cache1.get(infoA) == nil {
		t.Fatal("expected cache1 to hold comic-a index")
	}
	if cache2.get(infoA) != nil {
		t.Fatal("cache2 must remain isolated from cache1")
	}

	// Populate comic-b in cache1 and comic-a in cache2 via pageImageForBook.
	gotB, mimeB, err := cache1.pageImageForBook(t.Context(), "comic-b", comicSourceForPath(pathB), 0)
	if err != nil || mimeB != "image/png" || !bytes.Equal(gotB, imgB0) {
		t.Fatalf("cache1 pageImageForBook(comic-b): mime=%q err=%v", mimeB, err)
	}
	gotA, mimeA, err := cache2.pageImageForBook(t.Context(), "comic-a", comicSourceForPath(pathA), 0)
	if err != nil || mimeA != "image/jpeg" || !bytes.Equal(gotA, imgA0) {
		t.Fatalf("cache2 pageImageForBook(comic-a): mime=%q err=%v", mimeA, err)
	}

	// Purging comic-a in cache1 must spare comic-b in cache1 and comic-a in cache2.
	cache1.purgeBook("comic-a")
	if cache1.get(infoA) != nil {
		t.Fatal("expected comic-a to be evicted from cache1")
	}
	if cache2.get(infoA) == nil {
		t.Fatal("purging cache1 must not affect cache2")
	}
	loadsBeforeB := cache1.loads.Load()
	if got, _, err := cache1.pageImageForBook(t.Context(), "comic-b", comicSourceForPath(pathB), 0); err != nil || !bytes.Equal(got, imgB0) {
		t.Fatalf("comic-b read after purging comic-a failed: %v", err)
	}
	if cache1.loads.Load() != loadsBeforeB {
		t.Fatal("expected comic-b to hit cache1 without reload after purging comic-a")
	}

	// purgeAll clears cache1 without touching cache2.
	cache1.purgeAll()
	if n, total := cache1.stats(); n != 0 || total != 0 {
		t.Fatalf("cache1 not empty after purgeAll: entries=%d bytes=%d", n, total)
	}
	if cache2.get(infoA) == nil {
		t.Fatal("cache1.purgeAll must not affect cache2")
	}

	// Negative page index fails fast without opening or loading.
	var opens atomic.Int32
	if _, _, err := cache1.pageImageForBook(t.Context(), "comic-a", PDFPageSource{
		Open: func() (*os.File, error) {
			opens.Add(1)
			return os.Open(pathA)
		},
	}, -1); !errors.Is(err, ErrPageNotFound) {
		t.Fatalf("expected ErrPageNotFound for negative page index, got %v", err)
	}
	if opens.Load() != 0 {
		t.Fatalf("expected 0 opens for negative index, got %d", opens.Load())
	}

	// Canceled context fails cleanly in buildComicManifestWithCache.
	canceledCtx, cancel := context.WithCancel(t.Context())
	cancel()
	fileA2, err := os.Open(pathA)
	if err != nil {
		t.Fatal(err)
	}
	defer fileA2.Close()
	if _, err := buildComicManifestWithCache(canceledCtx, cache1, bookA, fileA2, infoA); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled from buildComicManifestWithCache, got %v", err)
	}
}

func TestCBZPageCacheFilenameAndValidation(t *testing.T) {
	filenameCases := []struct {
		pageIdx int
		width   int
		ext     string
		want    string
	}{
		{0, 0, "jpg", "cbz-p0.jpg"},
		{0, 0, "jpeg", "cbz-p0.jpg"},
		{3, 0, ".PNG", "cbz-p3.png"},
		{7, 0, "gif", "cbz-p7.gif"},
		{9, 0, "webp", "cbz-p9.webp"},
		{2, 0, "", "cbz-p2.img"},
		{2, 0, "img", "cbz-p2.img"},
		{5, 1200, "jpg", "cbz-p5-w1200.jpg"},
		{-1, 0, "jpg", ""},
		{0, 0, "../evil", ""},
		{0, 0, "svg", ""},
		{0, 0, "html", ""},
	}
	for _, tc := range filenameCases {
		if got := cbzPageCacheFilename(tc.pageIdx, tc.width, tc.ext); got != tc.want {
			t.Errorf("cbzPageCacheFilename(%d, %d, %q) = %q, want %q", tc.pageIdx, tc.width, tc.ext, got, tc.want)
		}
	}

	nameCases := []struct {
		index int
		mime  string
		want  string
	}{
		{0, "image/jpeg", "cbz-p0.jpg"},
		{1, "image/png", "cbz-p1.png"},
		{2, "image/gif", "cbz-p2.gif"},
		{3, "image/webp", "cbz-p3.webp"},
		{4, "", "cbz-p4.img"},
		{-1, "image/jpeg", ""},
		{0, "image/svg+xml", ""},
		{0, "text/html", ""},
		{0, "../evil", ""},
	}
	for _, tc := range nameCases {
		if got := cbzPageCacheName(tc.index, tc.mime); got != tc.want {
			t.Errorf("cbzPageCacheName(%d, %q) = %q, want %q", tc.index, tc.mime, got, tc.want)
		}
	}

	// Valid images for all 4 formats.
	validJPEG := testJPEGBytes(t, 16, 12, 7)
	validJPEGPadded := append(bytes.Clone(validJPEG), 0x00, 0x00)
	validPNG := testPNGBytes(t, 12, 10, 99)
	var gifBuf bytes.Buffer
	if err := gif.Encode(&gifBuf, image.NewGray(image.Rect(0, 0, 8, 8)), nil); err != nil {
		t.Fatal(err)
	}
	validGIF := gifBuf.Bytes()
	validWebP, err := base64.StdEncoding.DecodeString("UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA")
	if err != nil {
		t.Fatal(err)
	}

	for _, tc := range []struct {
		name     string
		data     []byte
		wantMIME string
	}{
		{"JPEG", validJPEG, "image/jpeg"},
		{"JPEGWithTrailingNulls", validJPEGPadded, "image/jpeg"},
		{"PNG", validPNG, "image/png"},
		{"GIF", validGIF, "image/gif"},
		{"WebP", validWebP, "image/webp"},
	} {
		gotMIME, ok := validCachedComicPageImage(tc.data)
		if !ok || gotMIME != tc.wantMIME {
			t.Errorf("validCachedComicPageImage(%s) = (%q, %v), want (%q, true)", tc.name, gotMIME, ok, tc.wantMIME)
		}
	}

	// Corrupted, truncated, non-image, and oversized-dimension payloads must be rejected.
	oversizedGIF := []byte("GIF89a\x00\x00\x00\x00\x00\x00\x00;")
	binary.LittleEndian.PutUint16(oversizedGIF[6:], 65535)
	binary.LittleEndian.PutUint16(oversizedGIF[8:], 1)

	hugePixelGIF := []byte("GIF89a\x00\x00\x00\x00\x00\x00\x00;")
	binary.LittleEndian.PutUint16(hugePixelGIF[6:], 10000)
	binary.LittleEndian.PutUint16(hugePixelGIF[8:], 10000)

	invalidCases := []struct {
		name string
		data []byte
	}{
		{"Empty", nil},
		{"HTML", []byte("<html><body>xss</body></html>")},
		{"SVG", []byte(`<svg xmlns="http://www.w3.org/2000/svg"></svg>`)},
		{"TruncatedPNGHeaderOnly", []byte("\x89PNG\r\n\x1a\n")},
		{"TruncatedPNGMissingIEND", validPNG[:len(validPNG)-12]},
		{"TruncatedJPEGMissingEOI", validJPEG[:len(validJPEG)-4]},
		{"TruncatedGIFMissingTrailer", validGIF[:len(validGIF)-1]},
		{"TruncatedWebPShortRIFF", validWebP[:len(validWebP)-2]},
		{"OversizedGIFSide", oversizedGIF},
		{"OversizedGIFPixels", hugePixelGIF},
		{"MagicMismatchPNGPrefixJPEGData", append([]byte("\x89PNG\r\n\x1a\n"), validJPEG...)},
	}
	for _, tc := range invalidCases {
		if mime, ok := validCachedComicPageImage(tc.data); ok {
			t.Errorf("validCachedComicPageImage(%s) unexpectedly accepted payload as %q", tc.name, mime)
		}
	}
}

func TestCBZConcurrentPageReadsAndPurgeRace(t *testing.T) {
	dir := t.TempDir()
	const bookCount = 4
	const pagesPerBook = 8
	paths := make([]string, bookCount)
	expected := make([][][]byte, bookCount)

	for b := range bookCount {
		expected[b] = make([][]byte, pagesPerBook)
		entries := make([]comicEntry, pagesPerBook)
		for p := range pagesPerBook {
			img := testPNGBytes(t, 10+b, 10+p, uint8(b*31+p*7+1))
			expected[b][p] = img
			entries[p] = comicEntry{fmt.Sprintf("p%02d.png", p+1), img}
		}
		paths[b] = writeTempCBZ(t, dir, fmt.Sprintf("race-%d.cbz", b), testComicWithMethod(t, zip.Deflate, entries...))
	}

	cache := newDefaultComicIndexCache()
	hot := newHotByteCache(defaultHotCacheMaxBytes)
	hot.put("meta-book", "meta.v7.0123456789abcdef0123456789abcdef", "manifest.json", "application/json", []byte(`{"ok":true}`))

	var wg sync.WaitGroup
	errCh := make(chan error, 24)
	for w := range 16 {
		wg.Add(1)
		go func(worker int) {
			defer wg.Done()
			for step := range 24 {
				b := (worker + step) % bookCount
				p := (worker*3 + step) % pagesPerBook
				bookID := fmt.Sprintf("comic-%d", b)
				got, mime, err := cache.pageImageForBook(t.Context(), bookID, comicSourceForPath(paths[b]), p)
				if err != nil {
					errCh <- fmt.Errorf("worker %d book %d page %d: %w", worker, b, p, err)
					return
				}
				if mime != "image/png" || !bytes.Equal(got, expected[b][p]) {
					errCh <- fmt.Errorf("worker %d book %d page %d: payload mismatch", worker, b, p)
					return
				}
				cacheFile := cbzPageCacheName(p, mime)
				hot.put(bookID, fmt.Sprintf("%s.v7.%032d", bookID, b), cacheFile, mime, got)
				if step%8 == 7 {
					cache.purgeBook(bookID)
					hot.purge(bookID)
				}
			}
		}(w)
	}
	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Fatal(err)
	}

	// Unrelated text metadata must survive concurrent CBZ page traffic and purges.
	if _, _, hit := hot.get("meta.v7.0123456789abcdef0123456789abcdef", "manifest.json"); !hit {
		t.Fatal("expected textPool manifest to survive CBZ media traffic and purges")
	}
	if n, totalBytes := cache.stats(); n > maxMemoizedComicArchives || totalBytes > maxMemoizedComicBytes {
		t.Fatalf("comic index cache exceeded bounds: entries=%d bytes=%d", n, totalBytes)
	}
}
