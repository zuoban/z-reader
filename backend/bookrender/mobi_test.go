package bookrender

import (
	"bytes"
	"context"
	"encoding/binary"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"

	"z-reader/backend/models"
)

func buildTestMOBI6(t *testing.T, imgBytes []byte) string {
	t.Helper()
	htmlBody := `<html><body><h1>MOBI Chapter 1</h1><p>Hello MOBI Reader</p><p><img recindex="1"/></p><mbp:pagebreak/><h2>MOBI Chapter 2</h2><p>Second MOBI Section</p></body></html>`

	records := [][]byte{testMOBI6Header(1), []byte(htmlBody), imgBytes}
	pdb := assembleTestPDB("SampleMOBI", records)
	p := filepath.Join(t.TempDir(), "sample.mobi")
	if err := os.WriteFile(p, pdb, 0600); err != nil {
		t.Fatalf("write mobi: %v", err)
	}
	return p
}

func testMOBI6Header(textRecords int) []byte {
	const mobiHeaderLen = 232
	rec0 := make([]byte, 16+mobiHeaderLen)
	binary.BigEndian.PutUint16(rec0[0:2], 1) // uncompressed
	binary.BigEndian.PutUint16(rec0[8:10], uint16(textRecords))
	binary.BigEndian.PutUint16(rec0[10:12], 4096)
	copy(rec0[16:20], "MOBI")
	binary.BigEndian.PutUint32(rec0[20:24], mobiHeaderLen)
	binary.BigEndian.PutUint32(rec0[24:28], 2)
	binary.BigEndian.PutUint32(rec0[28:32], 65001) // UTF-8
	binary.BigEndian.PutUint32(rec0[36:40], 6)     // MOBI 6
	binary.BigEndian.PutUint32(rec0[108:112], uint32(1+textRecords))
	binary.BigEndian.PutUint32(rec0[244:248], mobiNoIndex)

	titleBytes := []byte("Sample MOBI Book")
	fullNameOff := len(rec0)
	binary.BigEndian.PutUint32(rec0[84:88], uint32(fullNameOff))
	binary.BigEndian.PutUint32(rec0[88:92], uint32(len(titleBytes)))
	return append(rec0, titleBytes...)
}

type testINDXRow struct {
	name      string
	ctrlBytes []byte
	varlens   []int
}

func buildTestINDX(tagDefs [][4]byte, numCtrl int, entries []testINDXRow, cncxStrings []string) [][]byte {
	// Header record (INDX + TAGX)
	hdr := make([]byte, 192)
	copy(hdr[0:4], "INDX")
	binary.BigEndian.PutUint32(hdr[4:8], 192)
	binary.BigEndian.PutUint32(hdr[24:28], 1)     // 1 index data record
	binary.BigEndian.PutUint32(hdr[28:32], 65001) // UTF-8
	if len(cncxStrings) > 0 {
		binary.BigEndian.PutUint32(hdr[52:56], 1) // 1 CNCX record
	}
	tagx := make([]byte, 12+len(tagDefs)*4)
	copy(tagx[0:4], "TAGX")
	binary.BigEndian.PutUint32(tagx[4:8], uint32(len(tagx)))
	binary.BigEndian.PutUint32(tagx[8:12], uint32(numCtrl))
	for i, td := range tagDefs {
		copy(tagx[12+i*4:12+i*4+4], td[:])
	}
	hdr = append(hdr, tagx...)

	// Data record
	dataRec := make([]byte, 192)
	copy(dataRec[0:4], "INDX")
	binary.BigEndian.PutUint32(dataRec[4:8], 192)
	binary.BigEndian.PutUint32(dataRec[24:28], uint32(len(entries)))

	var entryOffsets []uint16
	for _, e := range entries {
		entryOffsets = append(entryOffsets, uint16(len(dataRec)))
		dataRec = append(dataRec, byte(len(e.name)))
		dataRec = append(dataRec, []byte(e.name)...)
		dataRec = append(dataRec, e.ctrlBytes...)
		for _, v := range e.varlens {
			dataRec = append(dataRec, encodeTestVarLen(v)...)
		}
	}
	idxtOff := len(dataRec)
	binary.BigEndian.PutUint32(dataRec[20:24], uint32(idxtOff))
	dataRec = append(dataRec, []byte("IDXT")...)
	for _, off := range entryOffsets {
		var b [2]byte
		binary.BigEndian.PutUint16(b[:], off)
		dataRec = append(dataRec, b[:]...)
	}

	out := [][]byte{hdr, dataRec}
	if len(cncxStrings) > 0 {
		var cncx []byte
		for _, s := range cncxStrings {
			cncx = append(cncx, encodeTestVarLen(len(s))...)
			cncx = append(cncx, []byte(s)...)
		}
		out = append(out, cncx)
	}
	return out
}

func encodeTestVarLen(v int) []byte {
	var parts []byte
	for {
		parts = append(parts, byte(v&0x7F))
		v >>= 7
		if v == 0 {
			break
		}
	}
	for i, j := 0, len(parts)-1; i < j; i, j = i+1, j-1 {
		parts[i], parts[j] = parts[j], parts[i]
	}
	parts[len(parts)-1] |= 0x80
	return parts
}

func testKF8Records(imgBytes []byte) [][]byte {
	return testKF8Chapters([]string{
		`<h1 aid="ch1">AZW3 Chapter 1</h1><p>Hello AZW3 Reader</p><img src="kindle:embed:0001"/>`,
		`<h2 aid="ch2">AZW3 Chapter 2</h2><p>Second AZW3 Section</p>`,
	}, imgBytes)
}

func testKF8Chapters(chapters []string, imgBytes []byte) [][]byte {
	const skel = "<html><body></body></html>"
	var text bytes.Buffer
	var skels, frags []testINDXRow
	for i, chapter := range chapters {
		offset := text.Len()
		skels = append(skels, testINDXRow{formatDec10(i), []byte{3}, []int{1, offset, len(skel)}})
		frags = append(frags, testINDXRow{formatDec10(offset + len("<html><body>")), []byte{7}, []int{0, i, 0, len(chapter)}})
		text.WriteString(skel)
		text.WriteString(chapter)
	}
	return testKF8Tables(text.Bytes(), skels, frags, imgBytes)
}

func testKF8Tables(text []byte, skels, frags []testINDXRow, imgBytes []byte) [][]byte {
	// SKEL INDX: tag 1 (numFrag, 1 value, mask 0x01), tag 6 (offset+len, 2 values, mask 0x02)
	skelRecs := buildTestINDX(
		[][4]byte{{1, 1, 0x01, 0}, {6, 2, 0x02, 0}, {0, 0, 0, 1}},
		1, skels, nil,
	)

	// FRAG INDX: tag 2 (cncx selector, mask 0x01), tag 4 (index/fid, mask 0x02), tag 6 (offset+len, 2 values, mask 0x04)
	fragRecs := buildTestINDX(
		[][4]byte{{2, 1, 0x01, 0}, {4, 1, 0x02, 0}, {6, 2, 0x04, 0}, {0, 0, 0, 1}},
		1, frags, []string{""},
	)

	const recordSize = 4096
	textRecords := (len(text) + recordSize - 1) / recordSize
	skelIdx := uint32(1 + textRecords)
	fragIdx := skelIdx + uint32(len(skelRecs))
	resStart := fragIdx + uint32(len(fragRecs))

	const mobiHeaderLen = 248
	rec0 := make([]byte, 16+mobiHeaderLen)
	binary.BigEndian.PutUint16(rec0[0:2], 1)
	binary.BigEndian.PutUint32(rec0[4:8], uint32(len(text)))
	binary.BigEndian.PutUint16(rec0[8:10], uint16(textRecords))
	binary.BigEndian.PutUint16(rec0[10:12], recordSize)
	copy(rec0[16:20], "MOBI")
	binary.BigEndian.PutUint32(rec0[20:24], mobiHeaderLen)
	binary.BigEndian.PutUint32(rec0[24:28], 2)
	binary.BigEndian.PutUint32(rec0[28:32], 65001)
	binary.BigEndian.PutUint32(rec0[36:40], 8) // KF8
	binary.BigEndian.PutUint32(rec0[108:112], resStart)
	binary.BigEndian.PutUint32(rec0[192:196], mobiNoIndex) // no FDST
	binary.BigEndian.PutUint32(rec0[244:248], mobiNoIndex) // no NCX
	binary.BigEndian.PutUint32(rec0[248:252], fragIdx)
	binary.BigEndian.PutUint32(rec0[252:256], skelIdx)
	binary.BigEndian.PutUint32(rec0[260:264], mobiNoIndex)

	titleBytes := []byte("Sample AZW3 Book")
	binary.BigEndian.PutUint32(rec0[84:88], uint32(len(rec0)))
	binary.BigEndian.PutUint32(rec0[88:92], uint32(len(titleBytes)))
	rec0 = append(rec0, titleBytes...)

	records := [][]byte{rec0}
	for start := 0; start < len(text); start += recordSize {
		records = append(records, text[start:min(start+recordSize, len(text))])
	}
	records = append(records, skelRecs...)
	records = append(records, fragRecs...)
	records = append(records, imgBytes)
	return records
}

func buildTestAZW3(t *testing.T, imgBytes []byte) string {
	t.Helper()
	pdb := assembleTestPDB("SampleAZW3", testKF8Records(imgBytes))
	p := filepath.Join(t.TempDir(), "sample.azw3")
	if err := os.WriteFile(p, pdb, 0600); err != nil {
		t.Fatalf("write azw3: %v", err)
	}
	return p
}

func formatDec10(n int) string {
	var b [10]byte
	for i := 9; i >= 0; i-- {
		b[i] = byte('0' + n%10)
		n /= 10
	}
	return string(b[:])
}

func assembleTestPDB(name string, records [][]byte) []byte {
	hdr := make([]byte, 78)
	copy(hdr[:min(31, len(name))], name)
	copy(hdr[60:68], "BOOKMOBI")
	binary.BigEndian.PutUint16(hdr[76:78], uint16(len(records)))

	table := make([]byte, len(records)*8)
	off := 78 + len(table)
	for i, rec := range records {
		binary.BigEndian.PutUint32(table[i*8:i*8+4], uint32(off))
		off += len(rec)
	}
	var out bytes.Buffer
	out.Write(hdr)
	out.Write(table)
	for _, rec := range records {
		out.Write(rec)
	}
	return out.Bytes()
}

func TestOpenPDBPreservesRecordOffsets(t *testing.T) {
	data := assembleTestPDB("Palm Name", [][]byte{[]byte("first"), nil, []byte("last")})
	copy(data[60:68], "TEXtREAd")
	binary.BigEndian.PutUint32(data[78:82], 80) // inside the table, allowed by the renderer
	pdb, err := openPDB(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		t.Fatal(err)
	}
	if got, err := pdb.loadRecord(0); err != nil || !bytes.Equal(got, data[80:pdb.offsets[1]]) {
		t.Fatalf("record starting in the table: data=%x, err=%v", got, err)
	}
	if got, err := pdb.loadRecord(1); err != nil || got == nil || len(got) != 0 {
		t.Fatalf("empty record: data=%#v, err=%v", got, err)
	}

	binary.BigEndian.PutUint32(data[78:82], uint32(len(data)))
	pdb, err = openPDB(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pdb.loadRecord(0); err == nil || err.Error() != "PalmDB record 0 invalid range" {
		t.Fatalf("backwards record: err=%v", err)
	}

	copy(data[60:68], "UNKNOWN!")
	if _, err := openPDB(bytes.NewReader(data), 78); err == nil || err.Error() != `unsupported PalmDB magic "UNKNOWN!"` {
		t.Fatalf("bad magic with truncated table: err=%v", err)
	}
}

func TestComboMOBIReadsKF8BodyUsingOuterBoundary(t *testing.T) {
	const boundary = 3 // legacy header, text, BOUNDARY, then the KF8 header
	const headerLen = 232
	outer := make([]byte, 16+headerLen)
	binary.BigEndian.PutUint16(outer[0:2], 1)
	binary.BigEndian.PutUint16(outer[8:10], 1)
	copy(outer[16:20], "MOBI")
	binary.BigEndian.PutUint32(outer[20:24], headerLen)
	binary.BigEndian.PutUint32(outer[36:40], 6)
	binary.BigEndian.PutUint32(outer[128:132], 0x40)
	exth := []byte("EXTH")
	for _, n := range []uint32{24, 1, 121, 12, boundary} {
		exth = binary.BigEndian.AppendUint32(exth, n)
	}
	kf8 := testKF8Records(buildTestPNG(t))
	binary.BigEndian.PutUint32(outer[108:112], boundary+uint32(len(kf8))-1)
	records := [][]byte{append(outer, exth...), []byte("Legacy text"), []byte("BOUNDARY")}
	data := assembleTestPDB("Combo", append(records, kf8...))
	container, err := openMOBIContainer(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		t.Fatal(err)
	}
	book, err := container.decodeSections()
	if err != nil {
		t.Fatal(err)
	}
	section, err := book.renderSection("combo", "v1", 1)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(section.Section.HTML, "Second AZW3 Section") {
		t.Fatalf("wrong KF8 body: %s", section.Section.HTML)
	}
}

func TestMOBI6AndAZW3Engines(t *testing.T) {
	imgBytes := buildTestPNG(t)
	engine := NewEngine(t.TempDir(), 64*1024*1024)
	defer engine.Close()

	t.Run("MOBI6", func(t *testing.T) {
		p := buildTestMOBI6(t, imgBytes)
		f, err := os.Open(p)
		if err != nil {
			t.Fatalf("open mobi: %v", err)
		}
		defer f.Close()

		book := &models.Book{ID: "mobi-1", Format: "mobi", ContentHash: "mobihash123456"}
		m, err := engine.GetManifest(book, f)
		if err != nil {
			t.Fatalf("GetManifest: %v", err)
		}
		if m.Title != "Sample MOBI Book" || len(m.Sections) != 2 {
			t.Fatalf("unexpected MOBI6 manifest: %+v", m)
		}
		sec0, err := engine.GetSection(book, f, 0)
		if err != nil {
			t.Fatalf("GetSection(0): %v", err)
		}
		if !strings.Contains(sec0.HTML, "Hello MOBI Reader") || !strings.Contains(sec0.HTML, `/api/books/mobi-1/resources/mobi-res/0`) {
			t.Fatalf("unexpected MOBI6 sec0 HTML: %s", sec0.HTML)
		}
		sec1, err := engine.GetSection(book, f, 1)
		if err != nil {
			t.Fatalf("GetSection(1): %v", err)
		}
		if !strings.Contains(sec1.HTML, "Second MOBI Section") {
			t.Fatalf("unexpected MOBI6 sec1 HTML: %s", sec1.HTML)
		}
		res, err := engine.GetResource(book, f, "mobi-res/0")
		if err != nil || res.ContentType != "image/png" {
			t.Fatalf("GetResource mobi-res/0 failed: res=%+v err=%v", res, err)
		}
	})

	t.Run("AZW3_KF8", func(t *testing.T) {
		p := buildTestAZW3(t, imgBytes)
		f, err := os.Open(p)
		if err != nil {
			t.Fatalf("open azw3: %v", err)
		}
		defer f.Close()

		book := &models.Book{ID: "azw3-1", Format: "azw3", ContentHash: "azw3hash123456"}
		m, err := engine.GetManifest(book, f)
		if err != nil {
			t.Fatalf("GetManifest: %v", err)
		}
		if m.Title != "Sample AZW3 Book" || len(m.Sections) != 2 {
			t.Fatalf("unexpected AZW3 manifest: %+v", m)
		}
		sec0, err := engine.GetSection(book, f, 0)
		if err != nil {
			t.Fatalf("GetSection(0): %v", err)
		}
		if !strings.Contains(sec0.HTML, "Hello AZW3 Reader") || !strings.Contains(sec0.HTML, `/api/books/azw3-1/resources/mobi-res/0`) {
			t.Fatalf("unexpected AZW3 sec0 HTML: %s", sec0.HTML)
		}
		var found bool
		if err := engine.SearchContent(context.Background(), book, f, "Second AZW3", func(ev ContentSearchEvent) error {
			if ev.Type == "results" && len(ev.Items) == 1 && strings.HasPrefix(ev.Items[0].CFI, "zr:v1:sec=1&") {
				found = true
			}
			return nil
		}); err != nil {
			t.Fatalf("SearchContent AZW3: %v", err)
		}
		if !found {
			t.Fatalf("expected search hit in AZW3 section 1")
		}
	})
}

func testPalmDOCBook(t testing.TB, textSize int, records ...[]byte) *mobiBook {
	t.Helper()
	header := testMOBI6Header(len(records))
	binary.BigEndian.PutUint16(header[:2], 2)
	binary.BigEndian.PutUint32(header[4:8], uint32(textSize))
	data := assembleTestPDB("PalmDOC", append([][]byte{header}, records...))
	book, err := openMOBIContainer(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		t.Fatal(err)
	}
	return book
}

func TestDecompressPalmDOC(t *testing.T) {
	const want = "prev|abc dc d文xyxyxyxyx"
	book := testPalmDOCBook(t, len(want), []byte("prev|"),
		// The initial back-reference has no history in this record. The last
		// literal and the next record together encode 文.
		[]byte{0x80, 0x08, 'a', 'b', 'c', 0x80 | 'd', 0x80, 0x18, 1, 0xe6},
		[]byte{2, 0x96, 0x87, 'x', 'y', 0x80, 0x14}) // Overlapping copy ending mid-pattern.
	sections, err := book.decodeSections()
	if err != nil {
		t.Fatal(err)
	}
	if got := sections.mobi6SectionHTML(0); got != want {
		t.Fatalf("decoded chapter = %q, want %q", got, want)
	}
}

func TestPalmDOCRecordOutputLimit(t *testing.T) {
	const limit = mobiMaxRecordPlainBytes
	pairs := bytes.Repeat([]byte{0x80 | 'a'}, limit/2+1)
	book := testPalmDOCBook(t, limit+1, []byte("p"), pairs[:limit/2])
	sections, err := book.decodeSections()
	if err != nil {
		t.Fatal(err)
	}
	raw := sections.rawText
	if len(raw) != limit+1 || raw[0] != 'p' || string(raw[len(raw)-2:]) != " a" {
		t.Fatalf("incorrect chapter at record limit (%d bytes)", len(raw))
	}
	book = testPalmDOCBook(t, limit+2, pairs)
	_, err = book.decodeSections()
	if err == nil || !strings.Contains(err.Error(), "PalmDOC record output exceeds limit") {
		t.Fatalf("oversized PalmDOC record: got %v", err)
	}
}

func TestParseINDXClampsOversizedRecordCounts(t *testing.T) {
	// Construct minimal INDX + TAGX record claiming 0xFFFFFFFF records/CNCX.
	rec := make([]byte, 80)
	copy(rec[0:4], "INDX")
	binary.BigEndian.PutUint32(rec[4:8], 60)         // hdrLen
	binary.BigEndian.PutUint32(rec[24:28], 0xFFFFFF) // numRecords
	binary.BigEndian.PutUint32(rec[28:32], 65001)    // UTF-8
	binary.BigEndian.PutUint32(rec[52:56], 0xFFFFFF) // numCNCX
	copy(rec[60:64], "TAGX")
	binary.BigEndian.PutUint32(rec[64:68], 12) // tagxLen
	binary.BigEndian.PutUint32(rec[68:72], 1)  // numCtrlBytes

	pdbBytes := assembleTestPDB("TestINDX", [][]byte{rec})
	pdb, err := openPDB(bytes.NewReader(pdbBytes), int64(len(pdbBytes)))
	if err != nil {
		t.Fatalf("openPDB: %v", err)
	}
	book := &mobiBook{pdb: pdb}
	data, err := book.parseINDX(0)
	if err != nil {
		t.Fatalf("parseINDX should clamp out-of-range counts cleanly, got err: %v", err)
	}
	if len(data.entries) != 0 {
		t.Fatalf("expected 0 entries, got %d", len(data.entries))
	}
}

type testNCXEntry struct {
	label  string
	parent int // -1 omits the parent tag.
}

const testNCXChapter = "<mbp:pagebreak/><p>chapter</p>"

func testIndexedKindle(t testing.TB, format string, entries []testNCXEntry) *mobiBook {
	t.Helper()
	var records [][]byte
	positionTag := [4]byte{1, 1, 2, 0} // MOBI6: byte offset in text.
	if format == "azw3" {
		positionTag = [4]byte{6, 2, 2, 0} // KF8: fragment ID and offset within it.
		chapters := make([]string, len(entries))
		for i := range entries {
			chapters[i] = `<p id="a` + formatDec10(i) + `">chapter</p>`
		}
		records = testKF8Chapters(chapters, nil)
	} else {
		header := testMOBI6Header(len(entries))
		binary.BigEndian.PutUint32(header[4:8], uint32(len(entries)*len(testNCXChapter)))
		binary.BigEndian.PutUint32(header[108:112], mobiNoIndex)
		records = [][]byte{header}
		chapter := []byte(testNCXChapter)
		for range entries {
			records = append(records, chapter)
		}
	}

	rows := make([]testINDXRow, len(entries))
	labels := make([]string, len(entries))
	labelOffset := 0
	for i, entry := range entries {
		control := byte(3)
		values := []int{labelOffset, i * len(testNCXChapter)}
		if format == "azw3" {
			values = []int{labelOffset, i, 0}
		}
		if entry.parent >= 0 {
			control |= 4
			values = append(values, entry.parent)
		}
		rows[i] = testINDXRow{formatDec10(i), []byte{control}, values}
		labels[i] = entry.label
		labelOffset += len(encodeTestVarLen(len(entry.label))) + len(entry.label)
	}
	binary.BigEndian.PutUint32(records[0][244:248], uint32(len(records)))
	ncx := buildTestINDX([][4]byte{{3, 1, 1, 0}, positionTag, {21, 1, 4, 0}, {0, 0, 0, 1}}, 1, rows, labels)
	data := assembleTestPDB("Contents", append(records, ncx...))
	book, err := openMOBIContainer(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := book.decodeSections(); err != nil {
		t.Fatal(err)
	}
	return book
}

func testKF8FragmentBook(t *testing.T, ids [4]int) *mobiBook {
	t.Helper()
	const shell = "<html><body></body></html>"
	const first = `<p id="first">First</p>`
	const prefix = `<p id="before">Before</p>`
	const second = prefix + `<p id="target">Target</p>`
	const third = `<p name="third">Third text</p>`
	const last = `<p aid="last">Last text</p>`
	link := "kindle:pos:fid:" + strconv.FormatInt(int64(ids[1]), 32) + ":off:" +
		strconv.FormatInt(int64(len(prefix)), 32)
	intro := `<html><body><a href="` + link + `">Jump</a></body></html>`
	start1 := len(intro)
	start2 := start1 + len(shell) + len(first) + len(second)
	skel := func(count, start, length int) testINDXRow {
		return testINDXRow{formatDec10(start), []byte{3}, []int{count, start, length}}
	}
	frag := func(id, start, offset, length int) testINDXRow {
		return testINDXRow{formatDec10(start + len("<html><body>")), []byte{7}, []int{0, id, offset, length}}
	}
	// Section 0 has no fragments. An empty SKEL between sections 1 and 2 is skipped.
	skels := []testINDXRow{
		skel(0, 0, len(intro)), skel(2, start1, len(shell)), skel(0, start2, 0), skel(2, start2, len(shell)),
	}
	frags := []testINDXRow{
		frag(ids[0], start1, 0, len(first)), frag(ids[1], start1, len(first), len(second)),
		frag(ids[2], start2, 0, len(third)), frag(ids[3], start2, len(third), len(last)),
		frag(4, start2, 0, len(third)), // not claimed by any SKEL
	}
	records := testKF8Tables([]byte(intro+shell+first+second+shell+third+last), skels, frags, nil)
	binary.BigEndian.PutUint32(records[0][244:248], uint32(len(records)))
	ncx := buildTestINDX([][4]byte{{3, 1, 1, 0}, {6, 2, 2, 0}, {0, 0, 0, 1}}, 1,
		[]testINDXRow{{"jump", []byte{3}, []int{0, ids[1], len(prefix)}}}, []string{"Jump"})
	data := assembleTestPDB("Fragment navigation", append(records, ncx...))
	book, err := openMOBIContainer(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := book.decodeSections(); err != nil {
		t.Fatal(err)
	}
	return book
}

func TestKF8RejectsOversizedLinkIndexes(t *testing.T) {
	const css = `p { text-indent: 7em; }`
	const target = `<p id="target">Destination</p>`
	for _, n := range []uint64{1 << 28, 1 << 32, 1 << 63} {
		large := strconv.FormatUint(n, 32)
		largeID := strconv.FormatUint(n+1, 32)
		chapter := `<link rel="stylesheet" href="kindle:flow:` + largeID + `?mime=text/css"/>` +
			`<p><img src="kindle:embed:` + largeID + `"/>` +
			`<a href="kindle:pos:fid:` + large + `:off:0">Invalid fragment</a>` +
			`<a href="kindle:pos:fid:0:off:` + large + `">Invalid offset</a>` +
			`<a href="kindle:pos:fid:0:off:0">Valid link</a></p>`
		book := mobiSections{
			isKF8: true, encoding: 65001, rawText: []byte(chapter + target + css),
			kf8Secs:  []kf8Section{{length: len(chapter)}},
			kf8Frags: []kf8FragEntry{{length: len(target)}},
			kf8FDST:  [][2]int{{0, len(chapter)}, {len(chapter + target), len(chapter + target + css)}},
		}
		payload, err := book.renderSection("limits", "v1", 0)
		if err != nil {
			t.Fatal(err)
		}
		section := payload.Section
		if strings.Contains(section.CSS, "7em") || strings.Contains(section.HTML, "mobi-res/") ||
			strings.Count(section.HTML, "data-zr-href=") != 1 ||
			!strings.Contains(section.HTML, `data-zr-href="zr:v1:sec=0#target"`) {
			t.Errorf("index %d: unexpected links or stylesheet: %s %s", n, section.HTML, section.CSS)
		}
	}
}

func TestKF8CSSFlowWithoutEmbeddedImages(t *testing.T) {
	const chapter = `<link rel="stylesheet" href="kindle:flow:1?mime=text/CSS"/><p>正文😀</p>`
	const css = `p { text-indent: 2em; }`
	book := mobiSections{
		isKF8: true, encoding: 65001, rawText: []byte(chapter + css),
		kf8Secs: []kf8Section{{length: len(chapter)}},
		kf8FDST: [][2]int{{0, len(chapter)}, {len(chapter), len(chapter) + len(css)}},
	}
	rendered, err := book.renderSection("flow", "v1", 0)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(rendered.Section.CSS, "text-indent: 2em") {
		t.Fatalf("missing flow stylesheet: %q", rendered.Section.CSS)
	}
	if len(rendered.Blocks) != 1 || rendered.Blocks[0].Text != "正文😀" || rendered.Section.CharCount != 4 {
		t.Fatalf("wrong chapter text or UTF-16 length: %+v", rendered)
	}
}

func TestKF8ChapterAssembly(t *testing.T) {
	type piece struct{ at, offset, length int }
	for _, tc := range []struct {
		name, shell, payload string
		pieces               []piece
		encoding             uint32
		want                 string
	}{
		{"bare skeleton", "abc", "", nil, 65001, "abc"},
		{"equal insert positions", "abc", "WXYZ", []piece{{1, 0, 2}, {1, 2, 2}}, 65001, "aWXYZbc"},
		{"backwards into earlier text", "abcde", "WXYZ!", []piece{{3, 0, 4}, {1, 4, 1}}, 65001, "abcWX!YZde"},
		{"clamp insert positions", "abc", "XYZ", []piece{{9, 1, 1}, {-9, 2, 1}, {3, 0, 1}}, 65001, "ZabcYX"},
		{"missing, empty and clipped spans", "abc", "XYZ", []piece{{1, 9, 1}, {0, 0, 0}, {2, 1, 99}}, 65001, "abYZc"},
		{"split UTF-8 rune", "<p>\xe4\x96</p>", "\xb8", []piece{{4, 0, 1}}, 65001, "<p>世</p>"},
		{"Windows-1252", "\x80!", "\xe9", []piece{{1, 0, 1}}, 1252, "€é!"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			const previous = "previous chapter"
			raw := previous + tc.shell + tc.payload
			book := mobiSections{
				rawText: []byte(raw), encoding: tc.encoding,
				kf8Secs: []kf8Section{{offset: len(previous), length: len(tc.shell), endFrag: len(tc.pieces)}},
			}
			for _, p := range tc.pieces {
				book.kf8Frags = append(book.kf8Frags, kf8FragEntry{
					insertOffset: len(previous) + p.at, offset: p.offset, length: p.length,
				})
			}
			if got := book.kf8SectionHTML(0); got != tc.want {
				t.Errorf("chapter HTML = %q, want %q", got, tc.want)
			}
			if string(book.rawText) != raw {
				t.Error("rendering changed the shared edition")
			}
		})
	}
}

func TestKF8ChapterAssemblyLimit(t *testing.T) {
	const shellSize = int(maxEPUBTextEntryBytes) - 3
	raw := make([]byte, shellSize+4)
	copy(raw[shellSize:], "WXYZ")
	for _, tc := range []struct {
		name    string
		lengths []int
		tail    string
	}{
		{"exact fit", []int{3, 1}, "WXY"},
		{"stop before overflow even if a later fragment fits", []int{1, 3, 1}, "W"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			book := mobiSections{
				rawText: raw, encoding: 65001,
				kf8Secs: []kf8Section{{length: shellSize, endFrag: len(tc.lengths)}},
			}
			for _, n := range tc.lengths {
				book.kf8Frags = append(book.kf8Frags, kf8FragEntry{insertOffset: shellSize, length: n})
			}
			got := book.kf8SectionHTML(0)
			if len(got) != shellSize+len(tc.tail) || got[shellSize:] != tc.tail {
				t.Fatalf("expected skeleton plus %q, got %d bytes", tc.tail, len(got))
			}
		})
	}
}

func TestKF8FragmentNavigation(t *testing.T) {
	for _, tc := range []struct {
		name        string
		ids         [4]int
		thirdTarget int
		thirdAnchor string
		missing     int
	}{
		{"sequential", [4]int{0, 1, 2, 3}, 2, "third", 9},
		{"sparse out of order with duplicate", [4]int{65539, 2, 65539, 0}, 1, "first", 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			book := testKF8FragmentBook(t, tc.ids)
			for _, target := range []struct {
				fid, off, section int
				anchor            string
			}{
				{tc.ids[0], 0, 1, "first"}, {tc.ids[1], 0, 1, "before"},
				{tc.ids[2], 0, tc.thirdTarget, tc.thirdAnchor}, {tc.ids[3], 0, 2, "last"},
				{tc.ids[0], 1024, 1, ""}, {4, 0, -1, ""}, {tc.missing, 0, -1, ""},
			} {
				section, anchor := book.resolveKF8Pos(target.fid, target.off)
				if section != target.section || anchor != target.anchor {
					t.Errorf("fid %d off %d: got %d#%s, want %d#%s",
						target.fid, target.off, section, anchor, target.section, target.anchor)
				}
			}
			manifest := book.buildManifest("notes", "", "azw3", "", "")
			if len(manifest.Sections) != 3 || len(manifest.TOC) != 1 || manifest.TOC[0].Href != "zr:v1:sec=1#target" {
				t.Fatalf("wrong directory target: %+v", manifest.TOC)
			}
			intro, err := book.renderSection("notes", "v1", 0)
			if err != nil {
				t.Fatal(err)
			}
			if !strings.Contains(intro.Section.HTML, `data-zr-href="zr:v1:sec=1#target"`) {
				t.Fatalf("wrong in-chapter link: %s", intro.Section.HTML)
			}
			tail, err := book.renderSection("notes", "v1", 2)
			if err != nil {
				t.Fatal(err)
			}
			a, z := strings.Index(tail.Section.HTML, "Third text"), strings.Index(tail.Section.HTML, "Last text")
			if a < 0 || z <= a {
				t.Fatalf("fragments missing or reordered: %s", tail.Section.HTML)
			}
		})
	}
}

func TestKindleIndexedManifestNavigation(t *testing.T) {
	entries := []testNCXEntry{
		{"Before", 3}, {" ", 3}, {"A &amp; B", 1}, {" Root ", 3}, {"Other", -1},
		{"Orphan", 99}, {"Cycle A", 7}, {"Cycle B", 6}, {"After", 3},
	}
	for _, format := range []string{"mobi", "azw3"} {
		t.Run(format, func(t *testing.T) {
			book := testIndexedKindle(t, format, entries)
			manifest := book.buildManifest("nav", "", format, "", "")
			node := func(label string, section int, children ...ManifestTOCItem) ManifestTOCItem {
				anchor := ""
				href := "zr:v1:sec=" + strconv.Itoa(section)
				if format == "azw3" {
					anchor = "a" + formatDec10(section)
					href += "#" + anchor
				}
				return ManifestTOCItem{
					Label: label, Section: section, Anchor: anchor, Subitems: children,
					Href: href,
				}
			}
			want := []ManifestTOCItem{
				node("Root", 3, node("Before", 0), node("A & B", 2), node("After", 8)),
				node("Other", 4),
			}
			if !reflect.DeepEqual(manifest.TOC, want) {
				t.Fatalf("TOC: got %+v, want %+v", manifest.TOC, want)
			}
			if got := manifest.Sections[2].Label; got != "A & B" {
				t.Fatalf("promoted chapter label = %q", got)
			}
		})
	}
}

func TestMOBIExtractTOCHandlesCyclicParentReferences(t *testing.T) {
	entries := []testNCXEntry{{"First", 1}, {"Second", 0}, {"Orphan", 20}}
	toc := testIndexedKindle(t, "mobi", entries).extractTOC()
	if len(toc) != len(entries) {
		t.Fatalf("flat fallback lost entries: %+v", toc)
	}
	for i, entry := range entries {
		if toc[i].Label != entry.label || toc[i].Section != i || len(toc[i].Subitems) != 0 {
			t.Fatalf("unexpected fallback entry %d: %+v", i, toc[i])
		}
	}
}

func TestMOBIIndexedTOCDepthLimit(t *testing.T) {
	entries := make([]testNCXEntry, mobiMaxTOCDepth+3)
	for i := range entries {
		entries[i] = testNCXEntry{"Level", i - 1}
	}
	nodes := testIndexedKindle(t, "mobi", entries).extractTOC()
	for depth := 0; depth <= mobiMaxTOCDepth; depth++ {
		if len(nodes) != 1 || nodes[0].Section != depth {
			t.Fatalf("depth %d: %+v", depth, nodes)
		}
		nodes = nodes[0].Subitems
	}
	if len(nodes) != 0 {
		t.Fatalf("depth limit exceeded: %+v", nodes)
	}
}

func TestMOBIPaddedFileposLinksReachRenderedAnchors(t *testing.T) {
	const toc = `<guide><reference type="toc" filepos="0"></reference></guide>` +
		`<p><a filepos="1111111111">章首</a><a filepos="2222222222">脚注</a></p>`
	const prefix = `<mbp:pagebreak/><p>第一段</p><p>`
	start, note := len(toc), len(toc)+len(prefix)
	raw := strings.NewReplacer("1111111111", formatDec10(start), "2222222222", formatDec10(note)).
		Replace(toc) + prefix + "脚注正文</p>"
	book := &mobiBook{
		headers:      &mobiHeaders{indx: mobiNoIndex},
		mobiSections: &mobiSections{rawText: []byte(raw), encoding: 65001},
	}
	book.initMOBI6()
	items := book.extractTOC()
	if len(items) != 2 {
		t.Fatalf("unexpected guide TOC: %+v", items)
	}
	source, err := book.renderSection("notes", "v1", 0)
	if err != nil {
		t.Fatal(err)
	}
	dest, err := book.renderSection("notes", "v1", 1)
	if err != nil {
		t.Fatal(err)
	}
	for i, fp := range []int{start, note} {
		id := "filepos" + strconv.Itoa(fp)
		href := "zr:v1:sec=1#" + id
		if items[i].Section != 1 || items[i].Anchor != id || items[i].Href != href {
			t.Errorf("TOC entry %d = %+v, want %s", i, items[i], href)
		}
		if !strings.Contains(source.Section.HTML, `data-zr-href="`+href+`"`) {
			t.Errorf("missing inline link %s: %s", href, source.Section.HTML)
		}
		if _, ok := source.Section.Anchors[id]; ok {
			t.Errorf("anchor %s appeared before its section", id)
		}
		block, ok := dest.Section.Anchors[id]
		if !ok || (fp == note && dest.Blocks[block].Text != "脚注正文") {
			t.Errorf("wrong destination for %s: %+v", id, dest)
		}
	}
}

func TestMOBISectionForFileposBoundaries(t *testing.T) {
	b := &mobiSections{mobi6Sections: []mobi6Section{{0, 3}, {3, 5}, {5, 9}}}
	cases := []struct{ pos, section int }{{-1, 0}, {2, 0}, {3, 1}, {4, 1}, {5, 2}, {9, 2}, {50, 2}}
	for _, tc := range cases {
		if got := b.sectionForFilepos(tc.pos); got != tc.section {
			t.Errorf("filepos %d: got section %d, want %d", tc.pos, got, tc.section)
		}
	}
	if got := (&mobiSections{}).sectionForFilepos(0); got != 0 {
		t.Errorf("empty sections: got %d, want 0", got)
	}
}

func TestMOBIResourcePassThroughAndAnchorUnescape(t *testing.T) {
	// Ensure crafted pre-rewritten traversal URLs or mismatched version tags are stripped,
	// valid mobi-res URLs work, and escaped #anchors are not double-encoded.
	secHTML := `<p><img src="/api/books/b1/resources/../../other/cover"/><img src="kindle:embed:0001"/><a href="#sec%201">jump</a></p>`
	b := &mobiSections{
		isKF8:   true,
		kf8Secs: []kf8Section{{}},
		rawText: []byte(secHTML),
	}
	b.kf8Frags = nil
	// Set skeleton to cover full rawText directly.
	b.kf8Secs[0] = kf8Section{offset: 0, length: len(secHTML)}
	sec, err := b.renderSection("b1", "v1", 0)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(sec.Section.HTML, "../other/cover") {
		t.Fatalf("traversal resource URL survived sanitization: %s", sec.Section.HTML)
	}
	if !strings.Contains(sec.Section.HTML, `/api/books/b1/resources/mobi-res/0?v=v1`) {
		t.Fatalf("valid kindle:embed resource URL missing: %s", sec.Section.HTML)
	}
	if !strings.Contains(sec.Section.HTML, `data-zr-href="zr:v1:sec=0#sec+1"`) || strings.Contains(sec.Section.HTML, "%2520") {
		t.Fatalf("anchor double-escaped or missing: %s", sec.Section.HTML)
	}
}

func TestHUFFCDICDecodeAndSizeCap(t *testing.T) {
	// Build a minimal valid HUFF + CDIC pair where 8-bit code 0 expands to "hi".
	huff := make([]byte, 16+256*4+32*8)
	copy(huff[0:4], "HUFF")
	binary.BigEndian.PutUint32(huff[8:12], 16)
	binary.BigEndian.PutUint32(huff[12:16], 16+256*4)
	// table1[0]: found=1 (0x80), codeLen=8, value=0 -> ((0)<<8)|0x88
	binary.BigEndian.PutUint32(huff[16:20], 0x88)

	cdic := make([]byte, 16+2+4)
	copy(cdic[0:4], "CDIC")
	binary.BigEndian.PutUint32(cdic[4:8], 16)
	binary.BigEndian.PutUint32(cdic[8:12], 1)
	binary.BigEndian.PutUint32(cdic[12:16], 8)
	binary.BigEndian.PutUint16(cdic[16:18], 2) // offset relative to buf (cdic[16:])
	binary.BigEndian.PutUint16(cdic[18:20], 0x8000|2)
	copy(cdic[20:22], "hi")

	pdb := assembleTestPDB("HuffBook", [][]byte{make([]byte, 32), huff, cdic})
	reader, err := openPDB(bytes.NewReader(pdb), int64(len(pdb)))
	if err != nil {
		t.Fatal(err)
	}
	book := &mobiBook{
		pdb: reader,
		headers: &mobiHeaders{
			huffcdic:    1,
			numHuffcdic: 2,
		},
	}
	decode, err := buildHuffCDICDecompressor(book)
	if err != nil {
		t.Fatalf("buildHuffCDICDecompressor valid failed: %v", err)
	}
	out, err := decode(nil, []byte{0x00, 0x00})
	if err != nil || string(out) != "hihi" {
		t.Fatalf("HUFF/CDIC decode = %q, %v; want %q", out, err, "hihi")
	}

	// Craft a CDIC amplification bomb: 2048 pointers all pointing to a 16 KiB decompressed slice (> 16 MiB).
	const payloadLen = 16384
	const numPtrs = 2048
	bombCDIC := make([]byte, 16+numPtrs*2+2+payloadLen)
	copy(bombCDIC[0:4], "CDIC")
	binary.BigEndian.PutUint32(bombCDIC[4:8], 16)
	binary.BigEndian.PutUint32(bombCDIC[8:12], numPtrs)
	binary.BigEndian.PutUint32(bombCDIC[12:16], 11)
	entryOff := uint16(numPtrs * 2)
	for i := range numPtrs {
		binary.BigEndian.PutUint16(bombCDIC[16+i*2:16+i*2+2], entryOff)
	}
	binary.BigEndian.PutUint16(bombCDIC[16+int(entryOff):16+int(entryOff)+2], 0x8000|payloadLen)

	bombPDB := assembleTestPDB("BombBook", [][]byte{make([]byte, 32), huff, bombCDIC})
	bombReader, err := openPDB(bytes.NewReader(bombPDB), int64(len(bombPDB)))
	if err != nil {
		t.Fatal(err)
	}
	bombBook := &mobiBook{
		pdb: bombReader,
		headers: &mobiHeaders{
			huffcdic:    1,
			numHuffcdic: 2,
		},
	}
	if _, err := buildHuffCDICDecompressor(bombBook); err == nil {
		t.Fatal("expected CDIC amplification bomb to fail")
	}
}

func TestParseINDXDeduplicatesIDXTAndCapsTagValues(t *testing.T) {
	// Duplicate IDXT offsets pointing to one valid entry should produce 1 entry instead of amplifying.
	hdr := make([]byte, 192)
	copy(hdr[0:4], "INDX")
	binary.BigEndian.PutUint32(hdr[4:8], 192)
	binary.BigEndian.PutUint32(hdr[24:28], 1)
	binary.BigEndian.PutUint32(hdr[28:32], 65001)
	tagx := []byte{
		'T', 'A', 'G', 'X',
		0, 0, 0, 20, // tagxLen
		0, 0, 0, 1, // numCtrlBytes
		1, 1, 0x01, 0, // tag 1, 1 value, mask 0x01
		0, 0, 0, 1, // end
	}
	hdr = append(hdr, tagx...)

	dataRec := make([]byte, 192)
	copy(dataRec[0:4], "INDX")
	binary.BigEndian.PutUint32(dataRec[4:8], 192)
	binary.BigEndian.PutUint32(dataRec[24:28], 100)
	entryOff := uint16(len(dataRec))
	dataRec = append(dataRec, 1, 'a', 0x01)
	dataRec = append(dataRec, encodeTestVarLen(42)...)
	idxtOff := len(dataRec)
	binary.BigEndian.PutUint32(dataRec[20:24], uint32(idxtOff))
	dataRec = append(dataRec, []byte("IDXT")...)
	for range 100 {
		var b [2]byte
		binary.BigEndian.PutUint16(b[:], entryOff)
		dataRec = append(dataRec, b[:]...)
	}

	pdb := assembleTestPDB("INDXDup", [][]byte{make([]byte, 32), hdr, dataRec})
	reader, err := openPDB(bytes.NewReader(pdb), int64(len(pdb)))
	if err != nil {
		t.Fatal(err)
	}
	book := &mobiBook{pdb: reader, headers: &mobiHeaders{}}
	parsed, err := book.parseINDX(1)
	if err != nil {
		t.Fatalf("parseINDX failed: %v", err)
	}
	if len(parsed.entries) != 1 {
		t.Fatalf("expected duplicate IDXT offsets to yield 1 entry, got %d", len(parsed.entries))
	}
}

func TestRewriteKF8ResourcesFlowWithoutMimeNoPanic(t *testing.T) {
	secs := &mobiSections{encoding: 65001}
	got, extraCSS := secs.rewriteKF8Resources(`<p>kindle:flow:0001</p>`, "book-1", "v1")
	if len(extraCSS) != 0 || got != `<p></p>` {
		t.Fatalf("rewriteKF8Resources() = (%q, %v), want (<p></p>, nil)", got, extraCSS)
	}
}
