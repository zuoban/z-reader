package bookrender

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"golang.org/x/net/html"

	"z-reader/backend/models"
)

func buildTestSimpleEPUB(t *testing.T, name string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), name)
	out, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	zw := zip.NewWriter(out)
	entries := []struct{ name, body string }{
		{"mimetype", "application/epub+zip"},
		{"META-INF/container.xml", `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`},
		{"OEBPS/content.opf", `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Cache Test</dc:title><dc:creator>Author A</dc:creator></metadata><manifest><item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/><item id="c2" href="ch2.xhtml" media-type="application/xhtml+xml"/><item id="img" href="cover.png" media-type="image/png"/></manifest><spine><itemref idref="c1"/><itemref idref="c2"/></spine></package>`},
		{"OEBPS/ch1.xhtml", `<html><body><p>Hello world one</p></body></html>`},
		{"OEBPS/ch2.xhtml", `<html><body><p>Hello world two</p></body></html>`},
		{"OEBPS/cover.png", "\x89PNG\r\n\x1a\n"},
	}
	for _, entry := range entries {
		w, err := zw.Create(entry.name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write([]byte(entry.body)); err != nil {
			t.Fatal(err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := out.Close(); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestEngineRawJSONAndValidatedCacheMemo(t *testing.T) {
	epubPath := buildTestSimpleEPUB(t, "raw.epub")
	pdfPath := buildTestTwoPagePDF(t)
	cacheDir := filepath.Join(t.TempDir(), "cache")
	engine := NewEngine(cacheDir, 64*1024*1024)
	defer engine.Close()

	if SchemaVersion() == "" {
		t.Fatal("expected non-empty SchemaVersion")
	}

	epubInfo, err := os.Stat(epubPath)
	if err != nil {
		t.Fatal(err)
	}
	epubBook := &models.Book{
		ID:          "epub-raw",
		Format:      "epub",
		Title:       "Cache Test",
		Author:      "Author A",
		ContentHash: "hash-epub-1",
	}
	if ResourceETag(epubBook, epubInfo, "cover.png") == "" {
		t.Fatal("expected non-empty ResourceETag")
	}

	openEPUB := func() (*os.File, error) { return os.Open(epubPath) }
	// Pre-canceled context returns error before opening file.
	canceled, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := engine.GetManifestJSON(canceled, epubBook, openEPUB); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled, got %v", err)
	}

	// Cold manifest build + warm cache hit via validatedCacheMemo.
	rawManifest, err := engine.GetManifestJSON(context.Background(), epubBook, openEPUB)
	if err != nil {
		t.Fatalf("GetManifestJSON cold: %v", err)
	}
	var manifest BookManifest
	if err := json.Unmarshal(rawManifest, &manifest); err != nil || len(manifest.Sections) != 2 {
		t.Fatalf("unexpected manifest JSON: %v, len=%d", err, len(manifest.Sections))
	}
	noOpen := func() (*os.File, error) {
		return nil, errors.New("should not open file on warm cache hit")
	}
	warmManifest, err := engine.GetManifestJSON(context.Background(), epubBook, noOpen)
	if err != nil || !bytes.Equal(rawManifest, warmManifest) {
		t.Fatalf("warm GetManifestJSON mismatch: %v", err)
	}

	// Metadata override patches title/author cleanly even on warm validatedCache hit.
	renamed := *epubBook
	renamed.Title = "Renamed Title"
	renamed.Author = "Author B"
	patchedRaw, err := engine.GetManifestJSON(context.Background(), &renamed, noOpen)
	if err != nil {
		t.Fatalf("patched GetManifestJSON: %v", err)
	}
	var patched BookManifest
	if err := json.Unmarshal(patchedRaw, &patched); err != nil || patched.Title != "Renamed Title" || patched.Author != "Author B" {
		t.Fatalf("unexpected patched manifest: %+v err=%v", patched, err)
	}

	// Invalid cached manifest JSON fails validation and triggers rebuild.
	epubKey, _ := BookCacheKeyForHash(epubBook)
	if err := engine.cache.WriteBytes(epubKey, "manifest.json", []byte("null")); err != nil {
		t.Fatal(err)
	}
	rebuilt, err := engine.GetManifestJSON(context.Background(), epubBook, openEPUB)
	if err != nil || !strings.Contains(string(rebuilt), "Cache Test") {
		t.Fatalf("expected manifest rebuild after null cache, got %s err=%v", rebuilt, err)
	}

	// Manifest without ContentHash takes file-stat path.
	noHashBook := *epubBook
	noHashBook.ID = "epub-nohash"
	noHashBook.ContentHash = ""
	if raw, err := engine.GetManifestJSON(context.Background(), &noHashBook, openEPUB); err != nil || !strings.Contains(string(raw), "Cache Test") {
		t.Fatalf("no-hash GetManifestJSON failed: %v", err)
	}

	// Section JSON: negative index, cold render, warm hit, legacy wrapped upgrade, null fallback, no-hash path.
	if _, err := engine.GetSectionJSON(epubBook, openEPUB, -1); !errors.Is(err, ErrSectionNotFound) {
		t.Fatalf("expected ErrSectionNotFound, got %v", err)
	}
	rawSec, err := engine.GetSectionJSON(epubBook, openEPUB, 0)
	if err != nil || !strings.Contains(string(rawSec), "Hello world one") {
		t.Fatalf("GetSectionJSON cold: %s err=%v", rawSec, err)
	}
	warmSec, err := engine.GetSectionJSON(epubBook, noOpen, 0)
	if err != nil || !bytes.Equal(rawSec, warmSec) {
		t.Fatalf("warm GetSectionJSON mismatch: %v", err)
	}
	var sec RenderedSection
	if err := json.Unmarshal(rawSec, &sec); err != nil {
		t.Fatal(err)
	}
	legacyBytes, _ := json.Marshal(SectionCachePayload{Section: sec, Blocks: []PlainBlock{{Index: 0, Text: "Hello world one"}}})
	if err := engine.cache.WriteBytes(epubKey, "sec-0.json", legacyBytes); err != nil {
		t.Fatal(err)
	}
	upgraded, err := engine.GetSectionJSON(epubBook, noOpen, 0)
	if err != nil || !strings.Contains(string(upgraded), "Hello world one") || strings.Contains(string(upgraded), `"blocks"`) {
		t.Fatalf("expected legacy section upgrade, got %s err=%v", upgraded, err)
	}
	if err := engine.cache.WriteBytes(epubKey, "sec-0.json", []byte("null")); err != nil {
		t.Fatal(err)
	}
	rebuiltSec, err := engine.GetSectionJSON(epubBook, openEPUB, 0)
	if err != nil || !strings.Contains(string(rebuiltSec), "Hello world one") {
		t.Fatalf("expected section rebuild after null cache, got %v", err)
	}
	if rawNoHash, err := engine.GetSectionJSON(&noHashBook, openEPUB, 0); err != nil || !strings.Contains(string(rawNoHash), "Hello world one") {
		t.Fatalf("no-hash GetSectionJSON failed: %v", err)
	}

	// Helpers on Engine: readFromDir, readSearchJSON, validateResourcePackage, PurgeBooks.
	var blocks []PlainBlock
	if !engine.cache.ReadSearchJSON(epubKey, "sec-0-search.json", &blocks) || len(blocks) == 0 {
		t.Fatalf("expected ReadSearchJSON to load indexed blocks, got %+v", blocks)
	}
	if _, ok := engine.cache.readEntry(epubKey, "sec-0.json", false, nil); !ok {
		t.Fatal("expected readEntry (readFromDir) hit")
	}
	epubFile, err := os.Open(epubPath)
	if err != nil {
		t.Fatal(err)
	}
	arch, err := openEPUBArchive(epubFile, epubInfo.Size())
	_ = epubFile.Close()
	if err != nil {
		t.Fatal(err)
	}
	if err := engine.validateResourcePackage(arch); err != nil {
		t.Fatalf("validateResourcePackage cold: %v", err)
	}
	if err := engine.validateResourcePackage(arch); err != nil {
		t.Fatalf("validateResourcePackage memo hit: %v", err)
	}
	badArch := epubArchive{opfPath: "bad.opf", opf: []byte("<broken")}
	if err := engine.validateResourcePackage(badArch); err == nil {
		t.Fatal("expected validateResourcePackage to fail on broken OPF")
	}

	// PDF page text JSON: validation, cold extraction, warm memo hit, null rebuild, ETag.
	pdfInfo, err := os.Stat(pdfPath)
	if err != nil {
		t.Fatal(err)
	}
	pdfBook := &models.Book{
		ID:          "pdf-raw",
		Format:      "pdf",
		Title:       "PDF Raw",
		ContentHash: "hash-pdf-1",
	}
	if PDFTextETag(pdfBook, pdfInfo, 0) == "" {
		t.Fatal("expected non-empty PDFTextETag")
	}
	pdfSource := PDFPageSource{
		Info: pdfInfo,
		Open: func() (*os.File, error) {
			return os.Open(pdfPath)
		},
	}
	if _, _, err := engine.GetPDFPageTextJSON(canceled, pdfBook, pdfSource, 0); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled, got %v", err)
	}
	if _, _, err := engine.GetPDFPageTextJSON(context.Background(), epubBook, pdfSource, 0); !errors.Is(err, ErrUnsupportedFormat) {
		t.Fatalf("expected ErrUnsupportedFormat, got %v", err)
	}
	if _, _, err := engine.GetPDFPageTextJSON(context.Background(), pdfBook, pdfSource, -1); !errors.Is(err, ErrPageNotFound) {
		t.Fatalf("expected ErrPageNotFound, got %v", err)
	}
	rawText, etag, err := engine.GetPDFPageTextJSON(context.Background(), pdfBook, pdfSource, 0)
	if err != nil || etag == "" || !strings.Contains(string(rawText), `"spans"`) {
		t.Fatalf("GetPDFPageTextJSON cold: %s etag=%q err=%v", rawText, etag, err)
	}
	noPDFOpen := PDFPageSource{
		Open: func() (*os.File, error) {
			return nil, errors.New("should not open PDF on warm hit")
		},
	}
	warmText, warmETag, err := engine.GetPDFPageTextJSON(context.Background(), pdfBook, noPDFOpen, 0)
	if err != nil || warmETag != etag || !bytes.Equal(rawText, warmText) {
		t.Fatalf("warm GetPDFPageTextJSON mismatch: %v", err)
	}
	if parsed, parsedETag, err := engine.GetPDFPageText(context.Background(), pdfBook, noPDFOpen, 0); err != nil || parsed == nil || parsedETag != etag {
		t.Fatalf("GetPDFPageText with nil Source.Info failed: parsed=%v etag=%q err=%v", parsed, parsedETag, err)
	}
	if _, err := engine.GetManifestWithOpener(canceled, epubBook, nil, openEPUB); !errors.Is(err, context.Canceled) {
		t.Fatalf("GetManifestWithOpener canceled error = %v, want context.Canceled", err)
	}
	if _, err := engine.GetManifestWithOpener(context.Background(), &noHashBook, nil, openEPUB); err != nil {
		t.Fatalf("GetManifestWithOpener no-hash failed: %v", err)
	}
	if _, err := engine.GetManifestWithOpener(context.Background(), &noHashBook, nil, func() (*os.File, error) {
		return nil, errors.New("opener failed")
	}); err == nil {
		t.Fatal("expected opener error for unhashed GetManifestWithOpener")
	}
	if _, err := engine.GetManifestWithOpener(context.Background(), epubBook, nil, openEPUB); err != nil {
		t.Fatalf("GetManifestWithOpener hashed failed: %v", err)
	}
	pdfKey, _ := BookCacheKeyForHash(pdfBook)
	if err := engine.cache.WriteBytes(pdfKey, "pdf-p0-text.json", []byte("null")); err != nil {
		t.Fatal(err)
	}
	rebuiltText, _, err := engine.GetPDFPageTextJSON(context.Background(), pdfBook, pdfSource, 0)
	if err != nil || !strings.Contains(string(rebuiltText), `"spans"`) {
		t.Fatalf("expected PDF text rebuild after null cache, got %v", err)
	}

	// PurgeBooks clears memoized entries across books.
	if err := engine.PurgeBooks([]string{epubBook.ID, pdfBook.ID, noHashBook.ID}); err != nil {
		t.Fatalf("PurgeBooks: %v", err)
	}
	if err := engine.PurgeBooks(nil); err != nil {
		t.Fatalf("PurgeBooks(nil): %v", err)
	}
}

func TestValidatedAndResourceMemosEvictionAndSanitizeWrappers(t *testing.T) {
	info, err := os.Stat(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	var vm validatedCacheMemo
	for i := range maxMemoizedValidatedCacheEntries + 5 {
		vm.put(validatedCacheEntry{
			key:    searchBlocksKey{cacheKey: "k", filename: fmt.Sprintf("f-%d.json", i)},
			bookID: fmt.Sprintf("b-%d", i%3),
			info:   info,
			kind:   validatedKindSection,
		})
	}
	if _, ok := vm.get("k", "f-0.json", info); ok {
		t.Fatal("expected oldest validatedCacheEntry to be evicted")
	}
	if _, ok := vm.get("k", fmt.Sprintf("f-%d.json", maxMemoizedValidatedCacheEntries+4), info); !ok {
		t.Fatal("expected newest validatedCacheEntry to remain")
	}
	vm.put(validatedCacheEntry{
		key:    searchBlocksKey{cacheKey: "k", filename: fmt.Sprintf("f-%d.json", maxMemoizedValidatedCacheEntries+4)},
		bookID: "b-0",
		info:   info,
		kind:   validatedKindPDFText,
	})
	vm.purge("b-0")
	vm.purge("")
	if _, ok := vm.get("k", "f-1.json", nil); ok {
		t.Fatal("expected nil info miss")
	}

	// epubPackageMemo replace/evict/purge.
	var pm epubPackageMemo
	for i := range maxMemoizedEPUBPackageBooks + 2 {
		pm.put(&epubPackageCache{
			key:    fmt.Sprintf("pk-%d", i),
			bookID: fmt.Sprintf("pb-%d", i%2),
			info:   info,
		})
	}
	if pm.get("pk-0", info) != nil {
		t.Fatal("expected oldest epubPackageCache evicted")
	}
	lastKey := fmt.Sprintf("pk-%d", maxMemoizedEPUBPackageBooks+1)
	if entry := pm.get(lastKey, info); entry == nil {
		t.Fatal("expected newest epubPackageCache present")
	} else {
		entry.putCleanCSS("v1", "a.css", 1, ".a{}", []string{"b.css"})
		entry.putCleanCSS("v1", "a.css", 1, ".a2{}", []string{"b.css"})
		if _, ok := entry.getCleanCSS("v1", "a.css", 1, map[string]bool{"b.css": true}); ok {
			t.Fatal("expected visited conflict to bypass cached CSS")
		}
		visited := map[string]bool{}
		if css, ok := entry.getCleanCSS("v1", "a.css", 1, visited); !ok || css != ".a2{}" || !visited["b.css"] {
			t.Fatalf("unexpected clean CSS replay: %q ok=%v visited=%v", css, ok, visited)
		}
	}
	pm.put(&epubPackageCache{key: lastKey, bookID: "pb-1", info: info})
	pm.purge("pb-1")
	pm.purge("")

	// epubResourceMemo replace/evict/purge.
	var rm epubResourceMemo
	for i := range maxMemoizedEPUBResourceBooks + 2 {
		rm.put(&epubResourceIndex{key: fmt.Sprintf("rk-%d", i), bookID: "rb-1", info: info})
	}
	if rm.get("rk-0", info) != nil {
		t.Fatal("expected oldest epubResourceIndex evicted")
	}
	lastRes := fmt.Sprintf("rk-%d", maxMemoizedEPUBResourceBooks+1)
	rm.put(&epubResourceIndex{key: lastRes, bookID: "rb-1", info: info})
	if rm.get(lastRes, info) == nil {
		t.Fatal("expected newest epubResourceIndex present")
	}
	rm.purge("rb-1")
	rm.purge("")

	// mobiResourceMemo replace/evict/purge.
	var mm mobiResourceMemo
	for i := range maxMemoizedMOBIResourceBooks + 2 {
		mm.put(&mobiResourceIndex{key: fmt.Sprintf("mk-%d", i), bookID: "mb-1", info: info})
	}
	if mm.get("mk-0", info) != nil {
		t.Fatal("expected oldest mobiResourceIndex evicted")
	}
	lastMOBI := fmt.Sprintf("mk-%d", maxMemoizedMOBIResourceBooks+1)
	mm.put(&mobiResourceIndex{key: lastMOBI, bookID: "mb-1", info: info})
	if mm.get(lastMOBI, info) == nil {
		t.Fatal("expected newest mobiResourceIndex present")
	}
	mm.purge("mb-1")
	mm.purge("")

	// Sanitize wrapper helpers.
	doc, err := html.Parse(strings.NewReader(`<html><body><div>text<p>para</p></div></body></html>`))
	if err != nil {
		t.Fatal(err)
	}
	root := normalizeChapterBody(doc, nil)
	wrapMixedInlineRuns(root, true)
	var sanitizedBlocks []PlainBlock
	stampBlocksAndCollect(root, map[string]int{}, &sanitizedBlocks)
	if len(sanitizedBlocks) == 0 {
		t.Fatal("expected blocks from sanitize wrappers")
	}
	// Trigger readResource/openEPUBBook/openEPUBArchive wrapper paths.
	epubPath := buildTestSimpleEPUB(t, "wrap.epub")
	f, err := os.Open(epubPath)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	fi, _ := f.Stat()
	arch, err := openEPUBArchive(f, fi.Size())
	if err != nil {
		t.Fatal(err)
	}
	res, err := arch.readResource("OEBPS/cover.png")
	if err != nil || res == nil || res.ContentType != "image/png" {
		t.Fatalf("readResource cover.png: %+v err=%v", res, err)
	}
	eb, err := openEPUBBook(f, fi.Size())
	if err != nil || len(eb.spinePaths) != 2 {
		t.Fatalf("openEPUBBook: %v", err)
	}
	// Exercise rewriteSrcset.
	if got := rewriteSrcset("a.png 1x, b.png 2x", "OEBPS/ch1.xhtml", SanitizeOptions{
		ResolveResource: func(_, ref string) string { return "/api/books/1/resources/" + ref },
	}); !strings.Contains(got, "/api/books/1/resources/a.png 1x") {
		t.Fatalf("unexpected rewriteSrcset: %q", got)
	}

	// Exercise Round 10 zero-alloc string/int/pagebreak helpers across edge cases.
	if !containsASCIIFold("Hello @IMPORT", "@import") || containsASCIIFold("abc", "@import") || !containsASCIIFold("abc", "") {
		t.Fatal("containsASCIIFold mismatch")
	}
	if countASCIIFold("URL(a) url(b)", "url(") != 2 || countASCIIFold("a", "url(") != 0 || countASCIIFold("abc", "") != 0 {
		t.Fatal("countASCIIFold mismatch")
	}
	if !mayContainCSSColorToken("#fff") || !mayContainCSSColorToken("rgb(0,0,0)") || !mayContainCSSColorToken("solid") || mayContainCSSColorToken("1px 0") {
		t.Fatal("mayContainCSSColorToken mismatch")
	}
	for _, tc := range []struct {
		in   string
		want int
	}{
		{"", 0}, {"   ", 0}, {"+", 0}, {"-", 0}, {"42", 42}, {"+7", 7}, {" -15 ", -15}, {"12x", 0}, {"99999999999999999999999", 0},
	} {
		if got := parseTrimmedASCIIInt([]byte(tc.in)); got != tc.want {
			t.Fatalf("parseTrimmedASCIIInt(%q) = %d, want %d", tc.in, got, tc.want)
		}
	}
	if got := stripMOBIPagebreaks("<p>A</p><MBP:PageBreak/><p>B</p><pagebreak height='0'><p>C</p>"); got != "<p>A</p><p>B</p><p>C</p>" {
		t.Fatalf("stripMOBIPagebreaks = %q", got)
	}
	if got := stripMOBIPagebreaks("<p>no break</p>"); got != "<p>no break</p>" {
		t.Fatalf("stripMOBIPagebreaks no-op = %q", got)
	}
	if s, _ := nextMOBIPagebreakBytes([]byte("<mbp:pagebreak unclosed"), 0); s != -1 {
		t.Fatalf("expected unclosed pagebreak bytes to return -1, got %d", s)
	}
	if s, _ := nextMOBIPagebreakString("<pagebreak unclosed", 0); s != -1 {
		t.Fatalf("expected unclosed pagebreak string to return -1, got %d", s)
	}
	// Exercise read32Bits fast path and EOF fallback.
	if got := read32Bits([]byte{0xDE, 0xAD, 0xBE, 0xEF, 0x12, 0x34, 0x56, 0x78}, 0); got != 0xDEADBEEF {
		t.Fatalf("read32Bits fast path = %#x", got)
	}
	if got := read32Bits([]byte{0xAA, 0xBB}, 0); got != 0xAABB0000 {
		t.Fatalf("read32Bits short EOF = %#x", got)
	}
	// Exercise flate pool release/acquire with real compressed stream.
	var empty bytes.Buffer
	rc := acquireFlateReader(&empty)
	releaseFlateReader(rc, true)
	if rc2 := acquireFlateReader(&empty); rc2 != nil {
		releaseFlateReader(rc2, false)
	}
	_ = time.Second
}
