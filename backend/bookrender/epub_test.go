package bookrender

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"image"
	"image/color"
	"image/png"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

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
