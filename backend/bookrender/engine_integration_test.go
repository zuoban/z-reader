package bookrender

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"z-reader/backend/models"
)

func TestEngineRound2IntegrationLargeAZW3DiskIndexRestartAndFallback(t *testing.T) {
	const numChapters = 24
	azw3Path, totalText := buildLargeTestAZW3HuffCDICFixture(t, numChapters)
	if totalText <= maxMemoizedMOBIBytes {
		t.Fatalf("expected >16 MiB HUFF/CDIC AZW3 fixture, got %d bytes", totalText)
	}

	cacheDir := filepath.Join(t.TempDir(), "render-cache")
	book := &models.Book{
		ID:          "azw3-huff-large",
		Format:      "azw3",
		Title:       "Large Huff AZW3",
		Author:      "Integration Author",
		ContentHash: "hash-large-azw3-huff-cdic-01",
	}
	cacheKey, ok := BookCacheKeyForHash(book)
	if !ok {
		t.Fatal("expected valid cacheKey")
	}
	openAZW3 := func() (*os.File, error) { return os.Open(azw3Path) }

	// 1. Cold Engine renders manifest and chapter 0 -> persists mobi-index.bin.
	e1 := NewEngine(cacheDir, 64<<20)
	manifest1, err := e1.GetManifestWithOpener(t.Context(), book, nil, openAZW3)
	if err != nil {
		_ = e1.Close()
		t.Fatalf("cold GetManifestWithOpener: %v", err)
	}
	if len(manifest1.Sections) != numChapters {
		_ = e1.Close()
		t.Fatalf("manifest sections = %d, want %d", len(manifest1.Sections), numChapters)
	}
	sec0Cold, err := e1.GetSectionJSON(book, openAZW3, 0)
	if err != nil {
		_ = e1.Close()
		t.Fatalf("cold GetSectionJSON(0): %v", err)
	}
	sec2Cold, err := e1.GetSectionJSON(book, openAZW3, 2)
	if err != nil {
		_ = e1.Close()
		t.Fatalf("cold GetSectionJSON(2): %v", err)
	}
	if !strings.Contains(string(sec2Cold), "开篇正文") {
		_ = e1.Close()
		t.Fatalf("unexpected chapter 2 content: %s", sec2Cold)
	}
	if err := e1.Close(); err != nil {
		t.Fatalf("e1.Close: %v", err)
	}

	indexPath := filepath.Join(cacheDir, cacheKey, mobiIndexFilename)
	if st, err := os.Stat(indexPath); err != nil || st.Size() <= 0 {
		t.Fatalf("expected persisted %s on disk, stat err=%v", indexPath, err)
	}
	// Remove sec-2.json so the restarted Engine must render chapter 2 through mobiText.readWithCache.
	_ = os.Remove(filepath.Join(cacheDir, cacheKey, sectionCacheFilename(2)))

	// 2. Restarted Engine loads mobi-index.bin from disk (diskIndexHits > 0) and renders identically.
	e2 := NewEngine(cacheDir, 64<<20)
	sec2Restart, err := e2.GetSectionJSON(book, openAZW3, 2)
	if err != nil {
		_ = e2.Close()
		t.Fatalf("restart GetSectionJSON(2): %v", err)
	}
	if !bytes.Equal(sec2Restart, sec2Cold) {
		_ = e2.Close()
		t.Fatal("restarted AZW3 chapter 2 JSON diverged from cold render")
	}
	if hits := e2.mobiText.diskIndexHits.Load(); hits <= 0 {
		_ = e2.Close()
		t.Fatalf("expected mobiText.diskIndexHits > 0 after restart, got %d", hits)
	}
	// Verify search path also works cleanly via readWithCache.
	var searchHits []SearchMatchItem
	err = e2.SearchContentLimitedWithOpener(t.Context(), book, openAZW3, "开篇正文", 3, func(ev ContentSearchEvent) error {
		searchHits = append(searchHits, ev.Items...)
		return nil
	})
	if err != nil || len(searchHits) != 3 {
		_ = e2.Close()
		t.Fatalf("restarted AZW3 search hits=%d err=%v", len(searchHits), err)
	}
	if err := e2.Close(); err != nil {
		t.Fatalf("e2.Close: %v", err)
	}

	// 3. Corrupt mobi-index.bin -> new Engine detects corruption, falls back to decode, and self-heals.
	corruptData, err := os.ReadFile(indexPath)
	if err != nil {
		t.Fatalf("read mobi-index.bin: %v", err)
	}
	corruptData[len(corruptData)/2] ^= 0xFF
	if err := os.WriteFile(indexPath, corruptData, 0600); err != nil {
		t.Fatalf("corrupt mobi-index.bin: %v", err)
	}
	_ = os.Remove(filepath.Join(cacheDir, cacheKey, sectionCacheFilename(0)))

	e3 := NewEngine(cacheDir, 64<<20)
	sec0Recovered, err := e3.GetSectionJSON(book, openAZW3, 0)
	if err != nil {
		_ = e3.Close()
		t.Fatalf("corrupt fallback GetSectionJSON(0): %v", err)
	}
	if !bytes.Equal(sec0Recovered, sec0Cold) {
		_ = e3.Close()
		t.Fatal("recovered AZW3 chapter 0 JSON diverged from cold render")
	}
	if corrupts := e3.mobiText.diskIndexCorrupt.Load(); corrupts <= 0 {
		_ = e3.Close()
		t.Fatalf("expected diskIndexCorrupt > 0 after corrupt mobi-index.bin, got %d", corrupts)
	}
	if err := e3.Close(); err != nil {
		t.Fatalf("e3.Close: %v", err)
	}

	// 4. Subsequent restart hits the self-healed mobi-index.bin again.
	_ = os.Remove(filepath.Join(cacheDir, cacheKey, sectionCacheFilename(3)))
	e4 := NewEngine(cacheDir, 64<<20)
	defer e4.Close()
	if sec3, err := e4.GetSectionJSON(book, openAZW3, 3); err != nil || !strings.Contains(string(sec3), "AZW3 Huff Chapter") {
		t.Fatalf("post-heal GetSectionJSON(3): err=%v", err)
	}
	if hits := e4.mobiText.diskIndexHits.Load(); hits <= 0 {
		t.Fatalf("expected post-heal diskIndexHits > 0, got %d", hits)
	}
}

func TestEngineRound2IntegrationCBZMultiTierCacheSingleflightAndPurge(t *testing.T) {
	dir := t.TempDir()
	img0 := testJPEGBytes(t, 20, 28, 17)
	img1 := testPNGBytes(t, 24, 32, 88)
	cbzPath := writeTempCBZ(t, dir, "comic.cbz", testComicWithMethod(t, zip.Deflate,
		comicEntry{"page_10.png", img1},
		comicEntry{"page_2.jpg", img0},
	))
	cbzInfo, err := os.Stat(cbzPath)
	if err != nil {
		t.Fatal(err)
	}

	cacheDir := filepath.Join(t.TempDir(), "render-cache")
	e := NewEngine(cacheDir, 16<<20)
	defer e.Close()

	book := &models.Book{
		ID:          "cbz-round2",
		Format:      "cbz",
		Title:       "Round 2 Comic",
		ContentHash: "hash-cbz-round2-01",
	}
	cacheKey, _ := BookCacheKeyForHash(book)

	var opens atomic.Int64
	source := PDFPageSource{
		Info: cbzInfo,
		Open: func() (*os.File, error) {
			opens.Add(1)
			return os.Open(cbzPath)
		},
	}

	// 1. 16 concurrent cold requests coalesce via singleflight -> openCount == 1.
	const workers = 16
	start := make(chan struct{})
	var wg sync.WaitGroup
	errCh := make(chan error, workers)
	etags := make([]string, workers)
	for i := range workers {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			<-start
			data, mime, etag, callErr := e.GetComicPageImage(t.Context(), book, source, 0)
			if callErr != nil {
				errCh <- callErr
				return
			}
			if mime != "image/jpeg" || !bytes.Equal(data, img0) || etag == "" {
				errCh <- errors.New("unexpected CBZ page 0 payload or mime")
				return
			}
			etags[idx] = etag
		}(i)
	}
	close(start)
	wg.Wait()
	close(errCh)
	for callErr := range errCh {
		t.Fatalf("concurrent GetComicPageImage: %v", callErr)
	}
	if got := opens.Load(); got != 1 {
		t.Fatalf("16-way singleflight openCount = %d, want 1", got)
	}
	for i := 1; i < workers; i++ {
		if etags[i] != etags[0] {
			t.Fatalf("etag mismatch across concurrent callers: %q vs %q", etags[i], etags[0])
		}
	}

	// Verify canonical cbz-p0.img exists on disk.
	diskPath := filepath.Join(cacheDir, cacheKey, cbzPageCacheFilename(0, 0, "img"))
	if _, err := os.Stat(diskPath); err != nil {
		t.Fatalf("expected disk cache file %s: %v", diskPath, err)
	}

	poisonSource := PDFPageSource{
		Info: cbzInfo,
		Open: func() (*os.File, error) {
			return nil, errors.New("should not open archive on L1/L2 hit")
		},
	}

	// 2. L1 RAM hit serves directly without opening file.
	dataL1, mimeL1, etagL1, err := e.GetComicPageImage(t.Context(), book, poisonSource, 0)
	if err != nil || mimeL1 != "image/jpeg" || !bytes.Equal(dataL1, img0) || etagL1 != etags[0] {
		t.Fatalf("L1 hit failed: mime=%q etag=%q err=%v", mimeL1, etagL1, err)
	}

	// 3. Evict L1 RAM only -> hits L2 disk (cbz-p0.img), populates validatedKindCBZImage & refills L1.
	e.hot.purge(book.ID)
	dataL2, mimeL2, etagL2, err := e.GetComicPageImage(t.Context(), book, poisonSource, 0)
	if err != nil || mimeL2 != "image/jpeg" || !bytes.Equal(dataL2, img0) || etagL2 != etags[0] {
		t.Fatalf("L2 disk hit failed: mime=%q etag=%q err=%v", mimeL2, etagL2, err)
	}
	diskInfo, err := os.Stat(diskPath)
	if err != nil {
		t.Fatal(err)
	}
	if entry, hit := e.validatedCache.get(cacheKey, cbzPageCacheFilename(0, 0, "img"), diskInfo); !hit ||
		entry.kind != validatedKindCBZImage || entry.format != "image/jpeg" {
		t.Fatalf("expected validatedKindCBZImage memo entry, got hit=%v entry=%+v", hit, entry)
	}

	// 4. Corrupt cbz-p0.img on disk + clear L1 & validatedCache -> rebuilds cleanly from source.
	if err := os.WriteFile(diskPath, []byte("not-a-valid-image"), 0600); err != nil {
		t.Fatal(err)
	}
	e.hot.purge(book.ID)
	e.validatedCache.purge(book.ID)
	dataRebuilt, mimeRebuilt, _, err := e.GetComicPageImage(t.Context(), book, source, 0)
	if err != nil || mimeRebuilt != "image/jpeg" || !bytes.Equal(dataRebuilt, img0) {
		t.Fatalf("corrupt disk rebuild failed: mime=%q err=%v", mimeRebuilt, err)
	}

	// 5. PurgeBook clears L1, L2 disk, validatedCache, and per-Engine comicIndex.
	if err := e.PurgeBook(book.ID); err != nil {
		t.Fatalf("PurgeBook: %v", err)
	}
	if _, _, hit := e.hot.get(cacheKey, cbzPageCacheFilename(0, 0, "img")); hit {
		t.Fatal("expected L1 hot cache cleared after PurgeBook")
	}
	if _, err := os.Stat(diskPath); !os.IsNotExist(err) {
		t.Fatalf("expected L2 disk cache removed after PurgeBook, stat err=%v", err)
	}
	if e.comicIndex.get(cbzInfo) != nil {
		t.Fatal("expected Engine.comicIndex evicted after PurgeBook")
	}
	if defaultComicIndexCache.get(cbzInfo) != nil {
		t.Fatal("expected defaultComicIndexCache evicted after PurgeBook")
	}
}

func TestEngineRound2IntegrationPDFPurgeBookIsolationAndValidatedImage(t *testing.T) {
	pathA := buildTestMultiPagePDF(t, 2, "IntPDFBookA")
	pathB := buildTestMultiPagePDF(t, 2, "IntPDFBookB")

	cacheDir := filepath.Join(t.TempDir(), "render-cache")
	e := NewEngine(cacheDir, 32<<20)
	// Reuse process-wide wazero cache to avoid ~50s recompilation under -race.
	e.pdf.compCacheDir = ""
	defer e.Close()

	bookA := &models.Book{ID: "pdf-a", Format: "pdf", Title: "PDF A", ContentHash: "hash-pdf-a"}
	bookB := &models.Book{ID: "pdf-b", Format: "pdf", Title: "PDF B", ContentHash: "hash-pdf-b"}

	infoA, err := os.Stat(pathA)
	if err != nil {
		t.Fatal(err)
	}
	infoB, err := os.Stat(pathB)
	if err != nil {
		t.Fatal(err)
	}
	srcA := PDFPageSource{Info: infoA, Open: func() (*os.File, error) { return os.Open(pathA) }}
	srcB := PDFPageSource{Info: infoB, Open: func() (*os.File, error) { return os.Open(pathB) }}

	// Render page 0 of both PDFs -> parks both sessions tagged with bookID.
	imgA, _, err := e.GetPDFPageImage(t.Context(), bookA, srcA, 0, 1200)
	if err != nil || len(imgA) == 0 {
		t.Fatalf("GetPDFPageImage(pdf-a, 0): len=%d err=%v", len(imgA), err)
	}
	imgB, _, err := e.GetPDFPageImage(t.Context(), bookB, srcB, 0, 1200)
	if err != nil || len(imgB) == 0 {
		t.Fatalf("GetPDFPageImage(pdf-b, 0): len=%d err=%v", len(imgB), err)
	}
	if got := pdfIdleCount(e.pdf); got != 2 {
		t.Fatalf("pdf idle sessions = %d, want 2", got)
	}

	// Verify L2 disk hit for PDF image populates validatedKindPDFImage without reopening PDF.
	keyA, _ := BookCacheKeyForHash(bookA)
	e.hot.purge(bookA.ID)
	poisonSrc := PDFPageSource{Info: infoA, Open: func() (*os.File, error) { return nil, errors.New("should not open") }}
	imgADisk, _, err := e.GetPDFPageImage(t.Context(), bookA, poisonSrc, 0, 1200)
	if err != nil || !bytes.Equal(imgADisk, imgA) {
		t.Fatalf("PDF image L2 disk hit failed: err=%v", err)
	}
	pdfDiskInfo, err := os.Stat(filepath.Join(cacheDir, keyA, "pdf-p0-w1200.png"))
	if err != nil {
		t.Fatal(err)
	}
	if entry, hit := e.validatedCache.get(keyA, "pdf-p0-w1200.png", pdfDiskInfo); !hit ||
		entry.kind != validatedKindPDFImage || entry.sectionIndex != 0 {
		t.Fatalf("expected validatedKindPDFImage memo hit, got hit=%v entry=%+v", hit, entry)
	}

	// Purging an unrelated EPUB keeps both PDF sessions parked.
	if err := e.PurgeBook("unrelated-epub"); err != nil {
		t.Fatalf("PurgeBook(unrelated-epub): %v", err)
	}
	if got := pdfIdleCount(e.pdf); got != 2 {
		t.Fatalf("pdf idle sessions after unrelated purge = %d, want 2", got)
	}

	// Purging pdf-a evicts ONLY pdf-a and retains pdf-b's warm PDFium session.
	reusesBefore := e.pdf.reuseCount.Load()
	opensBefore := e.pdf.openCount.Load()
	if err := e.PurgeBook("pdf-a"); err != nil {
		t.Fatalf("PurgeBook(pdf-a): %v", err)
	}
	if got := pdfIdleCount(e.pdf); got != 1 {
		t.Fatalf("pdf idle sessions after PurgeBook(pdf-a) = %d, want 1", got)
	}

	// Page 1 of pdf-b reuses the parked session with zero new OpenDocument calls.
	if _, _, err := e.GetPDFPageImage(t.Context(), bookB, srcB, 1, 1200); err != nil {
		t.Fatalf("GetPDFPageImage(pdf-b, 1): %v", err)
	}
	if got := e.pdf.reuseCount.Load(); got != reusesBefore+1 {
		t.Fatalf("expected pdf-b session reuse after PurgeBook(pdf-a), reuseCount=%d want=%d", got, reusesBefore+1)
	}
	if got := e.pdf.openCount.Load(); got != opensBefore {
		t.Fatalf("expected 0 new OpenDocument calls for pdf-b, openCount=%d want=%d", got, opensBefore)
	}
}

func TestEngineRound2IntegrationHotHitTouchAsyncLedgerRestartAndResourceOpener(t *testing.T) {
	// 1. Hot hit promotes disk ledger LRU via touchAsync + ledger restart avoids fullScans.
	cacheDir := filepath.Join(t.TempDir(), "render-cache")
	const maxBytes int64 = 2500

	keyA := bookCacheKey("book-lru-a", "hash-lru-a", 0, time.Time{})
	keyB := bookCacheKey("book-lru-b", "hash-lru-b", 0, time.Time{})
	keyC := bookCacheKey("book-lru-c", "hash-lru-c", 0, time.Time{})
	payloadA := bytes.Repeat([]byte("a"), 1000)
	payloadB := bytes.Repeat([]byte("b"), 1000)
	payloadC := bytes.Repeat([]byte("c"), 1000)

	e1 := NewEngine(cacheDir, maxBytes)
	if err := e1.cache.WriteBytes(keyA, "sec-0.json", payloadA); err != nil {
		_ = e1.Close()
		t.Fatal(err)
	}
	if err := e1.cache.WriteBytes(keyB, "sec-1.json", payloadB); err != nil {
		_ = e1.Close()
		t.Fatal(err)
	}
	e1.cache.wg.Wait()
	// Backdate A (-2h) and B (-1h) on disk and update ledger times before closing so ledger persists A as LRU.
	oldA := time.Now().Add(-2 * time.Hour).Truncate(time.Second)
	oldB := time.Now().Add(-1 * time.Hour).Truncate(time.Second)
	if err := os.Chtimes(filepath.Join(cacheDir, keyA, "sec-0.json"), oldA, oldA); err != nil {
		_ = e1.Close()
		t.Fatal(err)
	}
	if err := os.Chtimes(filepath.Join(cacheDir, keyB, "sec-1.json"), oldB, oldB); err != nil {
		_ = e1.Close()
		t.Fatal(err)
	}
	if err := e1.cache.rebuildFromDisk(); err != nil {
		_ = e1.Close()
		t.Fatal(err)
	}
	if err := e1.Close(); err != nil {
		t.Fatalf("e1.Close: %v", err)
	}

	// Restart Engine -> ledger loads from cache-ledger.bin with fullScans == 0.
	e2 := NewEngine(cacheDir, maxBytes)
	defer e2.Close()
	if !e2.cache.ensureLedgerLoaded() {
		t.Fatal("expected persisted ledger to load cleanly on restart")
	}
	if scans := e2.cache.ledger.fullScans.Load(); scans != 0 {
		t.Fatalf("expected fullScans == 0 on ledger restart, got %d", scans)
	}

	// Seed hot cache with A, then read A from hot -> triggers touchAsync -> promotes A ahead of B.
	e2.hot.put("book-lru-a", keyA, "sec-0.json", "", payloadA)
	if got, _, hit := e2.hot.get(keyA, "sec-0.json"); !hit || !bytes.Equal(got, payloadA) {
		t.Fatal("expected hot cache hit for sec-0.json")
	}
	e2.cache.wg.Wait()

	stA, err := os.Stat(filepath.Join(cacheDir, keyA, "sec-0.json"))
	if err != nil {
		t.Fatal(err)
	}
	if !stA.ModTime().After(oldB) {
		t.Fatalf("expected touchAsync to refresh sec-0.json mtime past oldB: A=%v B=%v", stA.ModTime(), oldB)
	}

	// Writing C (1000B) pushes total to 3000 > 2500 -> B (older) must be evicted while A (promoted) survives.
	if err := e2.cache.WriteBytes(keyC, "sec-2.json", payloadC); err != nil {
		t.Fatal(err)
	}
	e2.cache.wg.Wait()
	if _, err := os.Stat(filepath.Join(cacheDir, keyA, "sec-0.json")); err != nil {
		t.Fatalf("expected hot-promoted sec-0.json to survive eviction: %v", err)
	}
	if _, err := os.Stat(filepath.Join(cacheDir, keyB, "sec-1.json")); !os.IsNotExist(err) {
		t.Fatalf("expected cold sec-1.json to be evicted first, stat err=%v", err)
	}
	if scans := e2.cache.ledger.fullScans.Load(); scans != 0 {
		t.Fatalf("expected incremental eviction without full scan, got fullScans=%d", scans)
	}

	// 2. GetResourceWithOpener coalesces cold misses and serves warm hot hits with 0 file opens.
	epubPath := buildTestSimpleEPUB(t, "res-opener.epub")
	epubBook := &models.Book{
		ID:          "epub-res-opener",
		Format:      "epub",
		Title:       "Cache Test",
		Author:      "Author A",
		ContentHash: "hash-res-opener-01",
	}
	var opens atomic.Int64
	openEPUB := func() (*os.File, error) {
		opens.Add(1)
		return os.Open(epubPath)
	}
	const resWorkers = 16
	resStart := make(chan struct{})
	var resWG sync.WaitGroup
	resErrs := make(chan error, resWorkers)
	for range resWorkers {
		resWG.Add(1)
		go func() {
			defer resWG.Done()
			<-resStart
			res, callErr := e2.GetResourceWithOpener(t.Context(), epubBook, openEPUB, "/OEBPS/cover.png")
			if callErr != nil {
				resErrs <- callErr
				return
			}
			if res.ContentType != "image/png" || len(res.Data) == 0 || res.ETag == "" {
				resErrs <- errors.New("unexpected resource payload")
			}
		}()
	}
	close(resStart)
	resWG.Wait()
	close(resErrs)
	for callErr := range resErrs {
		t.Fatalf("concurrent GetResourceWithOpener: %v", callErr)
	}
	if got := opens.Load(); got != 1 {
		t.Fatalf("GetResourceWithOpener 16-way openCount = %d, want 1", got)
	}

	// Normalized path hits L1 hot cache with 0 file opens.
	poisonOpen := func() (*os.File, error) { return nil, errors.New("should not open archive on hot resource hit") }
	hotRes, err := e2.GetResourceWithOpener(t.Context(), epubBook, poisonOpen, "OEBPS/cover.png")
	if err != nil || hotRes.ContentType != "image/png" {
		t.Fatalf("hot GetResourceWithOpener failed: res=%+v err=%v", hotRes, err)
	}

	// 3. Hot manifest metadata verifies identity/title/author and updates on rename.
	raw1, err := e2.GetManifestJSON(t.Context(), epubBook, openEPUB)
	if err != nil {
		t.Fatalf("GetManifestJSON cold: %v", err)
	}
	raw2, err := e2.GetManifestJSON(t.Context(), epubBook, poisonOpen)
	if err != nil || !bytes.Equal(raw1, raw2) {
		t.Fatalf("GetManifestJSON hot mismatch: err=%v", err)
	}
	renamed := *epubBook
	renamed.Title = "Updated Hot Title"
	renamed.Author = "Updated Hot Author"
	rawRenamed, err := e2.GetManifestJSON(t.Context(), &renamed, poisonOpen)
	if err != nil {
		t.Fatalf("GetManifestJSON renamed: %v", err)
	}
	var parsedRenamed BookManifest
	if err := json.Unmarshal(rawRenamed, &parsedRenamed); err != nil ||
		parsedRenamed.Title != "Updated Hot Title" || parsedRenamed.Author != "Updated Hot Author" {
		t.Fatalf("unexpected renamed manifest: %+v err=%v", parsedRenamed, err)
	}
	// Verify hot cache meta was updated to the renamed title/author.
	epubKey, _ := BookCacheKeyForHash(&renamed)
	if _, _, meta, hit := e2.hot.getWithMeta(epubKey, "manifest.json"); !hit || meta == nil ||
		meta.title != "Updated Hot Title" || meta.author != "Updated Hot Author" {
		t.Fatalf("expected updated hotManifestMeta, got hit=%v meta=%+v", hit, meta)
	}
}

func TestEngineRound2IntegrationCorruptEmptySearchCacheRecoveryAndFallback(t *testing.T) {
	t.Run("epub_single_text_chapter_and_blank_chapter_corrupt_empty_array", func(t *testing.T) {
		epubPath := buildTestMultiSectionEPUB(t, []string{
			`<p>第一章隐藏宝藏线索 AlphaCorruptNeedle 真实正文</p>`,
			`<div>   </div>`,
		})
		cacheDir := filepath.Join(t.TempDir(), "render-cache")
		book := &models.Book{
			ID:          "epub-corrupt-empty-1",
			Format:      "epub",
			Title:       "Corrupt Empty Cache Book",
			ContentHash: "hash-corrupt-empty-01",
		}
		cacheKey, ok := BookCacheKeyForHash(book)
		if !ok {
			t.Fatal("expected valid cacheKey")
		}
		openEPUB := func() (*os.File, error) { return os.Open(epubPath) }

		e := NewEngine(cacheDir, 16<<20)
		if _, err := e.GetManifestWithOpener(t.Context(), book, nil, openEPUB); err != nil {
			_ = e.Close()
			t.Fatalf("GetManifestWithOpener: %v", err)
		}

		// Corrupt chapter 0's search cache to valid empty JSON array [] and keep chapter 1's valid blank [].
		if err := e.cache.WriteBytes(cacheKey, sectionSearchCacheFilename(0), []byte("[]")); err != nil {
			_ = e.Close()
			t.Fatal(err)
		}
		if err := e.cache.WriteBytes(cacheKey, sectionSearchCacheFilename(1), []byte("[]")); err != nil {
			_ = e.Close()
			t.Fatal(err)
		}

		// Even if e.searchBlocks already memoized the corrupt empty slice, indexing must verify against source.
		sec0Path := filepath.Join(cacheDir, cacheKey, sectionSearchCacheFilename(0))
		st0, err := os.Stat(sec0Path)
		if err != nil {
			_ = e.Close()
			t.Fatal(err)
		}
		e.searchBlocks.put(book.ID, cacheKey, sectionSearchCacheFilename(0), st0, []PlainBlock{})

		if err := e.IndexBookForLibrarySearch(t.Context(), book, openEPUB); err != nil {
			_ = e.Close()
			t.Fatalf("IndexBookForLibrarySearch: %v", err)
		}
		if err := e.FlushLibrarySearchIndex(); err != nil {
			_ = e.Close()
			t.Fatalf("FlushLibrarySearchIndex: %v", err)
		}

		hitPlan := e.PrepareLibrarySearchPlan("AlphaCorruptNeedle")
		if dec := e.ClassifyBookForLibrarySearch(hitPlan, book); dec != LibrarySearchCandidate {
			_ = e.Close()
			t.Fatalf("ClassifyBookForLibrarySearch(AlphaCorruptNeedle) = %v, want LibrarySearchCandidate (%v)",
				dec, LibrarySearchCandidate)
		}
		missPlan := e.PrepareLibrarySearchPlan("肯定不存在的关键词XYZ")
		if dec := e.ClassifyBookForLibrarySearch(missPlan, book); dec != LibrarySearchNoMatch {
			_ = e.Close()
			t.Fatalf("ClassifyBookForLibrarySearch(absent) = %v, want LibrarySearchNoMatch (%v)",
				dec, LibrarySearchNoMatch)
		}

		// Corrupt sec-0-search.json must be healed on disk while genuine blank sec-1-search.json stays [].
		healed0, err := os.ReadFile(sec0Path)
		if err != nil {
			_ = e.Close()
			t.Fatal(err)
		}
		var blocks0 []PlainBlock
		if err := json.Unmarshal(healed0, &blocks0); err != nil || len(blocks0) == 0 ||
			!strings.Contains(blocks0[0].Text, "AlphaCorruptNeedle") {
			_ = e.Close()
			t.Fatalf("sec-0-search.json was not healed: raw=%s err=%v", healed0, err)
		}
		blank1, err := os.ReadFile(filepath.Join(cacheDir, cacheKey, sectionSearchCacheFilename(1)))
		if err != nil {
			_ = e.Close()
			t.Fatal(err)
		}
		if strings.TrimSpace(string(blank1)) != "[]" {
			_ = e.Close()
			t.Fatalf("genuine blank sec-1-search.json unexpectedly changed to %q", blank1)
		}

		// SearchContentLimitedWithOpener finds the match cleanly.
		var hits []SearchMatchItem
		var done ContentSearchEvent
		err = e.SearchContentLimitedWithOpener(t.Context(), book, openEPUB, "AlphaCorruptNeedle", 5, func(ev ContentSearchEvent) error {
			hits = append(hits, ev.Items...)
			if ev.Type == "done" {
				done = ev
			}
			return nil
		})
		if err != nil || len(hits) != 1 || !done.HasText || done.Skipped != 0 {
			_ = e.Close()
			t.Fatalf("SearchContentLimitedWithOpener failed: hits=%+v done=%+v err=%v", hits, done, err)
		}
		if err := e.Close(); err != nil {
			t.Fatalf("e.Close: %v", err)
		}

		// After restart, persisted libIndex and healed sec-0-search.json both serve hits cleanly.
		eRestart := NewEngine(cacheDir, 16<<20)
		defer eRestart.Close()
		if dec := eRestart.ClassifyBookForLibrarySearch(eRestart.PrepareLibrarySearchPlan("AlphaCorruptNeedle"), book); dec != LibrarySearchCandidate {
			t.Fatalf("post-restart ClassifyBookForLibrarySearch = %v, want LibrarySearchCandidate", dec)
		}
		hits = nil
		if err := eRestart.SearchContentLimitedWithOpener(t.Context(), book, openEPUB, "AlphaCorruptNeedle", 5, func(ev ContentSearchEvent) error {
			hits = append(hits, ev.Items...)
			return nil
		}); err != nil || len(hits) != 1 {
			t.Fatalf("post-restart SearchContentLimitedWithOpener: hits=%+v err=%v", hits, err)
		}
	})

	t.Run("epub_partial_corrupt_chapter_inbook_and_whitespace_blocks", func(t *testing.T) {
		epubPath := buildTestMultiSectionEPUB(t, []string{
			`<p>第一章普通导言内容</p>`,
			`<p>第二章核心暗语 BetaChapterTwoOnly 秘密内容</p>`,
			``,
		})
		book := &models.Book{
			ID:          "epub-corrupt-empty-2",
			Format:      "epub",
			Title:       "Partial Corrupt Book",
			ContentHash: "hash-corrupt-empty-02",
		}
		cacheKey, _ := BookCacheKeyForHash(book)
		openEPUB := func() (*os.File, error) { return os.Open(epubPath) }

		// A. Direct SearchContentLimitedWithOpener on corrupt sec-1-search.json = [] must not miss or poison libIndex.
		cacheDirA := filepath.Join(t.TempDir(), "render-cache-a")
		eA := NewEngine(cacheDirA, 16<<20)
		defer eA.Close()
		if _, err := eA.GetManifestWithOpener(t.Context(), book, nil, openEPUB); err != nil {
			t.Fatal(err)
		}
		if err := eA.cache.WriteJSON(cacheKey, sectionSearchCacheFilename(0), []PlainBlock{{Index: 0, Text: "第一章普通导言内容"}}); err != nil {
			t.Fatal(err)
		}
		if err := eA.cache.WriteBytes(cacheKey, sectionSearchCacheFilename(1), []byte("[]")); err != nil {
			t.Fatal(err)
		}
		if err := eA.cache.WriteBytes(cacheKey, sectionSearchCacheFilename(2), []byte("[]")); err != nil {
			t.Fatal(err)
		}
		var hits []SearchMatchItem
		if err := eA.SearchContentLimitedWithOpener(t.Context(), book, openEPUB, "BetaChapterTwoOnly", 5, func(ev ContentSearchEvent) error {
			hits = append(hits, ev.Items...)
			return nil
		}); err != nil || len(hits) != 1 || !strings.HasPrefix(hits[0].CFI, "zr:v1:sec=1&") {
			t.Fatalf("SearchContentLimitedWithOpener missed corrupt chapter 1: hits=%+v err=%v", hits, err)
		}
		if dec := eA.ClassifyBookForLibrarySearch(eA.PrepareLibrarySearchPlan("BetaChapterTwoOnly"), book); dec != LibrarySearchCandidate {
			t.Fatalf("post-search libIndex ClassifyBookForLibrarySearch = %v, want LibrarySearchCandidate", dec)
		}
		healed1, err := os.ReadFile(filepath.Join(cacheDirA, cacheKey, sectionSearchCacheFilename(1)))
		if err != nil || !strings.Contains(string(healed1), "BetaChapterTwoOnly") {
			t.Fatalf("SearchContent did not heal sec-1-search.json: raw=%s err=%v", healed1, err)
		}

		// B. IndexBookForLibrarySearch with whitespace-only blocks JSON in sec-1-search.json must also verify & heal.
		cacheDirB := filepath.Join(t.TempDir(), "render-cache-b")
		eB := NewEngine(cacheDirB, 16<<20)
		defer eB.Close()
		if _, err := eB.GetManifestWithOpener(t.Context(), book, nil, openEPUB); err != nil {
			t.Fatal(err)
		}
		if err := eB.cache.WriteJSON(cacheKey, sectionSearchCacheFilename(0), []PlainBlock{{Index: 0, Text: "第一章普通导言内容"}}); err != nil {
			t.Fatal(err)
		}
		if err := eB.cache.WriteBytes(cacheKey, sectionSearchCacheFilename(1), []byte(`[{"index":0,"text":"   \n\t "}]`)); err != nil {
			t.Fatal(err)
		}
		if err := eB.IndexBookForLibrarySearch(t.Context(), book, openEPUB); err != nil {
			t.Fatalf("IndexBookForLibrarySearch (whitespace cache): %v", err)
		}
		if dec := eB.ClassifyBookForLibrarySearch(eB.PrepareLibrarySearchPlan("BetaChapterTwoOnly"), book); dec != LibrarySearchCandidate {
			t.Fatalf("ClassifyBookForLibrarySearch (whitespace cache) = %v, want LibrarySearchCandidate", dec)
		}

		// C. Legacy sec-1.json corrupted to block_count:0, blocks:[] (without sec-1-search.json) must also verify & heal.
		cacheDirC := filepath.Join(t.TempDir(), "render-cache-c")
		eC := NewEngine(cacheDirC, 16<<20)
		defer eC.Close()
		if _, err := eC.GetManifestWithOpener(t.Context(), book, nil, openEPUB); err != nil {
			t.Fatal(err)
		}
		if err := eC.cache.WriteBytes(cacheKey, sectionCacheFilename(1), []byte(`{"section":{"index":1,"block_count":0},"blocks":[]}`)); err != nil {
			t.Fatal(err)
		}
		if err := eC.IndexBookForLibrarySearch(t.Context(), book, openEPUB); err != nil {
			t.Fatalf("IndexBookForLibrarySearch (legacy empty sec-1.json): %v", err)
		}
		if dec := eC.ClassifyBookForLibrarySearch(eC.PrepareLibrarySearchPlan("BetaChapterTwoOnly"), book); dec != LibrarySearchCandidate {
			t.Fatalf("ClassifyBookForLibrarySearch (legacy empty sec-1.json) = %v, want LibrarySearchCandidate", dec)
		}
		healedLegacy, err := os.ReadFile(filepath.Join(cacheDirC, cacheKey, sectionSearchCacheFilename(1)))
		if err != nil || !strings.Contains(string(healedLegacy), "BetaChapterTwoOnly") {
			t.Fatalf("legacy empty sec-1.json did not heal sec-1-search.json: raw=%s err=%v", healedLegacy, err)
		}
	})

	t.Run("epub_genuinely_blank_book_preserves_notext_semantics", func(t *testing.T) {
		epubPath := buildTestMultiSectionEPUB(t, []string{
			``,
			`<div>   </div>`,
		})
		cacheDir := filepath.Join(t.TempDir(), "render-cache")
		book := &models.Book{
			ID:          "epub-true-blank",
			Format:      "epub",
			Title:       "True Blank Book",
			ContentHash: "hash-true-blank-01",
		}
		cacheKey, _ := BookCacheKeyForHash(book)
		openEPUB := func() (*os.File, error) { return os.Open(epubPath) }

		e := NewEngine(cacheDir, 16<<20)
		defer e.Close()
		if _, err := e.GetManifestWithOpener(t.Context(), book, nil, openEPUB); err != nil {
			t.Fatal(err)
		}
		if err := e.cache.WriteBytes(cacheKey, sectionSearchCacheFilename(0), []byte("[]")); err != nil {
			t.Fatal(err)
		}
		if err := e.IndexBookForLibrarySearch(t.Context(), book, openEPUB); err != nil {
			t.Fatalf("IndexBookForLibrarySearch(blank): %v", err)
		}
		if dec := e.ClassifyBookForLibrarySearch(e.PrepareLibrarySearchPlan("anything"), book); dec != LibrarySearchNoText {
			t.Fatalf("genuinely blank book ClassifyBookForLibrarySearch = %v, want LibrarySearchNoText", dec)
		}
		var done ContentSearchEvent
		if err := e.SearchContentLimitedWithOpener(t.Context(), book, openEPUB, "anything", 5, func(ev ContentSearchEvent) error {
			if ev.Type == "done" {
				done = ev
			}
			return nil
		}); err != nil || done.HasText || done.Skipped != 0 || done.Total == nil || *done.Total != 0 {
			t.Fatalf("blank book SearchContentLimitedWithOpener: done=%+v err=%v", done, err)
		}
	})

	t.Run("epub_corrupt_empty_cache_missing_source_conservative_unindexed", func(t *testing.T) {
		epubPath := buildTestMultiSectionEPUB(t, []string{
			`<p>不可丢失的真实正文 MissingSourceNeedle</p>`,
		})
		cacheDir := filepath.Join(t.TempDir(), "render-cache")
		book := &models.Book{
			ID:          "epub-missing-src",
			Format:      "epub",
			Title:       "Missing Source Book",
			ContentHash: "hash-missing-src-01",
		}
		cacheKey, _ := BookCacheKeyForHash(book)
		openEPUB := func() (*os.File, error) { return os.Open(epubPath) }

		e1 := NewEngine(cacheDir, 16<<20)
		if _, err := e1.GetManifestWithOpener(t.Context(), book, nil, openEPUB); err != nil {
			_ = e1.Close()
			t.Fatal(err)
		}
		if err := e1.cache.WriteBytes(cacheKey, sectionSearchCacheFilename(0), []byte("[]")); err != nil {
			_ = e1.Close()
			t.Fatal(err)
		}
		if err := e1.Close(); err != nil {
			t.Fatal(err)
		}

		// Restart with unavailable source file: IndexBookForLibrarySearch MUST fail and leave book Unindexed.
		e2 := NewEngine(cacheDir, 16<<20)
		defer e2.Close()
		missingOpen := func() (*os.File, error) { return nil, os.ErrNotExist }
		if err := e2.IndexBookForLibrarySearch(t.Context(), book, missingOpen); err == nil {
			t.Fatal("expected IndexBookForLibrarySearch to fail when empty cache cannot be verified against source")
		}
		if dec := e2.ClassifyBookForLibrarySearch(e2.PrepareLibrarySearchPlan("MissingSourceNeedle"), book); dec != LibrarySearchUnindexed {
			t.Fatalf("unverified book ClassifyBookForLibrarySearch = %v, want LibrarySearchUnindexed (%v)",
				dec, LibrarySearchUnindexed)
		}

		// Once source file is accessible again, indexing recovers, heals disk cache, and finds text.
		if err := e2.IndexBookForLibrarySearch(t.Context(), book, openEPUB); err != nil {
			t.Fatalf("recovery IndexBookForLibrarySearch: %v", err)
		}
		if dec := e2.ClassifyBookForLibrarySearch(e2.PrepareLibrarySearchPlan("MissingSourceNeedle"), book); dec != LibrarySearchCandidate {
			t.Fatalf("recovered ClassifyBookForLibrarySearch = %v, want LibrarySearchCandidate", dec)
		}
	})

	t.Run("pdf_corrupt_empty_text_and_search_cache_recovery_and_fallback", func(t *testing.T) {
		pdfPath := buildTestMultiPagePDF(t, 2, "CorruptPDFMarker")
		cacheDir := filepath.Join(t.TempDir(), "render-cache")
		book := &models.Book{
			ID:          "pdf-corrupt-empty",
			Format:      "pdf",
			Title:       "Corrupt PDF Cache",
			ContentHash: "hash-pdf-corrupt-empty-01",
		}
		cacheKey, _ := BookCacheKeyForHash(book)
		openPDF := func() (*os.File, error) { return os.Open(pdfPath) }

		e := NewEngine(cacheDir, 32<<20)
		e.pdf.compCacheDir = ""
		defer e.Close()

		if _, err := e.GetManifestWithOpener(t.Context(), book, nil, openPDF); err != nil {
			t.Fatalf("GetManifestWithOpener(pdf): %v", err)
		}
		// Corrupt page 0 text cache to empty spans and page 1 search cache to empty text.
		if err := e.cache.WriteBytes(cacheKey, pdfTextCacheFilename(0), []byte(`{"page":0,"width":612,"height":792,"spans":[]}`)); err != nil {
			t.Fatal(err)
		}
		if err := e.cache.WriteBytes(cacheKey, pdfSearchFilename(1), []byte(`{"page":1,"text":""}`)); err != nil {
			t.Fatal(err)
		}

		// With missing source file, must fail conservatively and stay Unindexed.
		missingOpen := func() (*os.File, error) { return nil, os.ErrNotExist }
		if err := e.IndexBookForLibrarySearch(t.Context(), book, missingOpen); err == nil {
			t.Fatal("expected PDF IndexBookForLibrarySearch to fail when corrupt empty cache cannot be verified")
		}
		if dec := e.ClassifyBookForLibrarySearch(e.PrepareLibrarySearchPlan("CorruptPDFMarker"), book); dec != LibrarySearchUnindexed {
			t.Fatalf("unverified PDF ClassifyBookForLibrarySearch = %v, want LibrarySearchUnindexed", dec)
		}

		// With readable source file, must recover both pages and heal disk caches.
		if err := e.IndexBookForLibrarySearch(t.Context(), book, openPDF); err != nil {
			t.Fatalf("IndexBookForLibrarySearch(pdf): %v", err)
		}
		for _, q := range []string{"Page 1, line 1:", "Page 2, line 1:"} {
			if dec := e.ClassifyBookForLibrarySearch(e.PrepareLibrarySearchPlan(q), book); dec != LibrarySearchCandidate {
				t.Fatalf("ClassifyBookForLibrarySearch(%q) = %v, want LibrarySearchCandidate", q, dec)
			}
		}

		healedText0, err := os.ReadFile(filepath.Join(cacheDir, cacheKey, pdfTextCacheFilename(0)))
		if err != nil || !strings.Contains(string(healedText0), "CorruptPDFMarker Page 1") {
			t.Fatalf("pdf-p0-text.json was not healed: raw=%s err=%v", healedText0, err)
		}
		healedSearch1, err := os.ReadFile(filepath.Join(cacheDir, cacheKey, pdfSearchFilename(1)))
		if err != nil || !strings.Contains(string(healedSearch1), "CorruptPDFMarker Page 2") {
			t.Fatalf("pdf-p1-search.json was not healed: raw=%s err=%v", healedSearch1, err)
		}

		// Re-corrupt pdf-p0-text.json to spans:[] on a fresh Engine and verify direct SearchContentLimitedWithOpener finds page 0.
		if err := e.cache.WriteBytes(cacheKey, pdfTextCacheFilename(0), []byte(`{"page":0,"width":612,"height":792,"spans":[]}`)); err != nil {
			t.Fatal(err)
		}
		e2 := NewEngine(cacheDir, 32<<20)
		e2.pdf.compCacheDir = ""
		defer e2.Close()
		var hits []SearchMatchItem
		if err := e2.SearchContentLimitedWithOpener(t.Context(), book, openPDF, "Page 1, line 1:", 5, func(ev ContentSearchEvent) error {
			hits = append(hits, ev.Items...)
			return nil
		}); err != nil || len(hits) != 1 || !strings.HasPrefix(hits[0].CFI, "zr:v1:page=0&") {
			t.Fatalf("SearchContentLimitedWithOpener missed corrupt pdf-p0-text.json: hits=%+v err=%v", hits, err)
		}
	})
}
