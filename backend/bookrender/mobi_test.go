package bookrender

import (
	"bytes"
	"context"
	"encoding/binary"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"z-reader/backend/models"
)

func buildTestMOBI6(t *testing.T, imgBytes []byte) string {
	t.Helper()
	htmlBody := `<html><body><h1>MOBI Chapter 1</h1><p>Hello MOBI Reader</p><p><img recindex="1"/></p><mbp:pagebreak/><h2>MOBI Chapter 2</h2><p>Second MOBI Section</p></body></html>`

	const mobiHeaderLen = 232
	rec0 := make([]byte, 16+mobiHeaderLen)
	binary.BigEndian.PutUint16(rec0[0:2], 1) // uncompressed
	binary.BigEndian.PutUint16(rec0[8:10], 1)
	binary.BigEndian.PutUint16(rec0[10:12], 4096)
	copy(rec0[16:20], "MOBI")
	binary.BigEndian.PutUint32(rec0[20:24], mobiHeaderLen)
	binary.BigEndian.PutUint32(rec0[24:28], 2)
	binary.BigEndian.PutUint32(rec0[28:32], 65001) // UTF-8
	binary.BigEndian.PutUint32(rec0[36:40], 6)     // MOBI 6
	binary.BigEndian.PutUint32(rec0[108:112], 2)   // firstImageIndex = record 2
	binary.BigEndian.PutUint32(rec0[244:248], mobiNoIndex)

	titleBytes := []byte("Sample MOBI Book")
	fullNameOff := len(rec0)
	binary.BigEndian.PutUint32(rec0[84:88], uint32(fullNameOff))
	binary.BigEndian.PutUint32(rec0[88:92], uint32(len(titleBytes)))
	rec0 = append(rec0, titleBytes...)

	records := [][]byte{rec0, []byte(htmlBody), imgBytes}
	pdb := assembleTestPDB("SampleMOBI", records)
	p := filepath.Join(t.TempDir(), "sample.mobi")
	if err := os.WriteFile(p, pdb, 0600); err != nil {
		t.Fatalf("write mobi: %v", err)
	}
	return p
}

func buildTestKF8INDX(tagDefs [][4]byte, numCtrl int, entries []struct {
	name      string
	ctrlBytes []byte
	varlens   []int
}, cncxStrings []string) [][]byte {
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
	skel0 := `<html><body></body></html>`
	frag0 := `<h1 aid="ch1">AZW3 Chapter 1</h1><p>Hello AZW3 Reader</p><img src="kindle:embed:0001"/>`
	skel1 := `<html><body></body></html>`
	frag1 := `<h2 aid="ch2">AZW3 Chapter 2</h2><p>Second AZW3 Section</p>`

	// rawText layout: skel0 + frag0 + skel1 + frag1
	skel0Off := 0
	skel1Off := len(skel0) + len(frag0)
	rawText := []byte(skel0 + frag0 + skel1 + frag1)

	// SKEL INDX: tag 1 (numFrag, 1 value, mask 0x01), tag 6 (offset+len, 2 values, mask 0x02)
	skelRecs := buildTestKF8INDX(
		[][4]byte{{1, 1, 0x01, 0}, {6, 2, 0x02, 0}, {0, 0, 0, 1}},
		1,
		[]struct {
			name      string
			ctrlBytes []byte
			varlens   []int
		}{
			{name: "SKEL000000", ctrlBytes: []byte{0x03}, varlens: []int{1, skel0Off, len(skel0)}},
			{name: "SKEL000001", ctrlBytes: []byte{0x03}, varlens: []int{1, skel1Off, len(skel1)}},
		},
		nil,
	)

	// FRAG INDX: tag 2 (cncx selector, mask 0x01), tag 4 (index/fid, mask 0x02), tag 6 (offset+len, 2 values, mask 0x04)
	fragRecs := buildTestKF8INDX(
		[][4]byte{{2, 1, 0x01, 0}, {4, 1, 0x02, 0}, {6, 2, 0x04, 0}, {0, 0, 0, 1}},
		1,
		[]struct {
			name      string
			ctrlBytes []byte
			varlens   []int
		}{
			// insertOffset inside skel0 right before </body> -> len("<html><body>") = 12
			{name: "0000000012", ctrlBytes: []byte{0x07}, varlens: []int{0, 0, 0, len(frag0)}},
			// insertOffset inside skel1 right before </body> -> skel1Off + 12
			{name: formatDec10(skel1Off + 12), ctrlBytes: []byte{0x07}, varlens: []int{0, 1, 0, len(frag1)}},
		},
		[]string{""},
	)

	// Record layout:
	// 0: rec0 (KF8 header)
	// 1: rawText
	// 2..3: skelRecs (2 records)
	// 4..6: fragRecs (3 records)
	// 7: imgBytes (resourceStart = 7)
	skelIdx := uint32(2)
	fragIdx := uint32(2 + len(skelRecs))
	resStart := uint32(2 + len(skelRecs) + len(fragRecs))

	const mobiHeaderLen = 248
	rec0 := make([]byte, 16+mobiHeaderLen)
	binary.BigEndian.PutUint16(rec0[0:2], 1)
	binary.BigEndian.PutUint16(rec0[8:10], 1)
	binary.BigEndian.PutUint16(rec0[10:12], 4096)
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

	records := [][]byte{rec0, rawText}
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
	book, err := openMOBIBook(bytes.NewReader(data), int64(len(data)))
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

func TestDecompressPalmDOC(t *testing.T) {
	// 'a', 'b', 'c', space+'d' (0x80|'d'), copy len 3 dist 3 (0x80|(3<<3)|0 -> 0x8018)
	input := []byte{'a', 'b', 'c', 0x80 | 'd', 0x80, 0x18}
	got, err := decompressPalmDOC(input)
	if err != nil {
		t.Fatalf("decompressPalmDOC: %v", err)
	}
	want := "abc d c "
	// distance 3 from "abc d" (len 5) starts at index 2 ('c'), copies 3 bytes: "c d"
	want = "abc dc d"
	if string(got) != want {
		t.Fatalf("decompressPalmDOC = %q, want %q", string(got), want)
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

func TestMOBIExtractTOCHandlesCyclicParentReferences(t *testing.T) {
	// Build a minimal INDX NCX with two rows referencing each other (0 -> 1 -> 0).
	tagx := make([]byte, 12+4*4)
	copy(tagx[0:4], "TAGX")
	binary.BigEndian.PutUint32(tagx[4:8], uint32(len(tagx)))
	binary.BigEndian.PutUint32(tagx[8:12], 1)
	// Tag 1 (offset), tag 3 (label cncx), tag 4 (headingLevel), tag 21 (parent)
	tagx[12], tagx[13], tagx[14], tagx[15] = 1, 1, 0x01, 0
	tagx[16], tagx[17], tagx[18], tagx[19] = 3, 1, 0x02, 0
	tagx[20], tagx[21], tagx[22], tagx[23] = 4, 1, 0x04, 0
	tagx[24], tagx[25], tagx[26], tagx[27] = 21, 1, 0x08, 0

	headerRec := make([]byte, 64+len(tagx))
	copy(headerRec[0:4], "INDX")
	binary.BigEndian.PutUint32(headerRec[4:8], 64)
	binary.BigEndian.PutUint32(headerRec[24:28], 1) // 1 index record
	binary.BigEndian.PutUint32(headerRec[28:32], 65001)
	binary.BigEndian.PutUint32(headerRec[52:56], 1) // 1 CNCX record
	copy(headerRec[64:], tagx)

	var entryBuf bytes.Buffer
	writeRow := func(name string, offset, labelIdx, level, parent int) int {
		pos := entryBuf.Len()
		entryBuf.WriteByte(byte(len(name)))
		entryBuf.WriteString(name)
		entryBuf.WriteByte(0x0F) // all 4 tags present
		for _, v := range []int{offset, labelIdx, level, parent} {
			entryBuf.WriteByte(byte(v) | 0x80)
		}
		return pos
	}
	baseOff := 32
	e0 := baseOff + writeRow("n0", 0, 0, 0, 1)
	e1 := baseOff + writeRow("n1", 10, 0, 0, 0)

	idxtOff := baseOff + entryBuf.Len()
	irec := make([]byte, idxtOff+4+4)
	copy(irec[0:4], "INDX")
	binary.BigEndian.PutUint32(irec[20:24], uint32(idxtOff))
	binary.BigEndian.PutUint32(irec[24:28], 2)
	copy(irec[baseOff:], entryBuf.Bytes())
	copy(irec[idxtOff:idxtOff+4], "IDXT")
	binary.BigEndian.PutUint16(irec[idxtOff+4:idxtOff+6], uint16(e0))
	binary.BigEndian.PutUint16(irec[idxtOff+6:idxtOff+8], uint16(e1))

	cncx := append([]byte{byte(len("Loop") | 0x80)}, []byte("Loop")...)
	pdbBytes := assembleTestPDB("CycleNCX", [][]byte{headerRec, irec, cncx})
	pdb, err := openPDB(bytes.NewReader(pdbBytes), int64(len(pdbBytes)))
	if err != nil {
		t.Fatalf("openPDB: %v", err)
	}
	book := &mobiBook{
		pdb:           pdb,
		headers:       &mobiHeaders{indx: 0, guide: mobiNoIndex},
		mobi6Sections: []mobi6Section{{start: 0, end: 100}},
	}
	// Must terminate without stack overflow!
	toc := book.extractTOC()
	if len(toc) == 0 {
		t.Fatalf("expected non-empty fallback or acyclic TOC, got empty")
	}
}
