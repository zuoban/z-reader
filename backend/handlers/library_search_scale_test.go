package handlers

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"go.etcd.io/bbolt"

	"z-reader/backend/bookrender"
	"z-reader/backend/config"
	"z-reader/backend/models"
	"z-reader/backend/response"
	"z-reader/backend/storage"
)

const legacyLibrarySearchBatchSize = 64

// buildFastScaleEPUB constructs a minimal valid uncompressed EPUB (zip.Store)
// so generating and indexing 10,000 real valid books completes in a few seconds.
func buildFastScaleEPUB(tb testing.TB, title, body string) []byte {
	tb.Helper()
	var buf bytes.Buffer
	buf.Grow(1024 + len(title) + len(body))
	zw := zip.NewWriter(&buf)
	addStore := func(name, content string) {
		hdr := &zip.FileHeader{
			Name:   name,
			Method: zip.Store,
		}
		w, err := zw.CreateHeader(hdr)
		if err != nil {
			tb.Fatal(err)
		}
		if _, err := w.Write([]byte(content)); err != nil {
			tb.Fatal(err)
		}
	}
	addStore("mimetype", "application/epub+zip")
	addStore("META-INF/container.xml", `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`)
	addStore("OEBPS/content.opf", `<?xml version="1.0" encoding="utf-8"?><package xmlns="http://www.idpf.org/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>`+title+`</dc:title></metadata><manifest><item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/></spine></package>`)
	addStore("OEBPS/c1.xhtml", `<html xmlns="http://www.w3.org/1999/xhtml"><body><p>`+body+`</p></body></html>`)
	if err := zw.Close(); err != nil {
		tb.Fatal(err)
	}
	return buf.Bytes()
}

func buildFastScaleCBZ(tb testing.TB, pngBytes []byte) []byte {
	tb.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	hdr := &zip.FileHeader{Name: "01.png", Method: zip.Store}
	w, err := zw.CreateHeader(hdr)
	if err != nil {
		tb.Fatal(err)
	}
	if _, err := w.Write(pngBytes); err != nil {
		tb.Fatal(err)
	}
	if err := zw.Close(); err != nil {
		tb.Fatal(err)
	}
	return buf.Bytes()
}

func fastHashBytes(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

// legacySearchLibraryContent replicates the exact pre-Round-2 HTTP handler
// (64 books/batch, no cross-book inverted index, no empty-batch coalescing)
// on the same real storage.DB, uploads directory, and bookrender.Engine.
func legacySearchLibraryContent(h *BooksHandler) gin.HandlerFunc {
	return func(c *gin.Context) {
		c.Header("Cache-Control", "no-store")
		query, ok := bookSearchQuery(c)
		if !ok {
			return
		}
		cursor := c.Query("cursor")
		if len(cursor) > 512 || !utf8.ValidString(cursor) || strings.ContainsRune(cursor, 0) {
			response.BadRequest(c, "搜索游标无效")
			return
		}
		limit := librarySearchBookLimit
		if raw, present := c.GetQuery("limit"); present {
			n, err := strconv.Atoi(raw)
			if err != nil || n < 1 || n > librarySearchBookLimit {
				response.BadRequest(c, fmt.Sprintf("每页匹配书籍数应在 1 到 %d 之间", librarySearchBookLimit))
				return
			}
			limit = n
		}
		ctx := c.Request.Context()
		if ctx.Err() != nil {
			return
		}
		if h.contentSearchSem != nil {
			select {
			case h.contentSearchSem <- struct{}{}:
				defer func() { <-h.contentSearchSem }()
			default:
				c.Header("Retry-After", "1")
				c.JSON(http.StatusTooManyRequests, gin.H{"error": "搜索繁忙，请稍后重试"})
				return
			}
		}
		books, next, err := h.db.ListBooksByCursor(storage.PersonalLibrary, cursor, legacyLibrarySearchBatchSize)
		if err != nil {
			response.InternalError(c, "获取书库失败")
			return
		}
		page := librarySearchPage{Books: []libraryBookMatches{}, NextCursor: next}
		deadline := time.Now().Add(librarySearchBatchBudget)
		for i := range books {
			if ctx.Err() != nil {
				return
			}
			if i > 0 && (len(page.Books) == limit || time.Now().After(deadline)) {
				page.NextCursor = books[i-1].ID
				break
			}
			h.searchLibraryBook(ctx, &books[i], query, &page)
			page.Scanned++
		}
		if ctx.Err() == nil {
			c.JSON(http.StatusOK, page)
		}
	}
}

type libraryHTTPRunResult struct {
	Books           []libraryBookMatches
	Requests        int
	Scanned         int
	Failed          int
	TimedOut        int
	NoText          int
	SkippedSections int
	Elapsed         time.Duration
}

func runLibrarySearchHTTPAllPages(tb testing.TB, r *gin.Engine, endpoint, query string, limit int) libraryHTTPRunResult {
	tb.Helper()
	var res libraryHTTPRunResult
	res.Books = []libraryBookMatches{}
	cursor := ""
	started := time.Now()
	for {
		params := url.Values{
			"q":      {query},
			"cursor": {cursor},
			"limit":  {strconv.Itoa(limit)},
		}
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, endpoint+"?"+params.Encode(), nil)
		r.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			tb.Fatalf("GET %s?%s status=%d body=%s", endpoint, params.Encode(), rec.Code, rec.Body.String())
		}
		var page librarySearchPage
		if err := json.Unmarshal(rec.Body.Bytes(), &page); err != nil {
			tb.Fatalf("decode page: %v", err)
		}
		res.Requests++
		res.Books = append(res.Books, page.Books...)
		res.Scanned += page.Scanned
		res.Failed += page.Failed
		res.TimedOut += page.TimedOut
		res.NoText += page.NoText
		res.SkippedSections += page.SkippedSections
		if page.NextCursor == "" {
			break
		}
		if page.NextCursor <= cursor {
			tb.Fatalf("cursor did not advance: prev=%q next=%q", cursor, page.NextCursor)
		}
		cursor = page.NextCursor
	}
	res.Elapsed = time.Since(started)
	return res
}

type scaleLibraryFixture struct {
	db             *storage.DB
	uploadDir      string
	totalBooks     int
	expectedNoText int
	books          []models.Book
}

func setup10KBookLibraryFixture(tb testing.TB) *scaleLibraryFixture {
	tb.Helper()
	const totalBooks = 10000

	tmp := tb.TempDir()
	uploadDir := filepath.Join(tmp, "uploads")
	if err := os.MkdirAll(uploadDir, 0755); err != nil {
		tb.Fatal(err)
	}
	db, err := storage.Open(filepath.Join(tmp, "data.db"))
	if err != nil {
		tb.Fatal(err)
	}
	tb.Cleanup(func() { _ = db.Close() })

	// Minimal 1x1 PNG for CBZ books (constructed inline so both *testing.T and *testing.B work).
	cbzPNG := []byte{
		0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
		0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
		0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
		0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde,
		0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41, 0x54,
		0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00, 0x00,
		0x03, 0x01, 0x01, 0x00, 0x18, 0xdd, 0x8d, 0xb0,
		0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44,
		0xae, 0x42, 0x60, 0x82,
	}
	cbzBytes := buildFastScaleCBZ(tb, cbzPNG)

	specialBodies := map[int]string{
		5:    "卷首笔记：一头沉默的鲸穿过冷静的洋流。",
		12:   "Front section discusses Quantum mechanics and wave interference.",
		42:   "岸边记录了春分时节的潮汐变化。",
		88:   "航海家展开古老的深海星图寻找航线。",
		500:  "Signal AuroraHorizon detected at dawn station alpha.",
		1500: "Signal AuroraHorizon detected at ridge station beta.",
		2500: "Middle monograph on Quantum entanglement in optical lattices.",
		3000: "Signal AuroraHorizon detected at basin station gamma.",
		4000: "Signal AuroraHorizon detected at valley station delta.",
		4999: "中段摘录：远处浮现巨鲸的背脊。",
		5000: "Center essay comparing classical and QUANTUM computing.",
		5123: "天文观测志：月相牵引着午夜的潮汐。",
		5500: "Signal AuroraHorizon detected at canyon station epsilon.",
		6500: "Signal AuroraHorizon detected at harbor station zeta.",
		6789: "藏馆珍本收录了一幅完整的深海星图。",
		7500: "Late chapter reviewing quantum error correction codes.",
		7700: "Signal AuroraHorizon detected at plateau station eta.",
		8500: "Signal AuroraHorizon detected at cape station theta.",
		9200: "Signal AuroraHorizon detected at lighthouse station iota.",
		9800: "Signal AuroraHorizon detected at observatory station kappa.",
		9988: "终章尾声：退去的潮汐留下了细沙。",
		9991: "卷末附录重新校订了深海星图的坐标。",
		9995: "尾声手记：夜色中仍有鲸歌回响。",
		9998: "Epilogue notes on Quantum thermodynamics.",
	}
	cbzIndices := map[int]bool{
		100: true, 1100: true, 2100: true, 3100: true, 4100: true,
		5100: true, 6100: true, 7100: true, 8100: true, 9100: true,
	}

	books := make([]models.Book, totalBooks)
	now := time.Now().UTC()

	// Write all 10,000 real EPUB/CBZ files in parallel.
	workers := min(max(runtime.GOMAXPROCS(0), 2), 8)
	var wg sync.WaitGroup
	errCh := make(chan error, workers)
	chunk := (totalBooks + workers - 1) / workers
	for w := range workers {
		start := w * chunk
		end := min(start+chunk, totalBooks)
		if start >= end {
			continue
		}
		wg.Add(1)
		go func(lo, hi int) {
			defer wg.Done()
			for i := lo; i < hi; i++ {
				id := fmt.Sprintf("bk-%05d", i)
				var (
					filename string
					format   string
					data     []byte
				)
				if cbzIndices[i] {
					filename = id + ".cbz"
					format = "cbz"
					// Vary a trailing comment/pad? Even simpler: each CBZ has a unique filename + unique tiny entry name.
					var buf bytes.Buffer
					zw := zip.NewWriter(&buf)
					hdr := &zip.FileHeader{Name: fmt.Sprintf("p%05d.png", i), Method: zip.Store}
					fw, err := zw.CreateHeader(hdr)
					if err != nil {
						errCh <- err
						return
					}
					if _, err := fw.Write(cbzPNG); err != nil {
						errCh <- err
						return
					}
					if err := zw.Close(); err != nil {
						errCh <- err
						return
					}
					data = buf.Bytes()
					_ = cbzBytes
				} else {
					filename = id + ".epub"
					format = "epub"
					body := specialBodies[i]
					if body == "" {
						body = fmt.Sprintf("普通藏书正文第 %05d 卷，记录日常文献与平实叙述。", i)
					}
					data = buildFastScaleEPUB(tb, "藏书 "+id, body)
				}
				if err := os.WriteFile(filepath.Join(uploadDir, filename), data, 0600); err != nil {
					errCh <- err
					return
				}
				books[i] = models.Book{
					ID:              id,
					UserID:          storage.PersonalLibrary,
					Title:           "藏书 " + id,
					Filename:        filename,
					Format:          format,
					Size:            int64(len(data)),
					ContentHash:     fastHashBytes(data),
					ProcessingState: models.BookProcessingReady,
					CreatedAt:       now,
				}
			}
		}(start, end)
	}
	wg.Wait()
	close(errCh)
	for writeErr := range errCh {
		tb.Fatalf("seed upload files: %v", writeErr)
	}

	// Bulk-seed all 10,000 books into bbolt in a single write transaction so fixture
	// creation finishes in milliseconds instead of 10,000 individual fsyncs.
	if err := db.Update(func(tx *bbolt.Tx) error {
		booksB := tx.Bucket(storage.BooksBucket)
		idxB := tx.Bucket(storage.UserBooksIndex)
		contentB := tx.Bucket(storage.BookContentIndex)
		for i := range books {
			raw, marshalErr := books[i].MarshalDB()
			if marshalErr != nil {
				return marshalErr
			}
			if putErr := booksB.Put([]byte(books[i].ID), raw); putErr != nil {
				return putErr
			}
			if putErr := idxB.Put([]byte(storage.PersonalLibrary+":"+books[i].ID), nil); putErr != nil {
				return putErr
			}
			if putErr := contentB.Put([]byte(storage.PersonalLibrary+"\x00"+books[i].ContentHash), []byte(books[i].ID)); putErr != nil {
				return putErr
			}
		}
		return nil
	}); err != nil {
		tb.Fatalf("bulk seed 10k books: %v", err)
	}

	return &scaleLibraryFixture{
		db:             db,
		uploadDir:      uploadDir,
		totalBooks:     totalBooks,
		expectedNoText: len(cbzIndices),
		books:          books,
	}
}

func indexFixtureLibrary(tb testing.TB, h *BooksHandler, fix *scaleLibraryFixture) time.Duration {
	tb.Helper()
	started := time.Now()
	workers := min(max(runtime.GOMAXPROCS(0), 2), 8)
	chunk := (len(fix.books) + workers - 1) / workers
	var wg sync.WaitGroup
	errCh := make(chan error, workers)
	for w := range workers {
		start := w * chunk
		end := min(start+chunk, len(fix.books))
		if start >= end {
			continue
		}
		wg.Add(1)
		go func(lo, hi int) {
			defer wg.Done()
			for i := lo; i < hi; i++ {
				b := fix.books[i]
				filename := b.Filename
				if err := h.renderEngine.IndexBookForLibrarySearch(context.Background(), &b, func() (*os.File, error) {
					f, _, openErr := h.openUploadFile(filename)
					return f, openErr
				}); err != nil {
					errCh <- fmt.Errorf("index %s: %w", b.ID, err)
					return
				}
			}
		}(start, end)
	}
	wg.Wait()
	close(errCh)
	for idxErr := range errCh {
		tb.Fatal(idxErr)
	}
	if err := h.renderEngine.FlushLibrarySearchIndex(); err != nil {
		tb.Fatalf("FlushLibrarySearchIndex: %v", err)
	}
	return time.Since(started)
}

func primeLegacyPerBookSearchIndexes(tb testing.TB, h *BooksHandler, fix *scaleLibraryFixture) time.Duration {
	tb.Helper()
	started := time.Now()
	// Run sequentially to avoid diskCache ledger / fsync lock contention during 10k-book priming.
	for i := range fix.books {
		b := fix.books[i]
		if b.Format == "cbz" {
			continue
		}
		filename := b.Filename
		err := h.renderEngine.SearchContentLimitedWithOpener(
			context.Background(),
			&b,
			func() (*os.File, error) {
				f, _, openErr := h.openUploadFile(filename)
				return f, openErr
			},
			"不存在的暗物质词条",
			librarySearchMatchLimit,
			func(bookrender.ContentSearchEvent) error { return nil },
		)
		if err != nil {
			tb.Fatalf("prime legacy %s: %v", b.ID, err)
		}
	}
	return time.Since(started)
}

func TestLibrarySearchHTTP10KBooksOldVsNew(t *testing.T) {
	gin.SetMode(gin.TestMode)
	setupStart := time.Now()
	fix := setup10KBookLibraryFixture(t)
	t.Logf("Seeded %d real books (%d EPUB + %d CBZ) in %v",
		fix.totalBooks, fix.totalBooks-fix.expectedNoText, fix.expectedNoText, time.Since(setupStart))

	legacyCacheDir := filepath.Join(t.TempDir(), "legacy-render-cache")
	newCacheDir := filepath.Join(t.TempDir(), "new-render-cache")

	newRouterForCache := func(cacheDir string) (*gin.Engine, *BooksHandler) {
		cfg := &config.Config{
			UploadDir:           fix.uploadDir,
			RenderCacheDir:      cacheDir,
			RenderCacheMaxBytes: 256 << 20,
		}
		h := NewBooksHandler(cfg, fix.db)
		r := gin.New()
		r.GET("/api/books/content-search", h.SearchLibraryContent)
		r.GET("/api/books/content-search-legacy", legacySearchLibraryContent(h))
		return r, h
	}

	type queryCase struct {
		name          string
		query         string
		limit         int
		wantBooks     int
		wantMaxReqs   int
		wantMinLegacy int
	}
	cases := []queryCase{
		{name: "1-char CJK", query: "鲸", limit: 8, wantBooks: 3, wantMaxReqs: 4, wantMinLegacy: 157},
		{name: "2-char CJK", query: "潮汐", limit: 8, wantBooks: 3, wantMaxReqs: 4, wantMinLegacy: 157},
		{name: "4-char CJK", query: "深海星图", limit: 8, wantBooks: 3, wantMaxReqs: 4, wantMinLegacy: 157},
		{name: "English lower", query: "quantum", limit: 8, wantBooks: 5, wantMaxReqs: 4, wantMinLegacy: 157},
		{name: "English UPPER", query: "QUANTUM", limit: 8, wantBooks: 5, wantMaxReqs: 4, wantMinLegacy: 157},
		{name: "Multi-page 10 hits (limit=8)", query: "AuroraHorizon", limit: 8, wantBooks: 10, wantMaxReqs: 4, wantMinLegacy: 157},
		{name: "Zero hits", query: "不存在的暗物质词条", limit: 8, wantBooks: 0, wantMaxReqs: 4, wantMinLegacy: 157},
	}

	// 1. Legacy 64/batch baseline (real HTTP handler on 10,000 books with warm per-book search-index.bin).
	legacyRouter, legacyHandler := newRouterForCache(legacyCacheDir)
	primeDur := primeLegacyPerBookSearchIndexes(t, legacyHandler, fix)
	t.Logf("Primed legacy per-book search-index.bin for %d books in %v", fix.totalBooks, primeDur)

	oldResults := make([]libraryHTTPRunResult, len(cases))
	for i, tc := range cases {
		res := runLibrarySearchHTTPAllPages(t, legacyRouter, "/api/books/content-search-legacy", tc.query, tc.limit)
		if res.Requests < tc.wantMinLegacy {
			_ = legacyHandler.Close(context.Background())
			t.Fatalf("legacy %q requests = %d, want >= %d", tc.query, res.Requests, tc.wantMinLegacy)
		}
		if res.Scanned != fix.totalBooks || res.NoText != fix.expectedNoText || res.Failed != 0 || len(res.Books) != tc.wantBooks {
			_ = legacyHandler.Close(context.Background())
			t.Fatalf("legacy %q unexpected result: scanned=%d noText=%d failed=%d hits=%d",
				tc.query, res.Scanned, res.NoText, res.Failed, len(res.Books))
		}
		oldResults[i] = res
	}
	closeCtx1, cancel1 := context.WithTimeout(context.Background(), 15*time.Second)
	if err := legacyHandler.Close(closeCtx1); err != nil {
		cancel1()
		t.Fatalf("legacyHandler.Close: %v", err)
	}
	cancel1()

	// 2. Cold / unindexed new handler baseline (empty cache, no index.bin) vs indexed & restarted index.bin.
	coldRouter, coldHandler := newRouterForCache("")
	coldUnindexed := runLibrarySearchHTTPAllPages(t, coldRouter, "/api/books/content-search", "潮汐", 8)
	if coldUnindexed.Scanned != fix.totalBooks || coldUnindexed.NoText != fix.expectedNoText ||
		coldUnindexed.Failed != 0 || !reflect.DeepEqual(coldUnindexed.Books, oldResults[1].Books) {
		_ = coldHandler.Close(context.Background())
		t.Fatalf("cold unindexed new search mismatch: scanned=%d noText=%d failed=%d hits=%d",
			coldUnindexed.Scanned, coldUnindexed.NoText, coldUnindexed.Failed, len(coldUnindexed.Books))
	}
	t.Logf("[NEW Cold/Unindexed (no index.bin)] query=%q | reqs=%d | elapsed=%v | hits=%d | exact_match=true",
		"潮汐", coldUnindexed.Requests, coldUnindexed.Elapsed, len(coldUnindexed.Books))
	_ = coldHandler.Close(context.Background())

	// 3. Build persistent library-search-index/index.bin, close Engine, then restart brand-new Engine from disk!
	_, builderHandler := newRouterForCache(newCacheDir)
	indexDur := indexFixtureLibrary(t, builderHandler, fix)
	t.Logf("Indexed %d books into persistent library inverted index in %v", fix.totalBooks, indexDur)
	closeCtx2, cancel2 := context.WithTimeout(context.Background(), 15*time.Second)
	if err := builderHandler.Close(closeCtx2); err != nil {
		cancel2()
		t.Fatalf("builderHandler.Close: %v", err)
	}
	cancel2()

	indexBinPath := filepath.Join(newCacheDir, "library-search-index", "index.bin")
	st, err := os.Stat(indexBinPath)
	if err != nil || st.Size() <= 0 {
		t.Fatalf("expected persisted library index at %s, err=%v", indexBinPath, err)
	}

	restartedRouter, restartedHandler := newRouterForCache(newCacheDir)
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = restartedHandler.Close(ctx)
	})
	stats := restartedHandler.renderEngine.LibrarySearchIndexStats()
	if stats.ActiveBooks != fix.totalBooks-fix.expectedNoText || stats.NoTextBooks != fix.expectedNoText ||
		stats.IndexedBooks != fix.totalBooks || stats.DiskBytes <= 0 || stats.CorruptFallbackCount != 0 {
		t.Fatalf("unexpected restarted libIndex stats: %+v", stats)
	}
	t.Logf("[RESTARTED index.bin] indexed=%d active=%d noText=%d terms=%d diskBytes=%d estMemBytes=%d",
		stats.IndexedBooks, stats.ActiveBooks, stats.NoTextBooks, stats.TermCount, stats.DiskBytes, stats.EstimatedMemoryBytes)

	// Reclaim builder/priming garbage before measuring warm HTTP latencies.
	runtime.GC()

	// 4. Run all queries on restarted Engine and verify exact equality & request/latency improvements.
	for i, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			oldRes := oldResults[i]
			newRes := runLibrarySearchHTTPAllPages(t, restartedRouter, "/api/books/content-search", tc.query, tc.limit)

			if newRes.Requests > tc.wantMaxReqs {
				t.Fatalf("new requests = %d, want <= %d (elapsed=%v)", newRes.Requests, tc.wantMaxReqs, newRes.Elapsed)
			}
			if newRes.Scanned != fix.totalBooks {
				t.Fatalf("scanned mismatch: new=%d want=%d", newRes.Scanned, fix.totalBooks)
			}
			if newRes.NoText != fix.expectedNoText {
				t.Fatalf("no_text mismatch: new=%d want=%d", newRes.NoText, fix.expectedNoText)
			}
			if newRes.Failed != 0 {
				t.Fatalf("unexpected failed count: %d", newRes.Failed)
			}
			if len(newRes.Books) != tc.wantBooks {
				t.Fatalf("matched books = %d, want %d", len(newRes.Books), tc.wantBooks)
			}
			if !reflect.DeepEqual(oldRes.Books, newRes.Books) {
				t.Fatalf("result mismatch between legacy and new!\nold=%+v\nnew=%+v", oldRes.Books, newRes.Books)
			}
			speedup := float64(oldRes.Elapsed) / float64(max(newRes.Elapsed, time.Nanosecond))
			t.Logf("[10K HTTP COMPARE %-28s] query=%q | OLD: %3d reqs, %10v | NEW: %d reqs, %10v | speedup=%.1fx | hits=%d | exact_match=true",
				tc.name, tc.query, oldRes.Requests, oldRes.Elapsed, newRes.Requests, newRes.Elapsed, speedup, len(newRes.Books))
		})
	}
}

func TestLibrarySearchLifecycleUploadUpdateDeleteAndCorruptFallback(t *testing.T) {
	gin.SetMode(gin.TestMode)
	tmp := t.TempDir()
	uploadDir := filepath.Join(tmp, "uploads")
	cacheDir := filepath.Join(tmp, "render-cache")
	if err := os.MkdirAll(uploadDir, 0755); err != nil {
		t.Fatal(err)
	}
	db, err := storage.Open(filepath.Join(tmp, "data.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })

	newServer := func() (*gin.Engine, *BooksHandler) {
		cfg := &config.Config{
			UploadDir:           uploadDir,
			RenderCacheDir:      cacheDir,
			RenderCacheMaxBytes: 64 << 20,
		}
		h := NewBooksHandler(cfg, db)
		r := gin.New()
		r.POST("/api/books", h.Upload)
		r.PATCH("/api/books/:id", h.Update)
		r.DELETE("/api/books/:id", h.Delete)
		r.GET("/api/books/content-search", h.SearchLibraryContent)
		return r, h
	}

	r1, h1 := newServer()

	// 1. Upload auto-indexing: upload a valid EPUB via HTTP POST -> background processor marks ready AND indexes into libIndex.
	epubUpload := buildFastScaleEPUB(t, "星际日志", "上传后自动建立倒排索引：云端星舰启航。")
	uploadRec := httptest.NewRecorder()
	uploadReq := newMultipartUploadRequest(t, "starship.epub", epubUpload)
	r1.ServeHTTP(uploadRec, uploadReq)
	if uploadRec.Code != http.StatusOK {
		_ = h1.Close(context.Background())
		t.Fatalf("upload failed: %d %s", uploadRec.Code, uploadRec.Body.String())
	}
	var uploaded models.Book
	if err := json.Unmarshal(uploadRec.Body.Bytes(), &uploaded); err != nil {
		_ = h1.Close(context.Background())
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		b, err := db.GetBookForUser(uploaded.ID, storage.PersonalLibrary)
		if err != nil {
			_ = h1.Close(context.Background())
			t.Fatal(err)
		}
		if b != nil && b.ProcessingState == models.BookProcessingReady &&
			h1.renderEngine.LibrarySearchIndexStats().ActiveBooks >= 1 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if got := h1.renderEngine.LibrarySearchIndexStats().ActiveBooks; got != 1 {
		_ = h1.Close(context.Background())
		t.Fatalf("expected upload background worker to auto-index book, ActiveBooks=%d", got)
	}
	upRes := runLibrarySearchHTTPAllPages(t, r1, "/api/books/content-search", "云端星舰", 8)
	if len(upRes.Books) != 1 || upRes.Books[0].BookID != uploaded.ID || upRes.Books[0].Title != "星际日志" {
		_ = h1.Close(context.Background())
		t.Fatalf("uploaded book search mismatch: %+v", upRes)
	}

	// 2. Update metadata (PATCH title) & update file edition (new ContentHash) -> search reflects latest title and content.
	patchBody := strings.NewReader(`{"title":"星际日志修订版"}`)
	patchRec := httptest.NewRecorder()
	patchReq := httptest.NewRequest(http.MethodPatch, "/api/books/"+uploaded.ID, patchBody)
	patchReq.Header.Set("Content-Type", "application/json")
	r1.ServeHTTP(patchRec, patchReq)
	if patchRec.Code != http.StatusOK {
		_ = h1.Close(context.Background())
		t.Fatalf("PATCH title failed: %d %s", patchRec.Code, patchRec.Body.String())
	}
	patchedRes := runLibrarySearchHTTPAllPages(t, r1, "/api/books/content-search", "云端星舰", 8)
	if len(patchedRes.Books) != 1 || patchedRes.Books[0].Title != "星际日志修订版" {
		_ = h1.Close(context.Background())
		t.Fatalf("PATCH title not reflected in search: %+v", patchedRes)
	}

	// Replace book content & hash (simulating reparse/file replacement).
	revisedEPUB := buildFastScaleEPUB(t, "星际日志修订版", "修订后新正文：猎户座脉冲星。")
	if err := os.WriteFile(filepath.Join(uploadDir, uploaded.Filename), revisedEPUB, 0600); err != nil {
		_ = h1.Close(context.Background())
		t.Fatal(err)
	}
	if _, err := db.UpdateBook(uploaded.ID, storage.PersonalLibrary, func(b *models.Book) bool {
		b.ContentHash = fastHashBytes(revisedEPUB)
		b.Size = int64(len(revisedEPUB))
		return true
	}); err != nil {
		_ = h1.Close(context.Background())
		t.Fatal(err)
	}
	// Even before calling PurgeBook, ContentHash mismatch falls back conservatively to re-scan & re-index.
	oldWordRes := runLibrarySearchHTTPAllPages(t, r1, "/api/books/content-search", "云端星舰", 8)
	if len(oldWordRes.Books) != 0 {
		_ = h1.Close(context.Background())
		t.Fatalf("stale keyword still matched after content update: %+v", oldWordRes)
	}
	newWordRes := runLibrarySearchHTTPAllPages(t, r1, "/api/books/content-search", "脉冲星", 8)
	if len(newWordRes.Books) != 1 || newWordRes.Books[0].BookID != uploaded.ID {
		_ = h1.Close(context.Background())
		t.Fatalf("updated content not matched: %+v", newWordRes)
	}

	// 3. Delete book -> cleans up libIndex and disappears from search.
	delRec := httptest.NewRecorder()
	r1.ServeHTTP(delRec, httptest.NewRequest(http.MethodDelete, "/api/books/"+uploaded.ID, nil))
	if delRec.Code != http.StatusOK {
		_ = h1.Close(context.Background())
		t.Fatalf("DELETE failed: %d %s", delRec.Code, delRec.Body.String())
	}
	if got := h1.renderEngine.LibrarySearchIndexStats().ActiveBooks; got != 0 {
		_ = h1.Close(context.Background())
		t.Fatalf("expected ActiveBooks=0 after DELETE, got %d", got)
	}
	afterDel := runLibrarySearchHTTPAllPages(t, r1, "/api/books/content-search", "脉冲星", 8)
	if len(afterDel.Books) != 0 || afterDel.Scanned != 0 {
		_ = h1.Close(context.Background())
		t.Fatalf("deleted book still present: %+v", afterDel)
	}

	// 4. Partially unindexed mixed library (indexed + unindexed + legacy unhashed) -> limit=2 stable pagination.
	const mixedTotal = 20
	wantMatchIDs := make([]string, 0, 9)
	for i := range mixedTotal {
		id := fmt.Sprintf("mix-%02d", i)
		filename := id + ".epub"
		hasNeedle := i%2 == 0 && i < 18 // 9 matches: mix-00, 02, 04, 06, 08, 10, 12, 14, 16
		body := fmt.Sprintf("Mixed library entry %02d baseline prose.", i)
		if hasNeedle {
			body += " 星海灯塔信号。"
			wantMatchIDs = append(wantMatchIDs, id)
		}
		data := buildFastScaleEPUB(t, "Mixed "+id, body)
		if err := os.WriteFile(filepath.Join(uploadDir, filename), data, 0600); err != nil {
			_ = h1.Close(context.Background())
			t.Fatal(err)
		}
		hash := fastHashBytes(data)
		if i == 4 || i == 12 {
			// Legacy unhashed books must conservatively fall back and stay in exact ID order.
			hash = ""
		}
		book := &models.Book{
			ID:              id,
			UserID:          storage.PersonalLibrary,
			Title:           "Mixed " + id,
			Filename:        filename,
			Format:          "epub",
			Size:            int64(len(data)),
			ContentHash:     hash,
			ProcessingState: models.BookProcessingReady,
			CreatedAt:       time.Now().UTC(),
		}
		if err := db.CreateBook(book); err != nil {
			_ = h1.Close(context.Background())
			t.Fatal(err)
		}
		// Pre-index only half of the hashed books so indexed & unindexed books are interleaved.
		if hash != "" && i%3 == 0 {
			fn := filename
			if err := h1.renderEngine.IndexBookForLibrarySearch(context.Background(), book, func() (*os.File, error) {
				f, _, openErr := h1.openUploadFile(fn)
				return f, openErr
			}); err != nil {
				_ = h1.Close(context.Background())
				t.Fatalf("pre-index %s: %v", id, err)
			}
		}
	}

	mixedRes := runLibrarySearchHTTPAllPages(t, r1, "/api/books/content-search", "星海灯塔", 2)
	if mixedRes.Scanned != mixedTotal || mixedRes.Failed != 0 {
		_ = h1.Close(context.Background())
		t.Fatalf("mixed pagination scanned=%d failed=%d want scanned=%d", mixedRes.Scanned, mixedRes.Failed, mixedTotal)
	}
	if mixedRes.Requests != 5 {
		_ = h1.Close(context.Background())
		t.Fatalf("mixed pagination (9 hits, limit=2) requests = %d, want 5", mixedRes.Requests)
	}
	gotIDs := make([]string, 0, len(mixedRes.Books))
	for _, b := range mixedRes.Books {
		gotIDs = append(gotIDs, b.BookID)
	}
	if !slices.Equal(gotIDs, wantMatchIDs) {
		_ = h1.Close(context.Background())
		t.Fatalf("mixed pagination order/completeness mismatch: got=%v want=%v", gotIDs, wantMatchIDs)
	}

	// Flush index.bin, close h1, corrupt index.bin, and restart -> 0 errors + 100% exact fallback!
	if err := h1.Close(context.Background()); err != nil {
		t.Fatalf("h1.Close: %v", err)
	}
	indexBinPath := filepath.Join(cacheDir, "library-search-index", "index.bin")
	rawIdx, err := os.ReadFile(indexBinPath)
	if err != nil || len(rawIdx) < 16 {
		t.Fatalf("expected persisted index.bin before corruption test: len=%d err=%v", len(rawIdx), err)
	}
	rawIdx[len(rawIdx)-1] ^= 0xAA
	if err := os.WriteFile(indexBinPath, rawIdx[:len(rawIdx)-2], 0600); err != nil {
		t.Fatal(err)
	}

	r2, h2 := newServer()
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = h2.Close(ctx)
	})
	if got := h2.renderEngine.LibrarySearchIndexStats().CorruptFallbackCount; got == 0 {
		t.Fatalf("expected CorruptFallbackCount > 0 after corrupt index.bin, got %d", got)
	}
	corruptRes := runLibrarySearchHTTPAllPages(t, r2, "/api/books/content-search", "星海灯塔", 2)
	if corruptRes.Scanned != mixedTotal || corruptRes.Failed != 0 || !reflect.DeepEqual(corruptRes.Books, mixedRes.Books) {
		t.Fatalf("corrupt fallback mismatch: got=%+v want=%+v", corruptRes, mixedRes)
	}

	// 5. Mid-request context.Cancel aborts immediately without hanging or writing partial JSON.
	cancelCtx, cancel := context.WithCancel(context.Background())
	cancel()
	cancelRec := httptest.NewRecorder()
	cancelReq := httptest.NewRequest(http.MethodGet, "/api/books/content-search?q="+url.QueryEscape("星海灯塔"), nil).WithContext(cancelCtx)
	r2.ServeHTTP(cancelRec, cancelReq)
	if cancelRec.Body.Len() != 0 {
		t.Fatalf("expected empty body after canceled request, got %q", cancelRec.Body.String())
	}

	// Also verify mid-flight cancellation while scanning unindexed books aborts promptly.
	for i := range mixedTotal {
		_ = h2.renderEngine.PurgeBook(fmt.Sprintf("mix-%02d", i))
	}
	liveCtx, liveCancel := context.WithCancel(context.Background())
	liveRec := httptest.NewRecorder()
	done := make(chan struct{})
	go func() {
		defer close(done)
		r2.ServeHTTP(liveRec, httptest.NewRequest(http.MethodGet, "/api/books/content-search?q=prose", nil).WithContext(liveCtx))
	}()
	time.Sleep(time.Millisecond)
	liveCancel()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("mid-flight canceled library search did not abort promptly")
	}
	if liveRec.Body.Len() > 0 {
		var partial librarySearchPage
		if err := json.Unmarshal(liveRec.Body.Bytes(), &partial); err != nil {
			t.Fatalf("mid-flight cancel produced corrupt JSON: %v body=%q", err, liveRec.Body.String())
		}
	}
}

func BenchmarkLibrarySearchHTTP10K(b *testing.B) {
	gin.SetMode(gin.TestMode)
	fix := setup10KBookLibraryFixture(b)

	legacyCacheDir := filepath.Join(b.TempDir(), "bench-legacy-cache")
	newCacheDir := filepath.Join(b.TempDir(), "bench-new-cache")

	makeHandler := func(cacheDir string) (*gin.Engine, *BooksHandler) {
		cfg := &config.Config{
			UploadDir:           fix.uploadDir,
			RenderCacheDir:      cacheDir,
			RenderCacheMaxBytes: 256 << 20,
		}
		h := NewBooksHandler(cfg, fix.db)
		r := gin.New()
		r.GET("/api/books/content-search", h.SearchLibraryContent)
		r.GET("/api/books/content-search-legacy", legacySearchLibraryContent(h))
		return r, h
	}

	legacyRouter, legacyHandler := makeHandler(legacyCacheDir)
	b.Cleanup(func() { _ = legacyHandler.Close(context.Background()) })
	_ = primeLegacyPerBookSearchIndexes(b, legacyHandler, fix)

	_, builderHandler := makeHandler(newCacheDir)
	_ = indexFixtureLibrary(b, builderHandler, fix)
	if err := builderHandler.Close(context.Background()); err != nil {
		b.Fatal(err)
	}
	newRouter, newHandler := makeHandler(newCacheDir)
	b.Cleanup(func() { _ = newHandler.Close(context.Background()) })

	b.Run("Legacy64BatchWarm", func(b *testing.B) {
		b.ReportAllocs()
		var totalReqs int64
		for b.Loop() {
			res := runLibrarySearchHTTPAllPages(b, legacyRouter, "/api/books/content-search-legacy", "潮汐", 8)
			if len(res.Books) != 3 || res.Scanned != fix.totalBooks {
				b.Fatalf("unexpected legacy result: hits=%d scanned=%d", len(res.Books), res.Scanned)
			}
			totalReqs += int64(res.Requests)
		}
		b.ReportMetric(float64(totalReqs)/float64(b.N), "http-reqs/op")
	})

	b.Run("NewInvertedIndexPostRestart", func(b *testing.B) {
		b.ReportAllocs()
		var totalReqs int64
		for b.Loop() {
			res := runLibrarySearchHTTPAllPages(b, newRouter, "/api/books/content-search", "潮汐", 8)
			if len(res.Books) != 3 || res.Scanned != fix.totalBooks || res.Requests != 1 {
				b.Fatalf("unexpected new result: hits=%d scanned=%d reqs=%d", len(res.Books), res.Scanned, res.Requests)
			}
			totalReqs += int64(res.Requests)
		}
		b.ReportMetric(float64(totalReqs)/float64(b.N), "http-reqs/op")
	})
}
