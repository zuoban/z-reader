package handlers

import (
	"archive/zip"
	"bytes"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"z-reader/backend/internal/epubzip"
)

func encodeTestJPEG(t *testing.T, c color.RGBA) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 8, 8))
	for y := 0; y < 8; y++ {
		for x := 0; x < 8; x++ {
			img.Set(x, y, c)
		}
	}
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, nil); err != nil {
		t.Fatalf("encode jpeg: %v", err)
	}
	return buf.Bytes()
}

func encodeTestPNG(t *testing.T, c color.RGBA) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 8, 8))
	for y := 0; y < 8; y++ {
		for x := 0; x < 8; x++ {
			img.Set(x, y, c)
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatalf("encode png: %v", err)
	}
	return buf.Bytes()
}

func buildTestZipReader(t *testing.T, entries []struct {
	name string
	data []byte
}) *zip.Reader {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for _, entry := range entries {
		w, err := zw.Create(entry.name)
		if err != nil {
			t.Fatalf("create zip entry %s: %v", entry.name, err)
		}
		if _, err := w.Write(entry.data); err != nil {
			t.Fatalf("write zip entry %s: %v", entry.name, err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatalf("close zip: %v", err)
	}
	zr, err := zip.NewReader(bytes.NewReader(buf.Bytes()), int64(buf.Len()))
	if err != nil {
		t.Fatalf("open zip reader: %v", err)
	}
	return zr
}

type countingReaderAt struct {
	io.ReaderAt
	bytesRead int
}

func (r *countingReaderAt) ReadAt(p []byte, offset int64) (int, error) {
	n, err := r.ReaderAt.ReadAt(p, offset)
	r.bytesRead += n
	return n, err
}

func TestReadEPUBImageEntrySniffsBeforeReadingCover(t *testing.T) {
	text := bytes.Repeat([]byte("<html>not a cover</html>"), 4096)
	png := encodeTestPNG(t, color.RGBA{R: 30, G: 180, B: 90, A: 255})
	imageData := append(png, make([]byte, 1024)...)
	var archive bytes.Buffer
	writer := zip.NewWriter(&archive)
	for _, entry := range []struct {
		name string
		data []byte
	}{
		{"cover.xhtml", text},
		{"cover.png", imageData},
	} {
		file, err := writer.CreateHeader(&zip.FileHeader{Name: entry.name, Method: zip.Store})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := file.Write(entry.data); err != nil {
			t.Fatal(err)
		}
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	input := &countingReaderAt{ReaderAt: bytes.NewReader(archive.Bytes())}
	reader, err := zip.NewReader(input, int64(archive.Len()))
	if err != nil {
		t.Fatal(err)
	}

	input.bytesRead = 0
	if _, _, ok := readEPUBImageEntry(reader.File[0]); ok {
		t.Fatal("accepted a non-image cover")
	}
	if input.bytesRead > 1024 {
		t.Fatalf("read %d bytes for a non-image cover, including ZIP headers", input.bytesRead)
	}

	cover := reader.File[1]
	if data, mime, ok := readEPUBImageEntry(cover); !ok || mime != "image/png" || !bytes.Equal(data, imageData) {
		t.Fatalf("image cover = %d bytes, %q, %t", len(data), mime, ok)
	}
	// Damage a byte beyond the MIME prefix. Reading to EOF must catch the bad CRC.
	offset, err := cover.DataOffset()
	if err != nil {
		t.Fatal(err)
	}
	archive.Bytes()[offset+int64(len(imageData))-1] ^= 1
	if _, _, ok := readEPUBImageEntry(cover); ok {
		t.Fatal("accepted a corrupt image cover")
	}
}

func TestExtractEPUBCoverSkipsNonImageCoverEntries(t *testing.T) {
	coverJPEG := encodeTestJPEG(t, color.RGBA{R: 200, G: 50, B: 50, A: 255})
	zr := buildTestZipReader(t, []struct {
		name string
		data []byte
	}{
		{name: "OEBPS/cover.xhtml", data: []byte("<html><body><img src='images/cover.jpg'/></body></html>")},
		{name: "OEBPS/cover.css", data: []byte("body { margin: 0; }")},
		{name: "OEBPS/images/cover.jpg", data: coverJPEG},
	})

	data, contentType, err := extractEPUBCoverFromReader(zr)
	if err != nil {
		t.Fatalf("expected cover image to be extracted, got error: %v", err)
	}
	if contentType != "image/jpeg" {
		t.Fatalf("contentType = %q, want image/jpeg", contentType)
	}
	if !bytes.Equal(data, coverJPEG) {
		t.Fatal("extracted cover bytes do not match original JPEG")
	}
}

func TestExtractEPUBCoverPrefersEPUB3CoverImageProperty(t *testing.T) {
	epub3PNG := encodeTestPNG(t, color.RGBA{R: 40, G: 120, B: 220, A: 255})
	decoyJPEG := encodeTestJPEG(t, color.RGBA{R: 10, G: 10, B: 10, A: 255})

	containerXML := `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OPS/package.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`
	opfXML := `<?xml version="1.0" encoding="UTF-8"?>
<package version="3.0" xmlns="http://www.idpf.org/2007/opf">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>EPUB3 Book</dc:title>
    <dc:creator>Ada</dc:creator>
  </metadata>
  <manifest>
    <item id="hero" href="assets/book%20art.png" media-type="image/png" properties="cover-image"/>
    <item id="decoy" href="cover.jpg" media-type="image/jpeg"/>
  </manifest>
</package>`

	zr := buildTestZipReader(t, []struct {
		name string
		data []byte
	}{
		{name: "META-INF/container.xml", data: []byte(containerXML)},
		{name: "OPS/package.opf", data: []byte(opfXML)},
		{name: "OPS/cover.jpg", data: decoyJPEG},
		{name: "OPS/assets/book art.png", data: epub3PNG},
	})

	pkg, _ := readEPUBPackage(epubzip.New(zr))
	meta := metadataFromEPUBPackage(pkg)
	if meta.Title != "EPUB3 Book" || meta.Author != "Ada" {
		t.Fatalf("meta = %+v, want Title='EPUB3 Book' Author='Ada'", meta)
	}

	data, contentType, err := extractEPUBCoverFromReader(zr)
	if err != nil {
		t.Fatalf("extract cover: %v", err)
	}
	if contentType != "image/png" || !bytes.Equal(data, epub3PNG) {
		t.Fatalf("got contentType=%q len=%d, want EPUB3 PNG len=%d", contentType, len(data), len(epub3PNG))
	}
}

func TestIndexEPUBEntriesMatchesMixedCaseAndUnicodeNames(t *testing.T) {
	reader := buildTestZipReader(t, []struct {
		name string
		data []byte
	}{
		{name: "OPS/Kelvin-Sigma-Σ.png"},
		{name: "OPS/kelvin-sigma-σ.png"},
	})
	lookup := epubzip.New(reader).Lookup

	// Non-exact matches use the same fold group and return the earliest entry.
	if got := lookup("ops/Kelvin-ſigma-ς.PNG"); got != reader.File[0] {
		t.Fatalf("folded match = %v, want first entry", got)
	}
	if got := lookup("OPS/kelvin-sigma-σ.png"); got != reader.File[1] {
		t.Fatalf("exact match = %v, want second entry", got)
	}
}

func TestWriteNormalizedEPUBZipPreservesEntriesAtExpansionLimit(t *testing.T) {
	entries := []struct {
		name string
		data []byte
	}{
		{name: "book.epub/Text/first.xhtml", data: bytes.Repeat([]byte("first"), 7_000)},
		{name: "book.epub/Text/empty.xhtml"},
		{name: "book.epub/Text/last.xhtml", data: []byte("last")},
	}
	reader := buildTestZipReader(t, entries)
	limit := int64(len(entries[0].data) + len(entries[2].data))
	var output bytes.Buffer
	if err := writeNormalizedEPUBZip(reader, "book.epub/", &output, limit); err != nil {
		t.Fatal(err)
	}
	normalized, err := zip.NewReader(bytes.NewReader(output.Bytes()), int64(output.Len()))
	if err != nil {
		t.Fatal(err)
	}
	if len(normalized.File) != len(entries) {
		t.Fatalf("got %d entries, want %d", len(normalized.File), len(entries))
	}
	for i, file := range normalized.File {
		want := entries[i]
		if file.Name != want.name[len("book.epub/"):] {
			t.Fatalf("unexpected normalized name %q", file.Name)
		}
		data, err := readZipFileWithLimit(file, limit)
		if err != nil || !bytes.Equal(data, want.data) {
			t.Fatalf("%s: got %d bytes, want %d, err %v", file.Name, len(data), len(want.data), err)
		}
	}
	output.Reset()
	if err := writeNormalizedEPUBZip(reader, "book.epub/", &output, limit-1); err == nil {
		t.Fatal("expected expansion limit error")
	}
}

func TestNormalizeEPUBZipEntryNamePreservesNestedPath(t *testing.T) {
	for _, tt := range []struct{ name, want string }{
		{"///Édition.EPUB/META-INF/Container.XML", "meta-inf/container.xml"},
		{"Édition.EPUB//META-INF/Container.XML", "/meta-inf/container.xml"},
		{"OPS/Édition.EPUB/MIMETYPE", "ops/édition.epub/mimetype"},
		{"Édition.EPUB", "édition.epub"},
	} {
		if got := normalizeEPUBZipEntryName(tt.name); got != tt.want {
			t.Errorf("normalize %q = %q, want %q", tt.name, got, tt.want)
		}
	}
}

func TestEPUBPackageRootRequiresOneWrapper(t *testing.T) {
	for _, tt := range []struct {
		name  string
		paths []string
		want  string
	}{
		{"flat", []string{"mimetype", "META-INF/container.xml", "book.epub/Text/chapter.xhtml"}, ""},
		{"same wrapper", []string{"Édition.EPUB/Mimetype", "édition.epub/META-INF/Container.XML"}, "édition.epub/"},
		{"different wrappers", []string{"one.epub/mimetype", "two.epub/META-INF/container.xml", "one.epub/META-INF/container.xml"}, ""},
		{"unrecognized marker paths", []string{"book.epub//mimetype", "book.epub/wrap/META-INF/container.xml"}, ""},
	} {
		t.Run(tt.name, func(t *testing.T) {
			reader := &zip.Reader{}
			for _, name := range tt.paths {
				reader.File = append(reader.File, &zip.File{FileHeader: zip.FileHeader{Name: name}})
			}
			if got, ok := epubPackageRoot(reader); got != tt.want || ok != (tt.want != "") {
				t.Fatalf("root = %q, %t, want %q, %t", got, ok, tt.want, tt.want != "")
			}
		})
	}
}

func TestFindEPUBOPFFileFallsBackToFirstMatchingExtension(t *testing.T) {
	reader := buildTestZipReader(t, []struct {
		name string
		data []byte
	}{
		{name: "a"},
		{name: "Book/ignored.OPF/"},
		{name: "Book/ignored.OPF.bak"},
		{name: "图书/Package.OpF"},
		{name: "Book/another.opf"},
	})
	archive := epubzip.New(reader)
	if got := archive.FindPackage(maxEPUBMetadataBytes, readZipFileWithLimit); got != reader.File[3] {
		t.Fatalf("fallback match = %v, want %q", got, reader.File[3].Name)
	}
}

func TestReadEPUBPackageContainerPrecedenceAndLimit(t *testing.T) {
	const container = `<container><rootfiles>
		<rootfile full-path="missing.opf"/>
		<rootfile full-path=" OPS\package%20name.opf "/>
		<rootfile full-path="OEBPS/content.opf"/>
	</rootfiles></container>`
	opf := func(title string) []byte {
		return []byte(`<package><metadata><title>` + title + `</title></metadata></package>`)
	}
	oversized := container + strings.Repeat(" ", maxEPUBMetadataBytes)
	for _, tt := range []struct {
		name, container, wantTitle, wantDir string
	}{
		{"first existing rootfile", container, "Container package", "OPS"},
		{"container exceeds metadata limit", oversized, "Common package", "OEBPS"},
		{"malformed container", `<container>`, "Common package", "OEBPS"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			reader := buildTestZipReader(t, []struct {
				name string
				data []byte
			}{
				{name: "first.opf", data: opf("First ZIP entry")},
				{name: "META-INF/container.xml", data: []byte(tt.container)},
				{name: "OPS/package name.opf", data: opf("Decoded path")},
				{name: "OPS/package%20name.opf", data: opf("Container package")},
				{name: "OEBPS/content.opf", data: opf("Common package")},
			})
			pkg, dir := readEPUBPackage(epubzip.New(reader))
			if title := metadataFromEPUBPackage(pkg).Title; title != tt.wantTitle || dir != tt.wantDir {
				t.Fatalf("package title = %q, dir = %q, want %q, %q", title, dir, tt.wantTitle, tt.wantDir)
			}
		})
	}
}

func TestExtractEPUBCoverUsesEPUB2MetaCover(t *testing.T) {
	frontJPEG := encodeTestJPEG(t, color.RGBA{R: 30, G: 180, B: 90, A: 255})
	decoyJPEG := encodeTestJPEG(t, color.RGBA{R: 180, G: 30, B: 90, A: 255})

	containerXML := `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="book/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`
	opfXML := `<?xml version="1.0" encoding="UTF-8"?>
<package version="2.0" xmlns="http://www.idpf.org/2007/opf">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>EPUB2 Book</dc:title>
    <dc:creator>Grace</dc:creator>
    <meta name="cover" content=" "/>
    <meta name=" COVER " content=" FrOnT-ImG "/>
  </metadata>
  <manifest>
    <item id="FRONT-IMG" href="img/missing.jpg" media-type="image/jpeg"/>
    <item id="front-img" href="img/front.jpg" media-type="image/jpeg"/>
    <item id="Front-img" href="img/back.jpg" media-type="image/jpeg"/>
  </manifest>
</package>`

	zr := buildTestZipReader(t, []struct {
		name string
		data []byte
	}{
		{name: "META-INF/container.xml", data: []byte(containerXML)},
		{name: "book/content.opf", data: []byte(opfXML)},
		{name: "book/img/front.jpg", data: frontJPEG},
		{name: "book/img/back.jpg", data: decoyJPEG},
	})

	data, contentType, err := extractEPUBCoverFromReader(zr)
	if err != nil {
		t.Fatalf("extract cover: %v", err)
	}
	if contentType != "image/jpeg" || !bytes.Equal(data, frontJPEG) {
		t.Fatalf("got contentType=%q len=%d, want EPUB2 JPEG len=%d", contentType, len(data), len(frontJPEG))
	}
}

func TestOpenUploadFileReadsRegularNestedUpload(t *testing.T) {
	dir := t.TempDir()
	if err := os.Mkdir(filepath.Join(dir, "library"), 0700); err != nil {
		t.Fatal(err)
	}
	name := filepath.Join("library", "book.epub")
	if err := os.WriteFile(filepath.Join(dir, name), []byte("book"), 0600); err != nil {
		t.Fatal(err)
	}
	file, info, err := openUploadFile(dir, name)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	if info.Name() != "book.epub" || info.Size() != 4 {
		t.Fatal("unexpected file metadata")
	}
	if dirFile, _, err := openUploadFile(dir, "library"); err == nil {
		dirFile.Close()
		t.Fatal("expected upload reads to require a regular file")
	}
}

func TestWriteNormalizedEPUBZipWritesMimetypeFirstAndUncompressed(t *testing.T) {
	entries := []struct {
		name string
		data []byte
	}{
		{name: "book.epub/META-INF/container.xml", data: []byte("<container/>")},
		{name: "book.epub/OEBPS/chapter1.xhtml", data: []byte("<html>chapter</html>")},
		{name: "book.epub/mimetype", data: []byte("application/epub+zip")},
	}
	reader := buildTestZipReader(t, entries)

	var output bytes.Buffer
	if err := writeNormalizedEPUBZip(reader, "book.epub/", &output, maxEPUBExpandedBytes); err != nil {
		t.Fatalf("writeNormalizedEPUBZip failed: %v", err)
	}

	normalized, err := zip.NewReader(bytes.NewReader(output.Bytes()), int64(output.Len()))
	if err != nil {
		t.Fatalf("zip.NewReader failed: %v", err)
	}
	if len(normalized.File) != 3 {
		t.Fatalf("got %d entries, want 3", len(normalized.File))
	}
	first := normalized.File[0]
	if first.Name != "mimetype" {
		t.Fatalf("first entry = %q, want %q", first.Name, "mimetype")
	}
	if first.Method != zip.Store {
		t.Fatalf("mimetype compression method = %d, want zip.Store (%d)", first.Method, zip.Store)
	}
	firstData, err := readZipFileWithLimit(first, 128)
	if err != nil || string(firstData) != "application/epub+zip" {
		t.Fatalf("mimetype content = (%q, %v), want application/epub+zip", string(firstData), err)
	}

	mimetypeCount := 0
	for _, entry := range normalized.File {
		if entry.Name == "mimetype" {
			mimetypeCount++
		}
	}
	if mimetypeCount != 1 {
		t.Fatalf("expected exactly 1 mimetype entry, got %d", mimetypeCount)
	}
	if normalized.File[1].Name != "META-INF/container.xml" || normalized.File[2].Name != "OEBPS/chapter1.xhtml" {
		t.Fatalf("unexpected remaining entry order: %q, %q", normalized.File[1].Name, normalized.File[2].Name)
	}
}

func TestMetadataFromEPUBPackageJoinsUniqueCreators(t *testing.T) {
	containerXML := `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`
	opfXML := `<?xml version="1.0" encoding="UTF-8"?>
<package version="3.0" xmlns="http://www.idpf.org/2007/opf">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>Multi Author Book</dc:title>
    <dc:creator>  Ada Lovelace </dc:creator>
    <dc:creator>   </dc:creator>
    <dc:creator>Charles Babbage</dc:creator>
    <dc:creator>Ada Lovelace</dc:creator>
    <dc:creator>Grace Hopper</dc:creator>
  </metadata>
</package>`

	zr := buildTestZipReader(t, []struct {
		name string
		data []byte
	}{
		{name: "META-INF/container.xml", data: []byte(containerXML)},
		{name: "OEBPS/content.opf", data: []byte(opfXML)},
	})

	pkg, _ := readEPUBPackage(epubzip.New(zr))
	meta := metadataFromEPUBPackage(pkg)
	if meta.Title != "Multi Author Book" {
		t.Fatalf("meta.Title = %q, want %q", meta.Title, "Multi Author Book")
	}
	const wantAuthor = "Ada Lovelace, Charles Babbage, Grace Hopper"
	if meta.Author != wantAuthor {
		t.Fatalf("meta.Author = %q, want %q", meta.Author, wantAuthor)
	}
}

func TestEPUBMetadataFromPackageSanitizesOversizedAndWhitespace(t *testing.T) {
	pkg := &epubPackage{}
	pkg.Metadata.Title = "  \n\t " + strings.Repeat("书", 16000) + "  "
	pkg.Metadata.Authors = []string{
		"   ",
		"\t" + strings.Repeat("作", 16000) + "\r\n",
	}

	meta := metadataFromEPUBPackage(pkg)
	if got := len([]rune(meta.Title)); got != maxBookTitleRunes {
		t.Fatalf("meta.Title rune len = %d, want %d", got, maxBookTitleRunes)
	}
	if got := len([]rune(meta.Author)); got != maxBookAuthorRunes {
		t.Fatalf("meta.Author rune len = %d, want %d", got, maxBookAuthorRunes)
	}

	wsPkg := &epubPackage{}
	wsPkg.Metadata.Title = " \r\n\t\uFEFF "
	wsPkg.Metadata.Authors = []string{" \n\t "}
	wsMeta := metadataFromEPUBPackage(wsPkg)
	if wsMeta.Title != "" || wsMeta.Author != "" {
		t.Fatalf("expected whitespace-only metadata to sanitize to empty, got %+v", wsMeta)
	}
}

func TestEPUBCoverRejectsUnsupportedBMPAndICO(t *testing.T) {
	// Valid BMP header (http.DetectContentType returns image/bmp).
	bmpData := append([]byte{'B', 'M', 0x36, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x36, 0x00, 0x00, 0x00}, make([]byte, 48)...)
	// Valid ICO header (http.DetectContentType returns image/x-icon).
	icoData := append([]byte{0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x10, 0x10, 0x00, 0x00, 0x01, 0x00, 0x20, 0x00}, make([]byte, 48)...)
	svgData := []byte(`<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>`)

	zr := buildTestZipReader(t, []struct {
		name string
		data []byte
	}{
		{name: "OEBPS/cover.bmp", data: bmpData},
		{name: "OEBPS/cover.ico", data: icoData},
		{name: "OEBPS/cover.svg", data: svgData},
	})

	for _, entry := range zr.File {
		if data, mime, ok := readEPUBImageEntry(entry); ok {
			t.Fatalf("readEPUBImageEntry(%s) unexpectedly accepted %q (%d bytes)", entry.Name, mime, len(data))
		}
	}

	if _, _, err := extractEPUBCoverFromReader(zr); err == nil {
		t.Fatal("expected extractEPUBCoverFromReader to reject EPUB containing only BMP/ICO/SVG covers")
	}

	// When manifest points to BMP/ICO first and a valid PNG fallback exists, skip unsafe cover and use safe PNG.
	safePNG := encodeTestPNG(t, color.RGBA{R: 10, G: 200, B: 90, A: 255})
	containerXML := `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`
	opfXML := `<?xml version="1.0" encoding="UTF-8"?>
<package version="3.0" xmlns="http://www.idpf.org/2007/opf">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Safe Cover</dc:title></metadata>
  <manifest>
    <item id="bmp-cover" href="cover.bmp" media-type="image/bmp" properties="cover-image"/>
    <item id="ico-cover" href="cover.ico" media-type="image/x-icon"/>
    <item id="png-cover" href="cover.png" media-type="image/png"/>
  </manifest>
</package>`

	zrWithFallback := buildTestZipReader(t, []struct {
		name string
		data []byte
	}{
		{name: "META-INF/container.xml", data: []byte(containerXML)},
		{name: "OEBPS/content.opf", data: []byte(opfXML)},
		{name: "OEBPS/cover.bmp", data: bmpData},
		{name: "OEBPS/cover.ico", data: icoData},
		{name: "OEBPS/cover.png", data: safePNG},
	})

	gotData, gotType, err := extractEPUBCoverFromReader(zrWithFallback)
	if err != nil {
		t.Fatalf("expected fallback to safe PNG cover, got err=%v", err)
	}
	if gotType != "image/png" || !bytes.Equal(gotData, safePNG) {
		t.Fatalf("got contentType=%q len=%d, want image/png len=%d", gotType, len(gotData), len(safePNG))
	}
}
