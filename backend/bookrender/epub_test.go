package bookrender

import (
	"archive/zip"
	"bytes"
	"compress/flate"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"weak"

	"z-reader/backend/models"
)

func TestReadZipLimitedValidatesExactLengthAndChecksum(t *testing.T) {
	content := bytes.Repeat([]byte("image"), 4096)
	var archive bytes.Buffer
	writer := zip.NewWriter(&archive)
	entry, err := writer.Create("resource")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := entry.Write(content); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	reader, err := zip.NewReader(bytes.NewReader(archive.Bytes()), int64(archive.Len()))
	if err != nil {
		t.Fatal(err)
	}
	file := reader.File[0]
	limit := int64(len(content))
	got, err := readZipLimited(file, limit)
	if err != nil || !bytes.Equal(got, content) {
		t.Fatalf("reading at exact limit returned %d bytes, err=%v", len(got), err)
	}
	if _, err := readZipLimited(file, limit-1); err == nil {
		t.Fatal("reading over the limit succeeded")
	}
	badCRC := *file
	badCRC.CRC32++
	if _, err := readZipLimited(&badCRC, limit); !errors.Is(err, zip.ErrChecksum) {
		t.Fatalf("corrupted checksum returned %v, want %v", err, zip.ErrChecksum)
	}
	badLength := *file
	badLength.UncompressedSize64++
	if _, err := readZipLimited(&badLength, limit+1); err == nil {
		t.Fatal("reading with an incorrect declared size succeeded")
	}
}

func buildTestPNG(t *testing.T) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 4, 4))
	img.Set(0, 0, color.RGBA{R: 20, G: 80, B: 160, A: 255})
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatalf("encode png: %v", err)
	}
	return buf.Bytes()
}

func buildTestEPUBFile(t *testing.T) string {
	t.Helper()
	return buildTestEPUBWithout(t, "")
}

func buildTestEPUBWithout(t *testing.T, omittedEntry string) string {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)

	addFile := func(name string, data []byte) {
		if name == omittedEntry {
			return
		}
		w, err := zw.Create(name)
		if err != nil {
			t.Fatalf("create zip entry %s: %v", name, err)
		}
		if _, err := w.Write(data); err != nil {
			t.Fatalf("write zip entry %s: %v", name, err)
		}
	}

	addFile("mimetype", []byte("application/epub+zip"))
	addFile("META-INF/container.xml", []byte(`<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`))
	addFile("OEBPS/content.opf", []byte(`<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>测试电子书</dc:title>
    <dc:creator>测试作者</dc:creator>
    <dc:language>zh-CN</dc:language>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="ch1" href="Text/ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch2" href="Text/ch2.xhtml" media-type="application/xhtml+xml"/>
    <item id="css" href="Styles/main.css" media-type="text/css"/>
    <item id="img1" href="Images/fig.png" media-type="image/png"/>
  </manifest>
  <spine>
    <itemref idref="ch1"/>
    <itemref idref="ch2"/>
  </spine>
</package>`))
	addFile("OEBPS/nav.xhtml", []byte(`<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<body>
  <nav epub:type="toc">
    <ol>
      <li><a href="Text/ch1.xhtml">第一章 开篇</a></li>
      <li><a href="Text/ch2.xhtml#sec-two">第二章 续篇</a></li>
    </ol>
  </nav>
</body>
</html>`))
	addFile("OEBPS/Styles/main.css", []byte(`.lead { text-align: center; color: #123456; }`))
	addFile("OEBPS/Text/ch1.xhtml", []byte(`<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<head><link rel="stylesheet" href="../Styles/main.css"/></head>
<body>
  <h1>第一章 开篇</h1>
  <p class="lead">Hello Z Reader. 这是第一章正文。</p>
  <p><img src="../Images/fig.png" alt="fig"/></p>
  <p><a href="ch2.xhtml#sec-two">跳转到第二章</a></p>
</body>
</html>`))
	addFile("OEBPS/Text/ch2.xhtml", []byte(`<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<body>
  <h1 id="sec-two">第二章 续篇</h1>
  <p>这里是样例书第二章的独特段落内容。</p>
</body>
</html>`))
	addFile("OEBPS/Images/fig.png", buildTestPNG(t))

	if err := zw.Close(); err != nil {
		t.Fatalf("close zip: %v", err)
	}

	p := filepath.Join(t.TempDir(), "sample.epub")
	if err := os.WriteFile(p, buf.Bytes(), 0600); err != nil {
		t.Fatalf("write epub: %v", err)
	}
	return p
}

func TestEPUBSearchReportsSkippedChapterWithResults(t *testing.T) {
	file, err := os.Open(buildTestEPUBWithout(t, "OEBPS/Text/ch2.xhtml"))
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()

	engine := NewEngine(t.TempDir(), 64*1024*1024)
	defer engine.Close()
	book := &models.Book{ID: "partial-epub", Format: "epub"}
	var done ContentSearchEvent
	err = engine.SearchContent(context.Background(), book, file, "Hello Z Reader", func(event ContentSearchEvent) error {
		if event.Type == "done" {
			done = event
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if done.Skipped != 1 || done.Total == nil || *done.Total != 1 {
		t.Fatalf("expected one match and one skipped chapter, got %+v", done)
	}
}

func TestBlankChapterCacheHit(t *testing.T) {
	engine := NewEngine(t.TempDir(), 1024*1024)
	defer engine.Close()
	file, err := os.CreateTemp(t.TempDir(), "no-source-*.epub")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	book := &models.Book{ID: "blank", Format: "epub"}
	key, _, err := engine.cacheKeyForBook(book, file)
	if err != nil {
		t.Fatal(err)
	}
	payload, err := SanitizeAndIndexChapter(0, "<body></body>", SanitizeOptions{})
	if err != nil || payload.Blocks == nil {
		t.Fatalf("empty section should have an empty index: %+v, %v", payload, err)
	}
	if err := engine.cache.WriteJSON(key, "sec-0.json", payload); err != nil {
		t.Fatal(err)
	}
	section, err := engine.GetSection(book, file, 0)
	if err != nil || section.HTML != "" {
		t.Fatalf("expected a cached empty chapter: %+v, %v", section, err)
	}
	blocks, err := indexChapterText("<body></body>")
	if err != nil || blocks == nil || len(blocks) != 0 {
		t.Fatalf("invalid empty search index: %+v, %v", blocks, err)
	}
}

func TestEPUBRebuildsMismatchedCacheEntries(t *testing.T) {
	engine := NewEngine(t.TempDir(), 1024*1024)
	defer engine.Close()
	file, err := os.Open(buildTestEPUBFile(t))
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	book := &models.Book{ID: "edition", Format: "epub", ContentHash: "current"}
	key, _, err := engine.cacheKeyForBook(book, file)
	if err != nil {
		t.Fatal(err)
	}
	write := func(name, data string) {
		t.Helper()
		if err := engine.cache.WriteBytes(key, name, []byte(data)); err != nil {
			t.Fatal(err)
		}
	}
	write("manifest.json", `{"format":"epub","book_id":"other","content_hash":"old","sections":[{}]}`)
	manifest, err := engine.GetManifest(book, file)
	if err != nil || len(manifest.Sections) != 2 || manifest.BookID != book.ID {
		t.Fatalf("manifest was not rebuilt: %+v, %v", manifest, err)
	}
	write("sec-0.json", `{"section":{"block_count":0,"html":"wrong"},"blocks":[]}`)
	first, err := engine.GetSection(book, file, 0)
	if err != nil || first.HTML == "wrong" {
		t.Fatalf("missing chapter index treated as zero: %+v, %v", first, err)
	}
	write("sec-1.json", `{"section":{"index":0,"block_count":1,"html":"wrong"},"blocks":[{"text":"wrong"}]}`)
	write("sec-1-search.json", "null")
	var total int
	err = engine.SearchContent(t.Context(), book, file, "样例书第二章", func(event ContentSearchEvent) error {
		total += len(event.Items)
		return nil
	})
	if err != nil || total != 1 {
		t.Fatalf("chapter text was not reindexed: %d, %v", total, err)
	}
	section, err := engine.GetSection(book, file, 1)
	if err != nil || section.Index != 1 || !strings.Contains(section.HTML, "样例书第二章") {
		t.Fatalf("chapter was not rebuilt: %+v, %v", section, err)
	}
}

func TestEPUBEngineManifestSectionResourceAndSearch(t *testing.T) {
	epubPath := buildTestEPUBFile(t)
	engine := NewEngine(t.TempDir(), 64*1024*1024)
	defer engine.Close()

	file, err := os.Open(epubPath)
	if err != nil {
		t.Fatalf("open epub: %v", err)
	}
	defer file.Close()

	book := &models.Book{
		ID:          "epub-1",
		Title:       "Fallback Title",
		Author:      "Fallback Author",
		Format:      "epub",
		ContentHash: "epubhash1234567890",
	}

	manifest, err := engine.GetManifest(book, file)
	if err != nil {
		t.Fatalf("GetManifest: %v", err)
	}
	if manifest.Mode != ModeReflow || manifest.Title != "测试电子书" || manifest.Author != "测试作者" {
		t.Fatalf("unexpected manifest metadata: %+v", manifest)
	}
	if len(manifest.Sections) != 2 {
		t.Fatalf("expected 2 sections, got %d", len(manifest.Sections))
	}
	if len(manifest.TOC) != 2 || manifest.TOC[1].Href != "zr:v1:sec=1#sec-two" {
		t.Fatalf("unexpected TOC: %+v", manifest.TOC)
	}

	sec0, err := engine.GetSection(book, file, 0)
	if err != nil {
		t.Fatalf("GetSection(0): %v", err)
	}
	if !strings.Contains(sec0.HTML, "Hello Z Reader.") {
		t.Fatalf("section 0 missing text: %s", sec0.HTML)
	}
	if !strings.Contains(sec0.HTML, `/api/books/epub-1/resources/OEBPS/Images/fig.png`) {
		t.Fatalf("section 0 missing rewritten image url: %s", sec0.HTML)
	}
	if !strings.Contains(sec0.HTML, `data-zr-href="zr:v1:sec=1#sec-two"`) {
		t.Fatalf("section 0 missing rewritten internal href: %s", sec0.HTML)
	}
	if !strings.Contains(sec0.CSS, "text-align: center") || strings.Contains(sec0.CSS, "#123456") {
		t.Fatalf("unexpected section 0 CSS: %s", sec0.CSS)
	}

	res, err := engine.GetResource(book, file, "OEBPS/Images/fig.png")
	if err != nil {
		t.Fatalf("GetResource: %v", err)
	}
	if res.ContentType != "image/png" || len(res.Data) == 0 {
		t.Fatalf("unexpected resource: type=%s len=%d", res.ContentType, len(res.Data))
	}

	var events []ContentSearchEvent
	if err := engine.SearchContent(context.Background(), book, file, "样例书第二章", func(ev ContentSearchEvent) error {
		events = append(events, ev)
		return nil
	}); err != nil {
		t.Fatalf("SearchContent: %v", err)
	}
	foundMatch := false
	for _, ev := range events {
		if ev.Type == "results" && len(ev.Items) == 1 && strings.HasPrefix(ev.Items[0].CFI, "zr:v1:sec=1&blk=") {
			foundMatch = true
			if !strings.Contains(ev.Items[0].CFI, "&src=1&") {
				t.Fatalf("expected source offsets in search locator: %s", ev.Items[0].CFI)
			}
			if ev.Items[0].Excerpt.Match != "样例书第二章" {
				t.Fatalf("unexpected match excerpt: %+v", ev.Items[0].Excerpt)
			}
		}
	}
	if !foundMatch {
		t.Fatalf("expected search result in section 1, got events=%+v", events)
	}

	cachedSection, err := engine.GetSection(book, file, 0)
	if err != nil {
		t.Fatalf("read cached section: %v", err)
	}
	renderedJSON, err := json.Marshal(sec0)
	if err != nil {
		t.Fatal(err)
	}
	cachedJSON, err := json.Marshal(cachedSection)
	if err != nil || !bytes.Equal(cachedJSON, renderedJSON) {
		t.Fatalf("cached section response differs from rendered section: %v", err)
	}

	cacheKey, _, err := engine.cacheKeyForBook(book, file)
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := engine.cache.ReadBytes(cacheKey, "sec-1.json"); ok {
		t.Fatal("cold EPUB search generated a rendered section")
	}
	var searchBlocks []PlainBlock
	if !engine.cache.ReadSearchJSON(cacheKey, "sec-1-search.json", &searchBlocks) {
		t.Fatal("cold EPUB search did not persist its text index")
	}
	checkCachedSearch := func() {
		t.Helper()
		var cachedEvents []ContentSearchEvent
		err := engine.SearchContent(context.Background(), book, file, "样例书第二章", func(ev ContentSearchEvent) error {
			cachedEvents = append(cachedEvents, ev)
			return nil
		})
		if err != nil || !reflect.DeepEqual(cachedEvents, events) {
			t.Fatalf("cached search differs from initial search: %v, events=%+v", err, cachedEvents)
		}
	}
	checkCachedSearch()

	if _, err := engine.GetSection(book, file, 1); err != nil {
		t.Fatalf("render section after cold search: %v", err)
	}
	var renderedSection RenderedSection
	if !engine.cache.ReadJSON(cacheKey, "sec-1.json", &renderedSection) {
		t.Fatal("read cached rendered section")
	}
	if !engine.cache.ReadSearchJSON(cacheKey, "sec-1-search.json", &searchBlocks) {
		t.Fatal("read cached section search index")
	}
	legacyJSON, err := json.Marshal(SectionCachePayload{
		Section: renderedSection,
		Blocks:  searchBlocks,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := engine.cache.WriteBytes(cacheKey, "sec-1.json", legacyJSON); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(engine.cache.dir, cacheKey, "sec-1-search.json")); err != nil {
		t.Fatal(err)
	}
	checkCachedSearch()
}

func TestEPUBPackageAndCSSMemoWithImports(t *testing.T) {
	dir := t.TempDir()
	epubPath := filepath.Join(dir, "imports.epub")
	out, err := os.Create(epubPath)
	if err != nil {
		t.Fatal(err)
	}
	zw := zip.NewWriter(out)
	entries := []struct{ name, body string }{
		{"mimetype", "application/epub+zip"},
		{"META-INF/container.xml", `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`},
		{"OEBPS/content.opf", `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Import Test</dc:title></metadata><manifest><item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml"/><item id="c2" href="ch2.xhtml" media-type="application/xhtml+xml"/><item id="a" href="a.css" media-type="text/css"/><item id="b" href="b.css" media-type="text/css"/><item id="c" href="c.css" media-type="text/css"/></manifest><spine><itemref idref="c1"/><itemref idref="c2"/></spine></package>`},
		{"OEBPS/a.css", `@import "b.css"; @import "c.css"; .from-a { font-weight: bold; }`},
		{"OEBPS/b.css", `.from-b { font-style: italic; }`},
		{"OEBPS/c.css", `@import "b.css"; .from-c { text-align: center; }`},
		{"OEBPS/ch1.xhtml", `<html><head><link rel="stylesheet" href="a.css"/></head><body><p class="from-a from-b from-c">One</p></body></html>`},
		{"OEBPS/ch2.xhtml", `<html><head><link rel="stylesheet" href="a.css"/></head><body><p class="from-a from-b from-c">Two</p></body></html>`},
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

	file, err := os.Open(epubPath)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		t.Fatal(err)
	}

	engine := NewEngine(filepath.Join(dir, "cache"), 16*1024*1024)
	defer engine.Close()
	book := &models.Book{ID: "epub-import", Format: "epub", Title: "Import Test", ContentHash: "h1"}

	if _, err := engine.GetManifest(book, file); err != nil {
		t.Fatalf("GetManifest: %v", err)
	}
	cacheKey := bookCacheKey(book.ID, book.ContentHash, info.Size(), info.ModTime())
	pkgCache := engine.epubPackages.get(cacheKey, info)
	if pkgCache == nil {
		t.Fatal("expected epubPackages memo to be populated by GetManifest")
	}

	sec0, err := engine.GetSection(book, file, 0)
	if err != nil {
		t.Fatalf("GetSection(0): %v", err)
	}
	sec1, err := engine.GetSection(book, file, 1)
	if err != nil {
		t.Fatalf("GetSection(1): %v", err)
	}
	if sec0.CSS != sec1.CSS {
		t.Fatalf("CSS mismatch between chapters:\nch0: %q\nch1: %q", sec0.CSS, sec1.CSS)
	}
	if strings.Count(sec0.CSS, "from-b") != 1 {
		t.Fatalf("expected diamond @import b.css exactly once, got CSS: %q", sec0.CSS)
	}
	if !strings.Contains(sec0.CSS, "from-a") || !strings.Contains(sec0.CSS, "from-c") {
		t.Fatalf("expected rules from a.css and c.css, got CSS: %q", sec0.CSS)
	}

	pkgCache.cssMu.Lock()
	cachedCount := len(pkgCache.cleanCSS)
	pkgCache.cssMu.Unlock()
	if cachedCount == 0 {
		t.Fatal("expected sanitized @import CSS to be cached per book")
	}

	if err := engine.PurgeBook(book.ID); err != nil {
		t.Fatalf("PurgeBook: %v", err)
	}
	if engine.epubPackages.get(cacheKey, info) != nil {
		t.Fatal("expected PurgeBook to evict epubPackages entry")
	}
}

func TestDetectSafeResourceTypeSVG(t *testing.T) {
	if got := detectSafeResourceType("page.xhtml", []byte("<html><body><svg></svg></body></html>")); got != "" {
		t.Fatalf("HTML containing inline <svg> should not be served as image/svg+xml, got %q", got)
	}
	for _, tc := range []struct {
		name string
		data []byte
	}{
		{"bare svg", []byte("<svg")},
		{"svg with attrs", []byte("<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>")},
		{"bom + xml prolog", append([]byte{0xEF, 0xBB, 0xBF}, []byte(`<?xml version="1.0"?><svg/>`)...)},
		{"svg extension", []byte("not-xml")},
	} {
		if got := detectSafeResourceType(tc.name+".bin", tc.data); tc.name != "svg extension" && got != "image/svg+xml" {
			t.Fatalf("%s: got %q, want image/svg+xml", tc.name, got)
		}
	}
	if got := detectSafeResourceType("icon.svg", []byte("not-xml")); got != "image/svg+xml" {
		t.Fatalf("icon.svg: got %q, want image/svg+xml", got)
	}
	if got := detectSafeResourceType("bad.bin", []byte("<?xml version=\"1.0\"")); got != "" {
		t.Fatalf("unterminated xml prolog: got %q, want empty", got)
	}
}

func buildLargeTestEPUB(tb testing.TB, numChapters, numImages int) string {
	tb.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)

	writeEntry := func(name string, method uint16, data []byte) {
		hdr := &zip.FileHeader{Name: name, Method: method}
		w, err := zw.CreateHeader(hdr)
		if err != nil {
			tb.Fatal(err)
		}
		if _, err := w.Write(data); err != nil {
			tb.Fatal(err)
		}
	}

	writeEntry("mimetype", zip.Store, []byte("application/epub+zip"))
	writeEntry("OEBPS/", zip.Store, nil)
	writeEntry("META-INF/container.xml", zip.Deflate, []byte(`<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`))

	var opf strings.Builder
	opf.WriteString(`<?xml version="1.0" encoding="utf-8"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Large EPUB</dc:title></metadata><manifest><item id="css" href="Styles/main.css" media-type="text/css"/>`)
	for i := range numChapters {
		fmt.Fprintf(&opf, `<item id="c%d" href="Text/ch%d.xhtml" media-type="application/xhtml+xml"/>`, i, i)
	}
	for i := range numImages {
		fmt.Fprintf(&opf, `<item id="img%d" href="Images/Img-%d.png" media-type="image/png"/>`, i, i)
	}
	opf.WriteString(`</manifest><spine>`)
	for i := range numChapters {
		fmt.Fprintf(&opf, `<itemref idref="c%d"/>`, i)
	}
	opf.WriteString(`</spine></package>`)
	writeEntry("OEBPS/content.opf", zip.Deflate, []byte(opf.String()))
	writeEntry("OEBPS/Styles/main.css", zip.Deflate, []byte(`.body { text-indent: 2em; }`))

	pngBytes := buildTestPNG(tb.(*testing.T))
	for i := range numChapters {
		method := zip.Deflate
		if i%2 == 1 {
			method = zip.Store
		}
		body := fmt.Sprintf(`<html><head><link rel="stylesheet" href="../Styles/main.css"/></head><body><h1>Chapter %d</h1><p class="body">Content %d</p><img src="../Images/Img-%d.png"/></body></html>`,
			i, i, i%max(1, numImages))
		writeEntry(fmt.Sprintf("OEBPS/Text/ch%d.xhtml", i), method, []byte(body))
	}
	for i := range numImages {
		method := zip.Deflate
		if i%2 == 0 {
			method = zip.Store
		}
		writeEntry(fmt.Sprintf("OEBPS/Images/Img-%d.png", i), method, pngBytes)
	}

	if err := zw.Close(); err != nil {
		tb.Fatal(err)
	}
	p := filepath.Join(tb.TempDir(), "large.epub")
	if err := os.WriteFile(p, buf.Bytes(), 0600); err != nil {
		tb.Fatal(err)
	}
	return p
}

func TestEPUBResourceIndexLazyOffsetsAndConcurrency(t *testing.T) {
	path := buildLargeTestEPUB(t, 300, 300)
	file, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		t.Fatal(err)
	}

	bound := &epubBoundReaderAt{r: file}
	zr, err := zip.NewReader(bound, info.Size())
	if err != nil {
		t.Fatal(err)
	}
	idx := buildEPUBResourceIndexWithBound("k-lazy", "b-lazy", info, zr, bound, epubEagerDataOffsetLimit)

	// Immediately after build: bound reader is detached and zero DataOffset resolutions ran!
	if bound.r != nil {
		t.Fatal("expected buildEPUBResourceIndexWithBound to detach caller file")
	}
	for i := range idx.dataOffsets {
		if idx.dataOffsets[i].Load() != epubDataOffsetUnresolved {
			t.Fatalf("entry %d resolved eagerly before any read", i)
		}
	}

	// Read 1 Deflate chapter + 1 Store image + 1 Deflate image (case-folded!).
	chRaw, found, ok := idx.readRawByPath(file, "OEBPS/Text/ch0.xhtml", maxEPUBTextEntryBytes)
	if !found || !ok || !strings.Contains(string(chRaw), "Chapter 0") {
		t.Fatalf("readRawByPath ch0 failed: found=%v ok=%v", found, ok)
	}
	img0, handled, err := idx.readEntry(file, "OEBPS/Images/Img-0.png")
	if err != nil || !handled || img0.ContentType != "image/png" {
		t.Fatalf("readEntry Store Img-0 failed: handled=%v err=%v", handled, err)
	}
	img1, handled, err := idx.readEntry(file, "oebps/images/img-1.png")
	if err != nil || !handled || img1.ContentType != "image/png" || !bytes.Equal(img0.Data, img1.Data) {
		t.Fatalf("readEntry case-folded Deflate Img-1 failed: handled=%v err=%v", handled, err)
	}
	if _, handled, err := idx.readEntry(file, "../OEBPS/Images/Img-0.png"); !handled || !errors.Is(err, ErrResourceNotFound) {
		t.Fatalf("expected path traversal rejection, got handled=%v err=%v", handled, err)
	}

	// Only the 3 accessed entries should have resolved dataOffsets; ~600 others stay unresolved!
	if bound.r != nil {
		t.Fatal("expected bound reader to stay detached after lazy resolution")
	}
	resolvedCount := 0
	for i := range idx.dataOffsets {
		if idx.dataOffsets[i].Load() > 0 {
			resolvedCount++
		}
	}
	if resolvedCount != 3 {
		t.Fatalf("expected exactly 3 lazily resolved dataOffsets, got %d", resolvedCount)
	}

	// Concurrent reads across Store/Deflate chapters and images under -race.
	var wg sync.WaitGroup
	for g := range 16 {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			f, openErr := os.Open(path)
			if openErr != nil {
				t.Errorf("open: %v", openErr)
				return
			}
			defer f.Close()
			for step := range 8 {
				chIdx := (id*8 + step) % 300
				raw, fnd, readOK := idx.readRawByPath(f, fmt.Sprintf("OEBPS/Text/ch%d.xhtml", chIdx), maxEPUBTextEntryBytes)
				if !fnd || !readOK || !strings.Contains(string(raw), fmt.Sprintf("Chapter %d", chIdx)) {
					t.Errorf("concurrent chapter %d failed: found=%v ok=%v", chIdx, fnd, readOK)
					return
				}
				res, h, rErr := idx.readEntry(f, fmt.Sprintf("OEBPS/Images/Img-%d.png", chIdx))
				if rErr != nil || !h || !bytes.Equal(res.Data, img0.Data) {
					t.Errorf("concurrent image %d failed: handled=%v err=%v", chIdx, h, rErr)
					return
				}
			}
		}(g)
	}
	wg.Wait()
}

// buildSyntheticZIP64EPUB writes a real ZIP64 archive (ZIP64 EOCD + Locator +
// entry-level 0x0001 extra fields + optional non-ZIP64 extra fields + optional
// prepended preamble bytes) so ZIP64 & baseOffset parsing are tested deterministically.
func buildSyntheticZIP64EPUB(t *testing.T, preamble []byte) (string, []byte) {
	t.Helper()
	pngBytes := buildTestPNG(t)
	type item struct {
		name      string
		data      []byte
		useZ64All bool // Set UncompressedSize, CompressedSize, AND headerOffset to 0xFFFFFFFF.
	}
	items := []item{
		{"OEBPS/content.opf", []byte(`<package><manifest><item id="c0" href="ch0.xhtml" media-type="application/xhtml+xml"/><item id="img0" href="fig.png" media-type="image/png"/></manifest><spine><itemref idref="c0"/></spine></package>`), false},
		{"OEBPS/ch0.xhtml", []byte(`<html><body><p>ZIP64 Chapter</p></body></html>`), false},
		{"OEBPS/fig.png", pngBytes, true},
	}

	var out bytes.Buffer
	out.Write(preamble)
	base := len(preamble)

	type cdMeta struct {
		item
		relHeaderOff uint64
		crc          uint32
	}
	metas := make([]cdMeta, len(items))
	for i, it := range items {
		relOff := uint64(out.Len() - base)
		crc := uint32(0)
		if len(it.data) > 0 {
			// Compute standard IEEE CRC32.
			var tmp bytes.Buffer
			zw := zip.NewWriter(&tmp)
			w, _ := zw.CreateHeader(&zip.FileHeader{Name: "x", Method: zip.Store})
			_, _ = w.Write(it.data)
			_ = zw.Close()
			zr, _ := zip.NewReader(bytes.NewReader(tmp.Bytes()), int64(tmp.Len()))
			crc = zr.File[0].CRC32
		}
		metas[i] = cdMeta{item: it, relHeaderOff: relOff, crc: crc}

		// Local file header (30 bytes + name + 6-byte dummy extra field).
		dummyLocalExtra := []byte{0x99, 0x99, 0x02, 0x00, 0xAA, 0xBB}
		var lfh [30]byte
		binary.LittleEndian.PutUint32(lfh[0:4], 0x04034b50)
		binary.LittleEndian.PutUint16(lfh[4:6], 45) // version needed 4.5 (ZIP64)
		binary.LittleEndian.PutUint16(lfh[8:10], zip.Store)
		binary.LittleEndian.PutUint32(lfh[14:18], crc)
		binary.LittleEndian.PutUint32(lfh[18:22], uint32(len(it.data)))
		binary.LittleEndian.PutUint32(lfh[22:26], uint32(len(it.data)))
		binary.LittleEndian.PutUint16(lfh[26:28], uint16(len(it.name)))
		binary.LittleEndian.PutUint16(lfh[28:30], uint16(len(dummyLocalExtra)))
		out.Write(lfh[:])
		out.WriteString(it.name)
		out.Write(dummyLocalExtra)
		out.Write(it.data)
	}

	cdRelOff := uint64(out.Len() - base)
	for _, m := range metas {
		var extra bytes.Buffer
		// Preceding non-ZIP64 extra field to verify tag skipping.
		extra.Write([]byte{0x55, 0x54, 0x02, 0x00, 0x01, 0x02})
		if m.useZ64All {
			extra.Write([]byte{0x01, 0x00, 24, 0x00})
			extra.Write(binary.LittleEndian.AppendUint64(nil, uint64(len(m.data))))
			extra.Write(binary.LittleEndian.AppendUint64(nil, uint64(len(m.data))))
			extra.Write(binary.LittleEndian.AppendUint64(nil, m.relHeaderOff))
		} else {
			extra.Write([]byte{0x01, 0x00, 8, 0x00})
			extra.Write(binary.LittleEndian.AppendUint64(nil, m.relHeaderOff))
		}

		var cdh [46]byte
		binary.LittleEndian.PutUint32(cdh[0:4], 0x02014b50)
		binary.LittleEndian.PutUint16(cdh[4:6], 45)
		binary.LittleEndian.PutUint16(cdh[6:8], 45)
		binary.LittleEndian.PutUint16(cdh[10:12], zip.Store)
		binary.LittleEndian.PutUint32(cdh[16:20], m.crc)
		if m.useZ64All {
			binary.LittleEndian.PutUint32(cdh[20:24], ^uint32(0))
			binary.LittleEndian.PutUint32(cdh[24:28], ^uint32(0))
		} else {
			binary.LittleEndian.PutUint32(cdh[20:24], uint32(len(m.data)))
			binary.LittleEndian.PutUint32(cdh[24:28], uint32(len(m.data)))
		}
		binary.LittleEndian.PutUint16(cdh[28:30], uint16(len(m.name)))
		binary.LittleEndian.PutUint16(cdh[30:32], uint16(extra.Len()))
		binary.LittleEndian.PutUint32(cdh[42:46], ^uint32(0)) // Force ZIP64 headerOffset!
		out.Write(cdh[:])
		out.WriteString(m.name)
		out.Write(extra.Bytes())
	}
	cdSize := uint64(out.Len()-base) - cdRelOff

	// ZIP64 EOCD (56 bytes)
	z64Pos := uint64(out.Len())
	var z64 [56]byte
	binary.LittleEndian.PutUint32(z64[0:4], 0x06064b50)
	binary.LittleEndian.PutUint64(z64[4:12], 44)
	binary.LittleEndian.PutUint16(z64[12:14], 45)
	binary.LittleEndian.PutUint16(z64[14:16], 45)
	binary.LittleEndian.PutUint64(z64[24:32], uint64(len(metas)))
	binary.LittleEndian.PutUint64(z64[32:40], uint64(len(metas)))
	binary.LittleEndian.PutUint64(z64[40:48], cdSize)
	binary.LittleEndian.PutUint64(z64[48:56], cdRelOff)
	out.Write(z64[:])

	// ZIP64 EOCD Locator (20 bytes)
	var loc [20]byte
	binary.LittleEndian.PutUint32(loc[0:4], 0x07064b50)
	binary.LittleEndian.PutUint32(loc[4:8], 0)
	binary.LittleEndian.PutUint64(loc[8:16], z64Pos)
	binary.LittleEndian.PutUint32(loc[16:20], 1)
	out.Write(loc[:])

	// Standard EOCD (22 bytes) with 0xFFFFFFFF sentinels pointing to ZIP64 EOCD.
	var eocd [22]byte
	binary.LittleEndian.PutUint32(eocd[0:4], 0x06054b50)
	binary.LittleEndian.PutUint16(eocd[8:10], 0xFFFF)
	binary.LittleEndian.PutUint16(eocd[10:12], 0xFFFF)
	binary.LittleEndian.PutUint32(eocd[12:16], ^uint32(0))
	binary.LittleEndian.PutUint32(eocd[16:20], ^uint32(0))
	out.Write(eocd[:])

	p := filepath.Join(t.TempDir(), "zip64.epub")
	if err := os.WriteFile(p, out.Bytes(), 0600); err != nil {
		t.Fatal(err)
	}
	return p, pngBytes
}

func TestEPUBResourceIndexZIP64AndBaseOffset(t *testing.T) {
	for _, tc := range []struct {
		name     string
		preamble []byte
	}{
		{"ZIP64", nil},
		{"ZIP64WithPreambleBaseOffset", bytes.Repeat([]byte("P"), 96)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path, wantPNG := buildSyntheticZIP64EPUB(t, tc.preamble)
			file, err := os.Open(path)
			if err != nil {
				t.Fatal(err)
			}
			defer file.Close()
			info, err := file.Stat()
			if err != nil {
				t.Fatal(err)
			}

			for _, mode := range []struct {
				name       string
				eagerLimit int
			}{
				{"EagerSmall", epubEagerDataOffsetLimit},
				{"LazyLarge", 0},
			} {
				t.Run(mode.name, func(t *testing.T) {
					bound := &epubBoundReaderAt{r: file}
					zr, err := zip.NewReader(bound, info.Size())
					if err != nil {
						t.Fatalf("zip.NewReader: %v", err)
					}
					idx := buildEPUBResourceIndexWithBound("z64", "b-z64", info, zr, bound, mode.eagerLimit)
					if bound.r != nil {
						t.Fatal("expected bound reader to be detached after index build")
					}
					rawCh, found, ok := idx.readRawByPath(file, "OEBPS/ch0.xhtml", maxEPUBTextEntryBytes)
					if !found || !ok || !strings.Contains(string(rawCh), "ZIP64 Chapter") {
						t.Fatalf("ZIP64 chapter read failed: found=%v ok=%v raw=%q", found, ok, rawCh)
					}
					res, handled, err := idx.readEntry(file, "OEBPS/fig.png")
					if err != nil || !handled || !bytes.Equal(res.Data, wantPNG) {
						t.Fatalf("ZIP64 image read failed: handled=%v err=%v", handled, err)
					}
					if idx.bound != nil || idx.lazyFiles != nil {
						t.Fatal("expected lazy zip metadata to be released once all readable entries resolved")
					}
				})
			}
		})
	}
}

func TestEPUBResourceIndexCorruptLocalHeaderAndCRCMismatch(t *testing.T) {
	path := buildLargeTestEPUB(t, 2, 2)
	origBytes, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}

	// 1. Corrupt local file header signature of Img-0.png only.
	t.Run("CorruptLocalHeaderFallback", func(t *testing.T) {
		corrupt := bytes.Clone(origBytes)
		zr, err := zip.NewReader(bytes.NewReader(corrupt), int64(len(corrupt)))
		if err != nil {
			t.Fatal(err)
		}
		var img0Off int64 = -1
		for _, f := range zr.File {
			if f.Name == "OEBPS/Images/Img-0.png" {
				dataOff, err := f.DataOffset()
				if err != nil {
					t.Fatal(err)
				}
				// Find the local header signature right before f.Name.
				sigIdx := bytes.LastIndex(corrupt[:dataOff], []byte{'P', 'K', 0x03, 0x04})
				img0Off = int64(sigIdx)
				break
			}
		}
		if img0Off < 0 {
			t.Fatal("failed to locate Img-0 local header")
		}
		corrupt[img0Off] = 'X' // Break 0x04034b50 signature.

		p := filepath.Join(t.TempDir(), "bad-lfh.epub")
		if err := os.WriteFile(p, corrupt, 0600); err != nil {
			t.Fatal(err)
		}
		f, err := os.Open(p)
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		info, _ := f.Stat()
		// Both eager and lazy paths reject the corrupt local header cleanly and let
		// valid sibling entries succeed.
		for _, limit := range []int{epubEagerDataOffsetLimit, 0} {
			bound := &epubBoundReaderAt{r: f}
			zr2, err := zip.NewReader(bound, info.Size())
			if err != nil {
				t.Fatal(err)
			}
			idx := buildEPUBResourceIndexWithBound("bad-lfh", "b1", info, zr2, bound, limit)
			if _, handled, err := idx.readEntry(f, "OEBPS/Images/Img-0.png"); handled || err != nil {
				t.Fatalf("limit=%d expected corrupt local header to fall back, got handled=%v err=%v", limit, handled, err)
			}
			if res, handled, err := idx.readEntry(f, "OEBPS/Images/Img-1.png"); err != nil || !handled || res.ContentType != "image/png" {
				t.Fatalf("limit=%d expected valid sibling image to succeed, got handled=%v err=%v", limit, handled, err)
			}
		}
		// Engine falls back to archive.readResource which returns zip.ErrFormat.
		engine := NewEngine("", 0)
		defer engine.Close()
		book := &models.Book{ID: "b1", Format: "epub"}
		if _, err := engine.GetResource(book, f, "OEBPS/Images/Img-0.png"); !errors.Is(err, zip.ErrFormat) {
			t.Fatalf("expected zip.ErrFormat from engine fallback, got %v", err)
		}
		// Sibling valid image in the same archive still succeeds!
		if res, err := engine.GetResource(book, f, "OEBPS/Images/Img-1.png"); err != nil || res.ContentType != "image/png" {
			t.Fatalf("expected valid sibling image to succeed, got res=%v err=%v", res, err)
		}
	})

	// 2. Flip a payload byte in Stored Img-0.png -> CRC32 mismatch rejected cleanly.
	t.Run("CRC32MismatchRejected", func(t *testing.T) {
		corrupt := bytes.Clone(origBytes)
		zr, err := zip.NewReader(bytes.NewReader(corrupt), int64(len(corrupt)))
		if err != nil {
			t.Fatal(err)
		}
		for _, f := range zr.File {
			if f.Name == "OEBPS/Images/Img-0.png" {
				dataOff, err := f.DataOffset()
				if err != nil {
					t.Fatal(err)
				}
				corrupt[dataOff+int64(f.CompressedSize64)-1] ^= 0xFF
				break
			}
		}
		p := filepath.Join(t.TempDir(), "bad-crc.epub")
		if err := os.WriteFile(p, corrupt, 0600); err != nil {
			t.Fatal(err)
		}
		f, err := os.Open(p)
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		info, _ := f.Stat()
		zr2, err := zip.NewReader(f, info.Size())
		if err != nil {
			t.Fatal(err)
		}
		idx := buildEPUBResourceIndex("bad-crc", "b2", info, zr2)
		if _, handled, err := idx.readEntry(f, "OEBPS/Images/Img-0.png"); !handled || !errors.Is(err, zip.ErrChecksum) {
			t.Fatalf("expected zip.ErrChecksum, got handled=%v err=%v", handled, err)
		}
	})

	// 3. Non-standard ZIP (EOCD dirSize shorter than CD, accepted by archive/zip):
	// both lazy index and engine handle it cleanly without extra CD parsing.
	t.Run("NonStandardCDHandledCleanly", func(t *testing.T) {
		weird := bytes.Clone(origBytes)
		eocdOff := bytes.LastIndex(weird, []byte{'P', 'K', 0x05, 0x06})
		if eocdOff < 0 || eocdOff+22 > len(weird) {
			t.Fatal("failed to locate EOCD")
		}
		origCDSize := binary.LittleEndian.Uint32(weird[eocdOff+12 : eocdOff+16])
		binary.LittleEndian.PutUint32(weird[eocdOff+12:eocdOff+16], origCDSize-1)

		p := filepath.Join(t.TempDir(), "weird-cd.epub")
		if err := os.WriteFile(p, weird, 0600); err != nil {
			t.Fatal(err)
		}
		f, err := os.Open(p)
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		info, _ := f.Stat()
		bound := &epubBoundReaderAt{r: f}
		zr2, err := zip.NewReader(bound, info.Size())
		if err != nil {
			t.Fatalf("archive/zip should accept shortened dirSize: %v", err)
		}
		idx := buildEPUBResourceIndexWithBound("weird-cd", "b3", info, zr2, bound, 0)
		if res, handled, err := idx.readEntry(f, "OEBPS/Images/Img-0.png"); err != nil || !handled || res.ContentType != "image/png" {
			t.Fatalf("expected non-standard CD to read directly via archive/zip, got handled=%v err=%v", handled, err)
		}

		// Both GetSection and GetResource must succeed seamlessly.
		engine := NewEngine("", 0)
		defer engine.Close()
		book := &models.Book{ID: "b3", Format: "epub"}
		if sec, err := engine.GetSection(book, f, 0); err != nil || !strings.Contains(sec.HTML, "Chapter 0") {
			t.Fatalf("GetSection failed: sec=%+v err=%v", sec, err)
		}
		if res, err := engine.GetResource(book, f, "OEBPS/Images/Img-0.png"); err != nil || res.ContentType != "image/png" {
			t.Fatalf("GetResource failed: res=%+v err=%v", res, err)
		}
	})

	// 4. Cached lazy index must never retain the caller's *os.File after build or read.
	t.Run("LazyIndexDoesNotRetainFileHandle", func(t *testing.T) {
		largePath := buildLargeTestEPUB(t, 40, 40) // > epubEagerDataOffsetLimit
		var wp weak.Pointer[os.File]
		var idx *epubResourceIndex
		func() {
			f, openErr := os.Open(largePath)
			if openErr != nil {
				t.Fatal(openErr)
			}
			defer f.Close()
			wp = weak.Make(f)
			info, statErr := f.Stat()
			if statErr != nil {
				t.Fatal(statErr)
			}
			bound := &epubBoundReaderAt{r: f}
			zr, zipErr := zip.NewReader(bound, info.Size())
			if zipErr != nil {
				t.Fatal(zipErr)
			}
			idx = buildEPUBResourceIndexWithBound("gc-lazy", "b-gc", info, zr, bound, epubEagerDataOffsetLimit)
			if res, handled, rErr := idx.readEntry(f, "OEBPS/Images/Img-0.png"); rErr != nil || !handled || res.ContentType != "image/png" {
				t.Fatalf("initial lazy read failed: handled=%v err=%v", handled, rErr)
			}
		}()
		for range 5 {
			runtime.GC()
			if wp.Value() == nil {
				break
			}
		}
		runtime.KeepAlive(idx)
		if wp.Value() != nil {
			t.Fatal("cached lazy EPUB index retained caller *os.File")
		}
		// A subsequent caller with a fresh *os.File can still lazily resolve other entries.
		f2, openErr := os.Open(largePath)
		if openErr != nil {
			t.Fatal(openErr)
		}
		defer f2.Close()
		if res, handled, rErr := idx.readEntry(f2, "OEBPS/Images/Img-1.png"); rErr != nil || !handled || res.ContentType != "image/png" {
			t.Fatalf("second-handle lazy read failed: handled=%v err=%v", handled, rErr)
		}
	})
}

type trackingEPUBReader struct {
	r     io.Reader
	reads atomic.Int32
}

func (tr *trackingEPUBReader) Read(p []byte) (int, error) {
	tr.reads.Add(1)
	return tr.r.Read(p)
}

func TestEPUBFlatePoolDetachesReader(t *testing.T) {
	var compressed bytes.Buffer
	fw, err := flate.NewWriter(&compressed, flate.DefaultCompression)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := fw.Write([]byte("pooled flate payload")); err != nil {
		t.Fatal(err)
	}
	if err := fw.Close(); err != nil {
		t.Fatal(err)
	}

	var wp weak.Pointer[trackingEPUBReader]
	rc := func() io.ReadCloser {
		tr := &trackingEPUBReader{r: bytes.NewReader(compressed.Bytes())}
		wp = weak.Make(tr)
		reader := flate.NewReader(tr)
		got, readErr := io.ReadAll(reader)
		if readErr != nil || string(got) != "pooled flate payload" {
			t.Fatalf("flate decode failed: %q err=%v", got, readErr)
		}
		readsBefore := tr.reads.Load()
		releaseFlateReader(reader, true)
		// Reading the reset flate reader must hit epubEOFReader (io.ErrUnexpectedEOF) without touching tr again.
		var buf [8]byte
		if n, eofErr := reader.Read(buf[:]); n != 0 || !errors.Is(eofErr, io.ErrUnexpectedEOF) {
			t.Fatalf("expected reset reader to hit epubEOFReader, got n=%d err=%v", n, eofErr)
		}
		if tr.reads.Load() != readsBefore {
			t.Fatal("pooled flate reader still invoked caller reader after release")
		}
		return reader
	}()

	// Keep rc strongly reachable while running GC; tr must still be collectible.
	for range 5 {
		runtime.GC()
		if wp.Value() == nil {
			break
		}
	}
	runtime.KeepAlive(rc)
	if wp.Value() != nil {
		t.Fatal("releaseFlateReader retained reference to caller io.Reader")
	}
}

func TestEPUBResourceMemoGetOrLoadCoalescingAndPurge(t *testing.T) {
	path := buildTestEPUBFile(t)
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}

	var memo epubResourceMemo
	var loads atomic.Int32
	gate := make(chan struct{})
	started := make(chan struct{})

	const workers = 16
	results := make([]*epubResourceIndex, workers)
	errs := make([]error, workers)
	var wg sync.WaitGroup
	for i := range workers {
		wg.Add(1)
		go func(slot int) {
			defer wg.Done()
			results[slot], errs[slot] = memo.getOrLoad("k1", "book-1", info, func() (*epubResourceIndex, error) {
				if loads.Add(1) == 1 {
					close(started)
				}
				<-gate
				return &epubResourceIndex{key: "k1", bookID: "book-1", info: info}, nil
			})
		}(i)
	}
	<-started
	close(gate)
	wg.Wait()

	if loads.Load() != 1 {
		t.Fatalf("expected exactly 1 coalesced cold load, got %d", loads.Load())
	}
	for i := range workers {
		if errs[i] != nil || results[i] == nil || results[i] != results[0] {
			t.Fatalf("worker %d received inconsistent result: idx=%p err=%v", i, results[i], errs[i])
		}
	}

	// Purge during inflight load must not retain the purged entry in cache.
	memo.purge("book-1")
	gate2 := make(chan struct{})
	started2 := make(chan struct{})
	done2 := make(chan struct{})
	go func() {
		defer close(done2)
		_, _ = memo.getOrLoad("k1", "book-1", info, func() (*epubResourceIndex, error) {
			close(started2)
			<-gate2
			return &epubResourceIndex{key: "k1", bookID: "book-1", info: info}, nil
		})
	}()
	<-started2
	memo.purge("book-1")
	close(gate2)
	<-done2
	if memo.get("k1", info) != nil {
		t.Fatal("expected purge during inflight getOrLoad to prevent retaining stale index")
	}
}
