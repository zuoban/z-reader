package bookrender

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/binary"
	"fmt"
	"math/rand/v2"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"z-reader/backend/models"
)

func BenchmarkReaderTextMatching(b *testing.B) {
	for _, workload := range []struct {
		name, text, query string
	}{
		{"ASCIIMiss", strings.Repeat("Z Reader lets you read books. ", 12), " ABSENT "},
		{"MixedHit", strings.Repeat("阅读 📖 Z Reader 的全文搜索。", 12), " z reader "},
		{"DenseHit", strings.Repeat("Aa", 180), "aa"},
		{"RepeatedPrefixMiss", strings.Repeat("a", 16*1024), strings.Repeat("A", 199) + "b"},
	} {
		b.Run(workload.name, func(b *testing.B) {
			matcher := newTextSearchMatcher(strings.TrimSpace(workload.query))
			b.ReportAllocs()
			for b.Loop() {
				for match := range matcher.matches(workload.text) {
					buildSearchExcerpt(workload.text, match.StartByte, match.EndByte)
				}
			}
		})
	}
}

func BenchmarkReaderRenderChapter(b *testing.B) {
	for _, fixture := range []struct {
		name, paragraph string
	}{
		{"Plain", `<p class="line">Chapter text with mixed scripts. 段落包含中文与表情 😀。</p>`},
		{"InlineMarkup", `<p class="line">正文 <em>强调</em> <span>inline text</span><br/>` +
			`<unknown>保留文字</unknown><a href="#start">跳转</a>。</p>`},
	} {
		b.Run(fixture.name, func(b *testing.B) {
			raw := `<html><head><style>.line { text-indent: 2em; }</style></head>` +
				`<body><h1 id="start">Chapter</h1>` + strings.Repeat(fixture.paragraph, 2_000) + `</body></html>`
			opts := SanitizeOptions{ResolveHref: func(_, _ string) string { return "zr:v1:sec=0#start" }}
			b.ReportAllocs()
			for b.Loop() {
				payload, err := SanitizeAndIndexChapter(0, raw, opts)
				if err != nil || len(payload.Blocks) != 2_001 {
					b.Fatalf("render chapter: %v", err)
				}
			}
		})
	}
}

func BenchmarkReaderMOBI6SectionAnchors(b *testing.B) {
	for _, chapters := range []int{64, 4096} {
		b.Run(strconv.Itoa(chapters), func(b *testing.B) {
			var raw strings.Builder
			last := 0
			for range chapters {
				raw.WriteString("<mbp:pagebreak/>")
				for range 4 {
					raw.WriteString("<p>")
					last = raw.Len()
					fmt.Fprintf(&raw, `Note <a filepos="%010d">Back</a></p>`, last)
				}
			}
			book := mobiBook{
				headers:      &mobiHeaders{indx: mobiNoIndex},
				mobiSections: &mobiSections{encoding: 65001, rawText: []byte(raw.String())},
			}
			book.initMOBI6()
			want := `id="filepos` + strconv.Itoa(last) + `"`
			b.ReportAllocs()
			for b.Loop() {
				if got := book.mobi6SectionHTML(chapters - 1); !strings.Contains(got, want) {
					b.Fatalf("missing final anchor %s", want)
				}
			}
		})
	}
}

func BenchmarkReaderKindleIndexedManifest(b *testing.B) {
	const groupSize = 16
	for _, format := range []string{"mobi", "azw3"} {
		for _, size := range []int{128, 1024} {
			b.Run(fmt.Sprintf("%s/%d", format, size), func(b *testing.B) {
				entries := make([]testNCXEntry, size)
				for i := range entries {
					parent := -1
					if i%groupSize != 0 {
						parent = i - i%groupSize
					}
					entries[i] = testNCXEntry{fmt.Sprintf("Chapter %d", i), parent}
				}
				book := testIndexedKindle(b, format, entries)
				for _, stage := range []string{"Decoded", "Cold", "ColdSectionOnly"} {
					b.Run(stage, func(b *testing.B) {
						b.ReportAllocs()
						for b.Loop() {
							if stage != "Decoded" {
								if _, err := book.decodeSections(); err != nil {
									b.Fatal(err)
								}
							}
							if stage == "ColdSectionOnly" {
								part, err := book.renderSection("indexed", "v1", 0)
								if err != nil || len(part.Blocks) != 1 || part.Blocks[0].Text != "chapter" {
									b.Fatalf("first chapter: %v", err)
								}
								continue
							}
							m := book.buildManifest("indexed", "", format, "", "")
							if len(m.TOC) != size/groupSize {
								b.Fatalf("expected %d top-level entries, got %d", size/groupSize, len(m.TOC))
							}
							last := m.TOC[len(m.TOC)-1].Subitems
							if len(last) != groupSize-1 || last[len(last)-1].Section != size-1 {
								b.Fatal("last chapter missing or incorrectly located")
							}
						}
					})
				}
			})
		}
	}
}

func BenchmarkReaderKF8FragmentAssembly(b *testing.B) {
	const paragraphs = 128
	const head, tail = "<html><body>", "</body></html>"
	paragraph := "<p>" + strings.Repeat("A段落 ", 64) + "</p>"
	want := head + strings.Repeat(paragraph, paragraphs) + tail
	for _, count := range []int{1, 128} {
		b.Run(fmt.Sprintf("Fragments%d", count), func(b *testing.B) {
			// The same chapter each time. Each group keeps its outer <p></p> in the
			// skeleton and stores the bytes in between in one FRAG record.
			shell := head + strings.Repeat("<p></p>", count) + tail
			group := strings.Repeat(paragraph, paragraphs/count)
			part := group[len("<p>") : len(group)-len("</p>")]
			frags := make([]testINDXRow, count)
			for i := range frags {
				pos := len(head) + i*len("<p></p>") + len("<p>")
				frags[i] = testINDXRow{formatDec10(pos), []byte{7}, []int{0, i, i * len(part), len(part)}}
			}
			skels := []testINDXRow{{"chapter", []byte{3}, []int{count, 0, len(shell)}}}
			raw := []byte(shell + strings.Repeat(part, count))
			data := assembleTestPDB("Fragmented", testKF8Tables(raw, skels, frags, nil))
			container, err := openMOBIContainer(bytes.NewReader(data), int64(len(data)))
			if err != nil {
				b.Fatal(err)
			}
			book, err := container.decodeSections()
			if err != nil {
				b.Fatal(err)
			}
			b.Run("Assemble", func(b *testing.B) {
				b.ReportAllocs()
				for b.Loop() {
					if got := book.kf8SectionHTML(0); got != want {
						b.Fatal("reconstructed chapter differs from source")
					}
				}
			})
			b.Run("Render", func(b *testing.B) {
				b.ReportAllocs()
				for b.Loop() {
					chapter, err := book.renderSection("fragmented", "v1", 0)
					if err != nil || len(chapter.Blocks) != paragraphs {
						b.Fatalf("rendering %d paragraphs: %v", paragraphs, err)
					}
				}
			})
		})
	}
}

func BenchmarkReaderKF8Navigation(b *testing.B) {
	const chapters, stride = 1024, 32
	bodies := make([]string, chapters)
	for i := range bodies {
		bodies[i] = `<p id="note">Footnote</p>`
	}
	var links strings.Builder
	for fid := stride - 1; fid < chapters; fid += stride {
		fmt.Fprintf(&links, `<a href="kindle:pos:fid:%s:off:0">Note</a>`, strconv.FormatInt(int64(fid), 32))
	}
	bodies[0] += links.String()
	data := assembleTestPDB("Notes", testKF8Chapters(bodies, nil))
	container, err := openMOBIContainer(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		b.Fatal(err)
	}
	book, err := container.decodeSections()
	if err != nil {
		b.Fatal(err)
	}
	b.Run("Resolve32", func(b *testing.B) {
		b.ReportAllocs()
		for b.Loop() {
			for fid := stride - 1; fid < chapters; fid += stride {
				if section, anchor := book.resolveKF8Pos(fid, 0); section != fid || anchor != "note" {
					b.Fatalf("fragment %d resolved to %d#%s", fid, section, anchor)
				}
			}
		}
	})
	b.Run("Render32Links", func(b *testing.B) {
		b.ReportAllocs()
		for b.Loop() {
			payload, err := book.renderSection("notes", "v1", 0)
			if err != nil {
				b.Fatal(err)
			}
			if !strings.Contains(payload.Section.HTML, `data-zr-href="zr:v1:sec=1023#note"`) {
				b.Fatal("last footnote link missing")
			}
		}
	})
}

func BenchmarkReaderPalmDOCTextRecords(b *testing.B) {
	const count, groups = 128, 256
	// Each group expands to four copies of "a b" followed by 文 (15 bytes).
	record := bytes.Repeat([]byte{'a', 0x80 | 'b', 0x80, 0x1e, 3, 0xe6, 0x96, 0x87}, groups)
	records := make([][]byte, count)
	for i := range records {
		records[i] = record
	}
	const textSize = count * groups * 15
	book := testPalmDOCBook(b, textSize, records...)
	book.mobiSections = &mobiSections{}
	b.SetBytes(textSize)
	b.ReportAllocs()
	for b.Loop() {
		if err := book.loadAllTextRecords(); err != nil {
			b.Fatal(err)
		}
		if len(book.rawText) != textSize {
			b.Fatalf("decoded %d bytes, want %d", len(book.rawText), textSize)
		}
		book.rawText = nil
	}
}

// Each iteration starts with no rendered artifacts or decoded book in memory.
func BenchmarkReaderKindleColdThreeSections(b *testing.B) {
	const sectionCount = 128
	chapters := make([]string, sectionCount)
	for i := range chapters {
		chapters[i] = fmt.Sprintf("<h1>Chapter %d</h1><p>%s</p>", i, strings.Repeat("read ", 740))
	}
	for _, format := range []string{"mobi", "azw3"} {
		b.Run(format, func(b *testing.B) {
			var records [][]byte
			if format == "mobi" {
				records = [][]byte{testMOBI6Header(sectionCount)}
				var textSize int
				for _, chapter := range chapters {
					record := []byte("<mbp:pagebreak/>" + chapter)
					records = append(records, record)
					textSize += len(record)
				}
				binary.BigEndian.PutUint32(records[0][4:8], uint32(textSize))
			} else {
				records = testKF8Chapters(chapters, nil)
			}
			// Printable ASCII bytes are valid PalmDOC literals in both fixtures.
			binary.BigEndian.PutUint16(records[0][0:2], 2)
			path := filepath.Join(b.TempDir(), "chapters."+format)
			if err := os.WriteFile(path, assembleTestPDB("Chapters", records), 0o600); err != nil {
				b.Fatal(err)
			}
			file, err := os.Open(path)
			if err != nil {
				b.Fatal(err)
			}
			defer file.Close()
			book := &models.Book{ID: "chapters", Format: format}
			b.ReportAllocs()
			for b.Loop() {
				engine := NewEngine("", 0)
				manifest, err := engine.GetManifest(book, file)
				if err != nil || len(manifest.Sections) != sectionCount {
					b.Fatalf("manifest: %v", err)
				}
				for i := range 3 {
					section, err := engine.GetSection(book, file, i)
					if err != nil || !strings.Contains(section.HTML, fmt.Sprintf("Chapter %d", i)) {
						b.Fatalf("chapter %d: %v", i, err)
					}
				}
				if err := engine.Close(); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}

func BenchmarkReaderWarmSections(b *testing.B) {
	const sectionCount = 32
	engine := NewEngine(b.TempDir(), 64*1024*1024)
	defer engine.Close()
	file, err := os.CreateTemp(b.TempDir(), "sections-*.epub")
	if err != nil {
		b.Fatal(err)
	}
	defer file.Close()
	book := &models.Book{ID: "sections", Format: "epub"}
	cacheKey, _, err := engine.cacheKeyForBook(book, file)
	if err != nil {
		b.Fatal(err)
	}
	manifest := BookManifest{
		BookID: book.ID, Format: book.Format, Mode: ModeReflow, Sections: make([]ManifestSection, sectionCount),
	}
	if err := engine.cache.WriteJSON(cacheKey, "manifest.json", &manifest); err != nil {
		b.Fatal(err)
	}
	const text = "中英文混排的一段内容。Text with enough words to fill a few lines."
	const paragraph = `<p class="line"><span class="note">` + text + `</span></p>`
	section := SectionCachePayload{
		Section: RenderedSection{HTML: strings.Repeat(paragraph, 400), CSS: ".line{margin:0}"},
		Blocks:  make([]PlainBlock, 400),
	}
	for index := range section.Blocks {
		section.Blocks[index] = PlainBlock{Index: index, Text: text}
	}
	section.Section.BlockCount = len(section.Blocks)
	for index := range sectionCount {
		section.Section.Index = index
		if err := engine.cache.WriteJSON(cacheKey, fmt.Sprintf("sec-%d.json", index), &section); err != nil {
			b.Fatal(err)
		}
	}
	b.Run("OpenSection", func(b *testing.B) {
		b.ReportAllocs()
		for b.Loop() {
			if _, err := engine.GetSection(book, file, 0); err != nil {
				b.Fatal(err)
			}
		}
	})
	b.Run("OpenSectionSplitJSON", func(b *testing.B) {
		splitBook := &models.Book{ID: "sections", Format: "epub", ContentHash: "bench-hash-sections"}
		splitKey, _ := BookCacheKeyForHash(splitBook)
		splitEngine := NewEngine(b.TempDir(), 64*1024*1024)
		defer splitEngine.Close()
		splitManifest := manifest
		splitManifest.ContentHash = splitBook.ContentHash
		if err := splitEngine.cache.WriteJSON(splitKey, "manifest.json", &splitManifest); err != nil {
			b.Fatal(err)
		}
		splitSec := section.Section
		splitSec.Index = 0
		if err := splitEngine.cache.WriteJSON(splitKey, "sec-0.json", &splitSec); err != nil {
			b.Fatal(err)
		}
		if err := splitEngine.cache.WriteJSON(splitKey, "sec-0-search.json", section.Blocks); err != nil {
			b.Fatal(err)
		}
		b.ResetTimer()
		b.ReportAllocs()
		for b.Loop() {
			if _, err := splitEngine.GetSectionJSON(splitBook, func() (*os.File, error) {
				return nil, fmt.Errorf("unexpected cold render")
			}, 0); err != nil {
				b.Fatal(err)
			}
		}
	})
	b.Run("SearchBook", func(b *testing.B) {
		b.ReportAllocs()
		ctx := context.Background()
		for b.Loop() {
			err := engine.SearchContent(ctx, book, file, "absent", func(ContentSearchEvent) error {
				return nil
			})
			if err != nil {
				b.Fatal(err)
			}
		}
	})
}

func BenchmarkReaderWarmPDFSearch(b *testing.B) {
	const pageCount = 320
	engine := NewEngine(b.TempDir(), 64*1024*1024)
	defer engine.Close()
	file, err := os.CreateTemp(b.TempDir(), "text-*.pdf")
	if err != nil {
		b.Fatal(err)
	}
	defer file.Close()
	book := &models.Book{ID: "pdf-search", Format: "pdf"}
	cacheKey, _, err := engine.cacheKeyForBook(book, file)
	if err != nil {
		b.Fatal(err)
	}
	manifest := BookManifest{
		BookID: book.ID, Format: book.Format, Mode: ModePaged, Sections: make([]ManifestSection, pageCount),
	}
	if err := engine.cache.WriteJSON(cacheKey, "manifest.json", &manifest); err != nil {
		b.Fatal(err)
	}
	page := RenderedPDFPageText{Width: 612, Height: 792, Spans: make([]PDFTextSpan, 80)}
	for index := range page.Spans {
		page.Spans[index] = PDFTextSpan{
			Index: index, Text: "A reference line in a PDF text layer. 一段用于全文搜索的文字。",
			Top: float64(index) / 80, Left: 0.11458, Width: 0.4325, Height: 0.011875,
		}
	}
	for index := range pageCount {
		page.Page = index
		if err := engine.cache.WriteJSON(cacheKey, fmt.Sprintf("pdf-p%d-text.json", index), &page); err != nil {
			b.Fatal(err)
		}
	}
	b.ReportAllocs()
	ctx := context.Background()
	for b.Loop() {
		if err := engine.SearchContent(ctx, book, file, "absent", func(ContentSearchEvent) error {
			return nil
		}); err != nil {
			b.Fatal(err)
		}
	}
}

func benchmarkEPUBWithStylesheet(b *testing.B, chapters int, chapter string) *os.File {
	b.Helper()
	var opf, css strings.Builder
	opf.WriteString(`<package><manifest>`)
	for index := range chapters {
		fmt.Fprintf(&opf, `<item id="c%d" href="ch%d.xhtml" media-type="application/xhtml+xml"/>`, index, index)
	}
	opf.WriteString(`</manifest><spine>`)
	for index := range chapters {
		fmt.Fprintf(&opf, `<itemref idref="c%d"/>`, index)
	}
	opf.WriteString(`</spine></package>`)
	for index := range 500 {
		fmt.Fprintf(&css, ".line%d {margin-left: 1em; text-indent: 2em; text-align: left; color: red;}\n", index)
	}
	chapter = `<html><head><link rel="stylesheet" href="style.css"/></head><body>` + chapter + `</body></html>`
	var archive bytes.Buffer
	writer := zip.NewWriter(&archive)
	writeEntry := func(name, content string) {
		entry, err := writer.Create(name)
		if err != nil {
			b.Fatal(err)
		}
		if _, err := entry.Write([]byte(content)); err != nil {
			b.Fatal(err)
		}
	}
	writeEntry("OEBPS/content.opf", opf.String())
	writeEntry("OEBPS/style.css", css.String())
	for index := range chapters {
		writeEntry(fmt.Sprintf("OEBPS/ch%d.xhtml", index), chapter)
	}
	if err := writer.Close(); err != nil {
		b.Fatal(err)
	}
	name := filepath.Join(b.TempDir(), "styles.epub")
	if err := os.WriteFile(name, archive.Bytes(), 0o600); err != nil {
		b.Fatal(err)
	}
	file, err := os.Open(name)
	if err != nil {
		b.Fatal(err)
	}
	b.Cleanup(func() { _ = file.Close() })
	return file
}

func BenchmarkReaderEPUBSharedStylesheet(b *testing.B) {
	const chapters = 24
	file := benchmarkEPUBWithStylesheet(b, chapters, `<p class="line0">章节正文。</p>`)
	book := &models.Book{ID: "shared-styles", Format: "epub"}
	b.ReportAllocs()
	for b.Loop() {
		engine := NewEngine("", 0)
		for index := range chapters {
			section, err := engine.GetSection(book, file, index)
			if err != nil || !strings.Contains(section.CSS, ".line499") {
				b.Fatalf("render chapter stylesheet: %v", err)
			}
		}
		if err := engine.Close(); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkReaderEPUBSearch(b *testing.B) {
	const chapters = 24
	const paragraph = `<p class="line0" style="font-style: italic">段落正文 ` +
		`<a href="#start">链接</a> mixed with English and emoji 📖.</p>`
	file := benchmarkEPUBWithStylesheet(b, chapters, strings.Repeat(paragraph, 180))
	book := &models.Book{ID: "search-epub", Format: "epub"}
	search := func(b *testing.B, engine *Engine) {
		b.Helper()
		err := engine.SearchContent(context.Background(), book, file, "absent", func(ContentSearchEvent) error {
			return nil
		})
		if err != nil {
			b.Fatal(err)
		}
	}
	b.Run("Cold", func(b *testing.B) {
		dir := b.TempDir()
		b.ReportAllocs()
		for b.Loop() {
			engine := NewEngine(dir, 64*1024*1024)
			search(b, engine)
			b.StopTimer()
			if err := engine.Close(); err != nil {
				b.Fatal(err)
			}
			if err := os.RemoveAll(dir); err != nil {
				b.Fatal(err)
			}
			b.StartTimer()
		}
	})
	b.Run("Warm", func(b *testing.B) {
		engine := NewEngine(b.TempDir(), 64*1024*1024)
		defer engine.Close()
		search(b, engine)
		b.ReportAllocs()
		for b.Loop() {
			search(b, engine)
		}
	})
}

func BenchmarkReaderEPUBResource(b *testing.B) {
	const resource = "OEBPS/Images/fig.png"
	var opf strings.Builder
	opf.WriteString(`<package><manifest>`)
	for index := range 500 {
		fmt.Fprintf(&opf, `<item id="c%d" href="ch%d.xhtml" media-type="application/xhtml+xml"/>`, index, index)
	}
	opf.WriteString(`</manifest><spine>`)
	for index := range 500 {
		fmt.Fprintf(&opf, `<itemref idref="c%d"/>`, index)
	}
	opf.WriteString(`</spine></package>`)
	data := make([]byte, 256*1024)
	copy(data, []byte("\x89PNG\r\n\x1a\n"))
	random := rand.New(rand.NewPCG(1, 2))
	for offset := 8; offset < len(data); offset++ {
		data[offset] = uint8(random.Uint32())
	}
	var archive bytes.Buffer
	writer := zip.NewWriter(&archive)
	entries := map[string][]byte{"OEBPS/content.opf": []byte(opf.String()), resource: data}
	var imagePaths [8]string
	for index := range imagePaths {
		imagePaths[index] = fmt.Sprintf("OEBPS/Images/fig-%d.png", index)
		entries[imagePaths[index]] = data
	}
	for name, content := range entries {
		entry, err := writer.Create(name)
		if err != nil {
			b.Fatal(err)
		}
		if _, err := entry.Write(content); err != nil {
			b.Fatal(err)
		}
	}
	if err := writer.Close(); err != nil {
		b.Fatal(err)
	}
	reader := bytes.NewReader(archive.Bytes())
	openedArchive, err := openEPUBArchive(reader, reader.Size())
	if err != nil {
		b.Fatal(err)
	}
	b.Run("Open", func(b *testing.B) {
		b.ReportAllocs()
		for b.Loop() {
			if _, err := openEPUBBook(reader, reader.Size()); err != nil {
				b.Fatal(err)
			}
		}
	})
	b.Run("Read", func(b *testing.B) {
		b.ReportAllocs()
		for b.Loop() {
			if _, err := openedArchive.readResource(resource); err != nil {
				b.Fatal(err)
			}
		}
	})
	b.Run("EightImages", func(b *testing.B) {
		name := filepath.Join(b.TempDir(), "images.epub")
		if err := os.WriteFile(name, archive.Bytes(), 0o600); err != nil {
			b.Fatal(err)
		}
		file, err := os.Open(name)
		if err != nil {
			b.Fatal(err)
		}
		defer file.Close()
		metadata := &models.Book{ID: "images", Format: "epub"}
		b.ReportAllocs()
		for b.Loop() {
			engine := NewEngine("", 0)
			for _, imagePath := range imagePaths {
				if _, err := engine.GetResource(metadata, file, imagePath); err != nil {
					b.Fatal(err)
				}
			}
			if err := engine.Close(); err != nil {
				b.Fatal(err)
			}
		}
	})
}

// Compares the old >16 MiB eviction cliff (full PalmDB re-decode on every chapter)
// against the new compact paged-index cache (reads only overlapping text records).
func BenchmarkReaderLargeMOBISections(b *testing.B) {
	const numChapters = 512 // ~18 MiB across ~4,500 PalmDB 4 KiB records (~35 KiB/chapter)
	midChapter := numChapters / 2

	for _, format := range []string{"mobi", "azw3"} {
		b.Run(format, func(b *testing.B) {
			var path string
			if format == "mobi" {
				path, _ = buildLargeTestMOBI6Fixture(b, numChapters)
			} else {
				path, _ = buildLargeTestAZW3Fixture(b, numChapters)
			}
			file, err := os.Open(path)
			if err != nil {
				b.Fatal(err)
			}
			defer file.Close()
			info, err := file.Stat()
			if err != nil {
				b.Fatal(err)
			}
			book := &models.Book{ID: "large-" + format, Format: format, ContentHash: "bench-large-" + format}

			b.Run("FullReDecode", func(b *testing.B) {
				b.ReportAllocs()
				for b.Loop() {
					container, err := openMOBIContainer(file, info.Size())
					if err != nil {
						b.Fatal(err)
					}
					secs, err := container.decodeSections()
					if err != nil {
						b.Fatal(err)
					}
					payload, err := secs.renderSection(book.ID, "v1", midChapter)
					if err != nil || len(payload.Blocks) == 0 {
						b.Fatalf("render chapter %d: %v", midChapter, err)
					}
				}
			})

			b.Run("CompactPagedCached", func(b *testing.B) {
				engine := NewEngine("", 0)
				defer engine.Close()
				// Warm only the compact paged-text index (disk HTML cache disabled).
				if _, err := engine.GetSection(book, file, 0); err != nil {
					b.Fatal(err)
				}
				b.ResetTimer()
				b.ReportAllocs()
				for b.Loop() {
					sec, err := engine.GetSection(book, file, midChapter)
					if err != nil || sec.BlockCount == 0 {
						b.Fatalf("cached paged chapter %d: %v", midChapter, err)
					}
				}
			})
		})
	}
}

// Compares eager per-entry zip.File.DataOffset() against the new lazy CD-offset
// index when cold-opening a 1,000-entry EPUB to read 1 chapter + 1 image.
func BenchmarkReaderLargeEPUBColdOpen(b *testing.B) {
	const (
		numChapters = 500
		numImages   = 500
	)
	var archive bytes.Buffer
	zw := zip.NewWriter(&archive)
	writeEntry := func(name string, method uint16, data []byte) {
		w, err := zw.CreateHeader(&zip.FileHeader{Name: name, Method: method})
		if err != nil {
			b.Fatal(err)
		}
		if _, err := w.Write(data); err != nil {
			b.Fatal(err)
		}
	}
	writeEntry("mimetype", zip.Store, []byte("application/epub+zip"))
	writeEntry("META-INF/container.xml", zip.Deflate, []byte(`<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`))
	var opf strings.Builder
	opf.WriteString(`<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Large Cold EPUB</dc:title></metadata><manifest><item id="css" href="Styles/main.css" media-type="text/css"/>`)
	for i := range numChapters {
		fmt.Fprintf(&opf, `<item id="c%d" href="Text/ch%d.xhtml" media-type="application/xhtml+xml"/>`, i, i)
	}
	for i := range numImages {
		fmt.Fprintf(&opf, `<item id="img%d" href="Images/fig-%d.png" media-type="image/png"/>`, i, i)
	}
	opf.WriteString(`</manifest><spine>`)
	for i := range numChapters {
		fmt.Fprintf(&opf, `<itemref idref="c%d"/>`, i)
	}
	opf.WriteString(`</spine></package>`)
	writeEntry("OEBPS/content.opf", zip.Deflate, []byte(opf.String()))
	writeEntry("OEBPS/Styles/main.css", zip.Deflate, []byte(`.line { text-indent: 2em; }`))

	pngData := make([]byte, 8*1024)
	copy(pngData, []byte("\x89PNG\r\n\x1a\n"))
	random := rand.New(rand.NewPCG(7, 11))
	for i := 8; i < len(pngData); i++ {
		pngData[i] = uint8(random.Uint32())
	}
	for i := range numChapters {
		ch := fmt.Sprintf(`<html><head><link rel="stylesheet" href="../Styles/main.css"/></head><body><h1>Chapter %d</h1><p class="line">Text %d</p><img src="../Images/fig-%d.png"/></body></html>`, i, i, i%numImages)
		writeEntry(fmt.Sprintf("OEBPS/Text/ch%d.xhtml", i), zip.Deflate, []byte(ch))
	}
	for i := range numImages {
		writeEntry(fmt.Sprintf("OEBPS/Images/fig-%d.png", i), zip.Store, pngData)
	}
	if err := zw.Close(); err != nil {
		b.Fatal(err)
	}

	epubPath := filepath.Join(b.TempDir(), "large-1000.epub")
	if err := os.WriteFile(epubPath, archive.Bytes(), 0o600); err != nil {
		b.Fatal(err)
	}
	file, err := os.Open(epubPath)
	if err != nil {
		b.Fatal(err)
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		b.Fatal(err)
	}
	book := &models.Book{ID: "large-cold-epub", Format: "epub", ContentHash: "large-cold-1000"}

	b.Run("EagerDataOffset", func(b *testing.B) {
		b.ReportAllocs()
		for b.Loop() {
			archive, zr, err := openEPUBArchiveWithZip(file, info.Size())
			if err != nil {
				b.Fatal(err)
			}
			eb, err := archive.parsePackage()
			if err != nil {
				b.Fatal(err)
			}
			// Matches f1fd7b4 eager buildEPUBResourceIndex: calls zf.DataOffset()
			// on every resource & text/CSS entry before reading 1 chapter + 1 image.
			idx := buildEPUBResourceIndex("bench-eager", book.ID, info, zr)
			eb.lookup = nil
			eb.file = file
			eb.fileSize = info.Size()
			eb.resIndex = idx
			if _, err := eb.renderSection(book.ID, "v1", 0, nil); err != nil {
				b.Fatal(err)
			}
			if res, handled, err := idx.readEntry(file, "OEBPS/Images/fig-0.png"); err != nil || !handled || res == nil {
				b.Fatalf("eager readEntry: handled=%v err=%v", handled, err)
			}
		}
	})

	b.Run("LazyDataOffset", func(b *testing.B) {
		b.ReportAllocs()
		for b.Loop() {
			eb, pkgCache, err := openEPUBBookWithCache(file, info.Size(), "bench-lazy", book.ID, info)
			if err != nil {
				b.Fatal(err)
			}
			if _, err := eb.renderSection(book.ID, "v1", 0, nil); err != nil {
				b.Fatal(err)
			}
			if res, handled, err := pkgCache.index.readEntry(file, "OEBPS/Images/fig-0.png"); err != nil || !handled || res == nil {
				b.Fatalf("lazy readEntry: handled=%v err=%v", handled, err)
			}
		}
	})
}
