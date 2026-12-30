package bookrender

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"z-reader/backend/models"
)

func TestMOBISectionMemoInvalidation(t *testing.T) {
	engine := NewEngine("", 0) // Exercise the decoded edition, not the on-disk HTML.
	defer engine.Close()
	book := &models.Book{ID: "edition", Format: "mobi", ContentHash: "0123456789abcdef-first"}
	path := filepath.Join(t.TempDir(), "edition.mobi")
	mtime := time.Unix(1_700_000_000, 0)
	write := func(name, text string) {
		t.Helper()
		data := assembleTestPDB("Edition", [][]byte{testMOBI6Header(1), []byte("<p>" + text + "</p>")})
		if err := os.WriteFile(name, data, 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(name, mtime, mtime); err != nil {
			t.Fatal(err)
		}
	}
	check := func(want string) {
		t.Helper()
		file, err := os.Open(path)
		if err != nil {
			t.Fatal(err)
		}
		defer file.Close()
		section, err := engine.GetSection(book, file, 0)
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(section.HTML, want) {
			t.Fatalf("want %q in current edition, got %q", want, section.HTML)
		}
	}

	write(path, "first")
	check("first")
	write(path+".new", "other") // New inode; same ID, hash, path, size and mtime.
	if err := os.Rename(path+".new", path); err != nil {
		t.Fatal(err)
	}
	check("other")
	mtime = mtime.Add(time.Second)
	write(path, "third") // Same inode; mtime changed.
	check("third")
	write(path, "fresh")
	book.ContentHash = "0123456789abcdef-next" // Same disk-cache hash prefix.
	check("fresh")
	write(path, "final") // No stat or hash change; reparse explicitly purges the book.
	if err := engine.PurgeBook(book.ID); err != nil {
		t.Fatal(err)
	}
	check("final")
}

func TestMOBISectionMemoConcurrentChapters(t *testing.T) {
	engine := NewEngine("", 0)
	t.Cleanup(func() { engine.Close() })
	path := buildTestAZW3(t, nil)
	book := &models.Book{ID: "shared", Format: "azw3"}
	for index, want := range []string{"Hello AZW3 Reader", "Second AZW3 Section"} {
		t.Run(want, func(t *testing.T) {
			t.Parallel()
			file, err := os.Open(path)
			if err != nil {
				t.Fatal(err)
			}
			defer file.Close()
			section, err := engine.GetSection(book, file, index)
			if err != nil {
				t.Fatal(err)
			}
			if !strings.Contains(section.HTML, want) {
				t.Fatalf("chapter %d: want %q, got %q", index, want, section.HTML)
			}
		})
	}
}

func TestMOBISectionMemoDoesNotRetainDetachedDecodes(t *testing.T) {
	file, err := os.Open(buildTestMOBI6(t, nil))
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		t.Fatal(err)
	}
	book := &models.Book{ID: "sample", Format: "mobi"}
	for _, reason := range []string{
		"purge during decode", "backing arrays exceed budget", "sparse KF8 index exceeds budget",
		"nested MOBI directory exceeds budget",
	} {
		t.Run(reason, func(t *testing.T) {
			var memo mobiSectionMemo
			_, err := memo.load(book, info, func() (*mobiSections, error) {
				stale := &mobiSections{mobi6Sections: []mobi6Section{{}}}
				switch reason {
				case "purge during decode":
					memo.purge(book.ID) // Between cache miss and publication.
				case "sparse KF8 index exceeds budget":
					stale = testKF8FragmentBook(t, [4]int{100, 2, 100, 0}).mobiSections
					// All decoded arrays except the sparse FID index fit exactly.
					other := mobiSliceBytes(stale.kf8Secs) + mobiSliceBytes(stale.kf8Frags)
					raw := make([]byte, len(stale.rawText), maxMemoizedMOBIBytes-int(other))
					copy(raw, stale.rawText)
					stale.rawText = raw
				case "nested MOBI directory exceeds budget":
					stale.mobi6TOC = []ManifestTOCItem{{Subitems: []ManifestTOCItem{
						{Label: strings.Repeat("x", maxMemoizedMOBIBytes)},
					}}}
				default:
					// Text length fits, but its backing array plus the index does not.
					stale.rawText = make([]byte, maxMemoizedMOBIBytes/2+1, maxMemoizedMOBIBytes)
				}
				return stale, nil
			})
			if err != nil {
				t.Fatal(err)
			}
			data, err := memo.read(book, file, info)
			if err != nil {
				t.Fatal(err)
			}
			section, err := data.renderSection(book.ID, "v1", 0)
			if err != nil {
				t.Fatal(err)
			}
			if got := section.Section.HTML; !strings.Contains(got, "Hello MOBI Reader") {
				t.Fatalf("reopened stale edition: %q", got)
			}
		})
	}
}

// encodeTestPalmDOC compresses arbitrary bytes into valid PalmDOC format so >16 MiB
// test fixtures stay small on disk while exercising real PalmDOC decompression.
func encodeTestPalmDOC(plain []byte) []byte {
	out := make([]byte, 0, len(plain)/2+16)
	for i := 0; i < len(plain); {
		matchedLen := 0
		matchedDist := 0
		for _, dist := range [...]int{16, 32, 64, 128, 256} {
			if dist > i {
				break
			}
			maxLen := min(10, len(plain)-i)
			l := 0
			for l < maxLen && plain[i-dist+l] == plain[i+l] {
				l++
			}
			if l >= 3 && l > matchedLen {
				matchedLen = l
				matchedDist = dist
				if l == 10 {
					break
				}
			}
		}
		if matchedLen >= 3 {
			pair := uint16(0x8000) | uint16(matchedDist<<3) | uint16(matchedLen-3)
			out = append(out, byte(pair>>8), byte(pair))
			i += matchedLen
			continue
		}
		b := plain[i]
		if b == 0 || (b >= 0x09 && b <= 0x7F) {
			out = append(out, b)
			i++
			continue
		}
		runEnd := min(i+8, len(plain))
		for runEnd > i+1 && plain[runEnd-1] >= 0x09 && plain[runEnd-1] <= 0x7F {
			runEnd--
		}
		n := runEnd - i
		out = append(out, byte(n))
		out = append(out, plain[i:runEnd]...)
		i = runEnd
	}
	return out
}

func buildLargeTestMOBI6Fixture(tb testing.TB, numChapters int) (filePath string, rawPlain []byte) {
	tb.Helper()
	const (
		recordSize = 4096
		fillerUnit = "Large novel paragraph text 0123456789 abcdefghijklmnopqrstuvwxyz. "
	)
	// Target ~17.5 MiB uncompressed regardless of chapter count.
	targetPerChapter := max(18*1024*1024/numChapters, 1024)
	repeats := max(targetPerChapter/len(fillerUnit), 1)
	bodyChunk := "<p>" + strings.Repeat(fillerUnit, repeats) + "</p>"

	var buf bytes.Buffer
	buf.Grow(numChapters * (len(bodyChunk) + 128))
	// Placeholder for chapter 0 inline filepos link targeting mid-chapter 32.
	const linkPlaceholder = "9999999999"
	buf.WriteString(`<html><body><h1>MOBI Large 0</h1><p>中文开篇 <a filepos="` + linkPlaceholder + `">JumpMid</a> <img recindex="1"/></p>`)
	buf.WriteString(bodyChunk)

	midIdx := numChapters / 2
	midAnchorPos := 0
	chapterStarts := make([]int, numChapters)
	chapterStarts[0] = 0
	for i := 1; i < numChapters; i++ {
		chapterStarts[i] = buf.Len()
		fmt.Fprintf(&buf, `<mbp:pagebreak/><h1>MOBI Large %d</h1><p>章节 %d 开头</p>`, i, i)
		if i == midIdx {
			midAnchorPos = buf.Len()
			buf.WriteString(`<p>Target Anchor Paragraph</p>`)
		}
		buf.WriteString(bodyChunk)
	}
	buf.WriteString("</body></html>")

	rawPlain = bytes.Replace(buf.Bytes(), []byte(linkPlaceholder), []byte(formatDec10(midAnchorPos)), 1)
	if len(rawPlain) <= maxMemoizedMOBIBytes {
		tb.Fatalf("fixture too small: %d bytes <= %d", len(rawPlain), maxMemoizedMOBIBytes)
	}

	numTextRecs := (len(rawPlain) + recordSize - 1) / recordSize
	textRecs := make([][]byte, 0, numTextRecs)
	for off := 0; off < len(rawPlain); off += recordSize {
		chunk := rawPlain[off:min(off+recordSize, len(rawPlain))]
		comp := encodeTestPalmDOC(chunk)
		// Append a 2-byte trailing entry (trailingFlags = 0x02) to verify paged stripping.
		comp = append(comp, 0x00, 0x82)
		textRecs = append(textRecs, comp)
	}

	// Build NCX targeting chapter 0, mid-chapter anchor, and last chapter.
	ncxTargets := []struct {
		label string
		fp    int
	}{
		{"Opening", chapterStarts[0]},
		{"Middle Target", midAnchorPos},
		{"Ending", chapterStarts[numChapters-1]},
	}
	ncxRows := make([]testINDXRow, len(ncxTargets))
	ncxLabels := make([]string, len(ncxTargets))
	labelOff := 0
	for i, tgt := range ncxTargets {
		ncxRows[i] = testINDXRow{formatDec10(i), []byte{3}, []int{labelOff, tgt.fp}}
		ncxLabels[i] = tgt.label
		labelOff += len(encodeTestVarLen(len(tgt.label))) + len(tgt.label)
	}
	ncxRecs := buildTestINDX([][4]byte{{3, 1, 1, 0}, {1, 1, 2, 0}, {0, 0, 0, 1}}, 1, ncxRows, ncxLabels)

	rec0 := testMOBI6Header(numTextRecs)
	binary.BigEndian.PutUint16(rec0[0:2], 2) // PalmDOC compression
	binary.BigEndian.PutUint32(rec0[4:8], uint32(len(rawPlain)))
	binary.BigEndian.PutUint32(rec0[240:244], 0x02) // 1 trailing entry
	ncxStart := uint32(1 + numTextRecs)
	binary.BigEndian.PutUint32(rec0[244:248], ncxStart)
	resStart := ncxStart + uint32(len(ncxRecs))
	binary.BigEndian.PutUint32(rec0[108:112], resStart)

	records := make([][]byte, 0, 1+numTextRecs+len(ncxRecs)+1)
	records = append(records, rec0)
	records = append(records, textRecs...)
	records = append(records, ncxRecs...)
	records = append(records, []byte("\x89PNG\r\n\x1a\n"))

	filePath = filepath.Join(tb.TempDir(), "large.mobi")
	if err := os.WriteFile(filePath, assembleTestPDB("LargeMOBI", records), 0600); err != nil {
		tb.Fatal(err)
	}
	return filePath, rawPlain
}

func buildLargeTestAZW3Fixture(tb testing.TB, numChapters int) (filePath string, rawPlain []byte) {
	tb.Helper()
	const (
		recordSize = 4096
		skel       = `<html><head><link rel="stylesheet" href="kindle:flow:1?mime=text/css"/></head><body></body></html>`
		insertAt   = len(`<html><head><link rel="stylesheet" href="kindle:flow:1?mime=text/css"/></head><body>`)
		fillerUnit = "Large KF8 chapter content 0123456789 abcdefghijklmnopqrstuvwxyz. "
	)
	// Target ~17.5 MiB uncompressed across 2 fragments per chapter.
	targetPerFrag := max(18*1024*1024/(numChapters*2), 512)
	repeats := max(targetPerFrag/len(fillerUnit), 1)
	bodyPart := "<p>" + strings.Repeat(fillerUnit, repeats) + "</p>"
	cssFlow := `.lead { text-indent: 2em; text-align: center; }`

	var text bytes.Buffer
	text.Grow(numChapters*(len(skel)+len(bodyPart)*2+128) + len(cssFlow))
	skels := make([]testINDXRow, 0, numChapters)
	frags := make([]testINDXRow, 0, numChapters*2)
	lastFragID := (numChapters - 1) * 2

	for i := range numChapters {
		secStart := text.Len()
		var fragA, fragB string
		if i == 0 {
			link := "kindle:pos:fid:" + strconv.FormatInt(int64(lastFragID), 32) + ":off:0"
			fragA = `<h1 aid="ch0">AZW3 Large 0</h1><p class="lead">开篇 <a href="` + link + `">ToEnd</a><img src="kindle:embed:0001"/></p>` + bodyPart
		} else {
			fragA = fmt.Sprintf(`<h1 id="ch%d">AZW3 Large %d</h1><p class="lead">章节 %d</p>`, i, i, i) + bodyPart
		}
		fragB = fmt.Sprintf(`<p id="tail%d">Tail %d</p>`, i, i) + bodyPart

		skels = append(skels, testINDXRow{formatDec10(i), []byte{3}, []int{2, secStart, len(skel)}})
		frags = append(frags,
			testINDXRow{formatDec10(secStart + insertAt), []byte{7}, []int{0, i * 2, 0, len(fragA)}},
			testINDXRow{formatDec10(secStart + insertAt), []byte{7}, []int{0, i*2 + 1, len(fragA), len(fragB)}},
		)
		text.WriteString(skel)
		text.WriteString(fragA)
		text.WriteString(fragB)
	}
	htmlEnd := text.Len()
	text.WriteString(cssFlow)
	rawPlain = text.Bytes()
	if len(rawPlain) <= maxMemoizedMOBIBytes {
		tb.Fatalf("kf8 fixture too small: %d bytes <= %d", len(rawPlain), maxMemoizedMOBIBytes)
	}

	numTextRecs := (len(rawPlain) + recordSize - 1) / recordSize
	textRecs := make([][]byte, 0, numTextRecs)
	for off := 0; off < len(rawPlain); off += recordSize {
		chunk := rawPlain[off:min(off+recordSize, len(rawPlain))]
		textRecs = append(textRecs, encodeTestPalmDOC(chunk))
	}

	skelRecs := buildTestINDX([][4]byte{{1, 1, 0x01, 0}, {6, 2, 0x02, 0}, {0, 0, 0, 1}}, 1, skels, nil)
	fragRecs := buildTestINDX([][4]byte{{2, 1, 0x01, 0}, {4, 1, 0x02, 0}, {6, 2, 0x04, 0}, {0, 0, 0, 1}}, 1, frags, []string{""})

	// FDST record: flow 0 = HTML [0, htmlEnd], flow 1 = CSS [htmlEnd, len(rawPlain)].
	fdstRec := make([]byte, 12+2*8)
	copy(fdstRec[0:4], "FDST")
	binary.BigEndian.PutUint32(fdstRec[4:8], 12)
	binary.BigEndian.PutUint32(fdstRec[8:12], 2)
	binary.BigEndian.PutUint32(fdstRec[12:16], 0)
	binary.BigEndian.PutUint32(fdstRec[16:20], uint32(htmlEnd))
	binary.BigEndian.PutUint32(fdstRec[20:24], uint32(htmlEnd))
	binary.BigEndian.PutUint32(fdstRec[24:28], uint32(len(rawPlain)))

	// NCX INDX targeting first, middle, and last chapters via KF8 FIDs.
	ncxTargets := []struct {
		label string
		fid   int
	}{
		{"Start", 0},
		{"Mid", (numChapters / 2) * 2},
		{"Last", lastFragID},
	}
	ncxRows := make([]testINDXRow, len(ncxTargets))
	ncxLabels := make([]string, len(ncxTargets))
	labelOff := 0
	for i, tgt := range ncxTargets {
		ncxRows[i] = testINDXRow{formatDec10(i), []byte{3}, []int{labelOff, tgt.fid, 0}}
		ncxLabels[i] = tgt.label
		labelOff += len(encodeTestVarLen(len(tgt.label))) + len(tgt.label)
	}
	ncxRecs := buildTestINDX([][4]byte{{3, 1, 1, 0}, {6, 2, 2, 0}, {0, 0, 0, 1}}, 1, ncxRows, ncxLabels)

	skelIdx := uint32(1 + numTextRecs)
	fragIdx := skelIdx + uint32(len(skelRecs))
	fdstIdx := fragIdx + uint32(len(fragRecs))
	ncxIdx := fdstIdx + 1
	resStart := ncxIdx + uint32(len(ncxRecs))

	const mobiHeaderLen = 248
	rec0 := make([]byte, 16+mobiHeaderLen)
	binary.BigEndian.PutUint16(rec0[0:2], 2) // PalmDOC
	binary.BigEndian.PutUint32(rec0[4:8], uint32(len(rawPlain)))
	binary.BigEndian.PutUint16(rec0[8:10], uint16(numTextRecs))
	binary.BigEndian.PutUint16(rec0[10:12], recordSize)
	copy(rec0[16:20], "MOBI")
	binary.BigEndian.PutUint32(rec0[20:24], mobiHeaderLen)
	binary.BigEndian.PutUint32(rec0[24:28], 2)
	binary.BigEndian.PutUint32(rec0[28:32], 65001)
	binary.BigEndian.PutUint32(rec0[36:40], 8) // KF8
	binary.BigEndian.PutUint32(rec0[108:112], resStart)
	binary.BigEndian.PutUint32(rec0[192:196], fdstIdx)
	binary.BigEndian.PutUint32(rec0[196:200], 2)
	binary.BigEndian.PutUint32(rec0[244:248], ncxIdx)
	binary.BigEndian.PutUint32(rec0[248:252], fragIdx)
	binary.BigEndian.PutUint32(rec0[252:256], skelIdx)
	binary.BigEndian.PutUint32(rec0[260:264], mobiNoIndex)
	titleBytes := []byte("Large AZW3 Book")
	binary.BigEndian.PutUint32(rec0[84:88], uint32(len(rec0)))
	binary.BigEndian.PutUint32(rec0[88:92], uint32(len(titleBytes)))
	rec0 = append(rec0, titleBytes...)

	records := make([][]byte, 0, 1+numTextRecs+len(skelRecs)+len(fragRecs)+1+len(ncxRecs)+1)
	records = append(records, rec0)
	records = append(records, textRecs...)
	records = append(records, skelRecs...)
	records = append(records, fragRecs...)
	records = append(records, fdstRec)
	records = append(records, ncxRecs...)
	records = append(records, []byte("\x89PNG\r\n\x1a\n"))

	filePath = filepath.Join(tb.TempDir(), "large.azw3")
	if err := os.WriteFile(filePath, assembleTestPDB("LargeAZW3", records), 0600); err != nil {
		tb.Fatal(err)
	}
	return filePath, rawPlain
}

func TestLargeMOBI6CompactPagedParityAndCaching(t *testing.T) {
	const numChapters = 64
	path, rawPlain := buildLargeTestMOBI6Fixture(t, numChapters)
	book := &models.Book{ID: "large-mobi6", Format: "mobi", ContentHash: "large-mobi6-hash"}

	engine := NewEngine("", 0)
	defer engine.Close()

	// Cold open via GetSection(0) with file1, then close file1 to prove zero FDs are retained.
	file1, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	info1, err := file1.Stat()
	if err != nil {
		t.Fatal(err)
	}
	sec0, err := engine.GetSection(book, file1, 0)
	if err != nil {
		t.Fatalf("GetSection(0): %v", err)
	}
	if err := file1.Close(); err != nil {
		t.Fatal(err)
	}

	// Inspect cached memo entry: compact paged index, no rawText, no held FD, within budget.
	engine.mobiText.mu.Lock()
	if len(engine.mobiText.entries) != 1 {
		engine.mobiText.mu.Unlock()
		t.Fatalf("expected 1 cached compact MOBI entry, got %d", len(engine.mobiText.entries))
	}
	cached := engine.mobiText.entries[0].sections
	cachedSize := engine.mobiText.entries[0].size
	engine.mobiText.mu.Unlock()

	if cached == nil || cached.rawText != nil || cached.paged == nil {
		t.Fatalf("expected compact paged entry with rawText=nil, got rawText=%d paged=%v", len(cached.rawText), cached.paged != nil)
	}
	if cached.pagedReader != nil || cached.pagedFileSize != 0 {
		t.Fatal("cached compact MOBI entry must not hold an open file handle")
	}
	if cachedSize <= 0 || cachedSize > maxMemoizedMOBIBytes || cachedSize != cached.backingBytes() {
		t.Fatalf("unexpected cached backingBytes=%d (budget=%d)", cachedSize, maxMemoizedMOBIBytes)
	}

	// Unbound cached entry must error cleanly instead of panicking.
	if _, err := cached.renderSection(book.ID, "v1", 0); err == nil {
		t.Fatal("expected unbound paged mobiSections to return clean error")
	}

	// Reopen with a brand-new file2 (file1 is closed!) and verify parity vs full-rawText reference.
	file2, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer file2.Close()

	// Verify memo hits cached entry without re-decoding all records.
	var decodeCount atomic.Int32
	if _, err := engine.mobiText.load(book, info1, func() (*mobiSections, error) {
		decodeCount.Add(1)
		return nil, fmt.Errorf("unexpected re-decode")
	}); err != nil {
		t.Fatalf("expected cache hit on large MOBI6, got err=%v", err)
	}
	if decodeCount.Load() != 0 {
		t.Fatalf("expected 0 re-decodes on warm cache hit, got %d", decodeCount.Load())
	}

	// Build full-rawText reference from the exact same metadata.
	ref := *cached
	ref.rawText = rawPlain
	ref.paged = nil
	ref.pagedReader = nil
	ref.pagedFileSize = 0

	pagedBound, err := engine.mobiText.read(book, file2, info1)
	if err != nil {
		t.Fatal(err)
	}
	for _, idx := range []int{0, numChapters / 2, numChapters - 1} {
		gotPlain, err := pagedBound.sectionPlainHTML(idx)
		if err != nil {
			t.Fatalf("paged sectionPlainHTML(%d): %v", idx, err)
		}
		wantPlain, err := ref.sectionPlainHTML(idx)
		if err != nil {
			t.Fatalf("ref sectionPlainHTML(%d): %v", idx, err)
		}
		if gotPlain != wantPlain {
			t.Fatalf("chapter %d plain HTML mismatch (got %d bytes, want %d bytes)", idx, len(gotPlain), len(wantPlain))
		}

		gotPayload, err := pagedBound.renderSection(book.ID, "v1", idx)
		if err != nil {
			t.Fatalf("paged renderSection(%d): %v", idx, err)
		}
		wantPayload, err := ref.renderSection(book.ID, "v1", idx)
		if err != nil {
			t.Fatalf("ref renderSection(%d): %v", idx, err)
		}
		if !reflect.DeepEqual(gotPayload, wantPayload) {
			t.Fatalf("chapter %d rendered payload mismatch between paged and rawText", idx)
		}
	}
	if !strings.Contains(sec0.HTML, `data-zr-href="zr:v1:sec=32#filepos`) {
		t.Fatalf("chapter 0 missing rewritten inline filepos link: %s", sec0.HTML[:min(len(sec0.HTML), 400)])
	}

	// GetManifest hitting cached compact entry must produce complete TOC and sections.
	manifest, err := engine.GetManifest(book, file2)
	if err != nil {
		t.Fatalf("GetManifest on cached large MOBI6: %v", err)
	}
	if len(manifest.Sections) != numChapters || len(manifest.TOC) != 3 || manifest.TOC[1].Section != numChapters/2 {
		t.Fatalf("unexpected large MOBI6 manifest: sections=%d toc=%+v", len(manifest.Sections), manifest.TOC)
	}

	// Concurrent chapter renders under -race using separate open FDs.
	var wg sync.WaitGroup
	for _, idx := range []int{0, 1, numChapters / 2, numChapters - 1} {
		wg.Add(1)
		go func(secIdx int) {
			defer wg.Done()
			f, openErr := os.Open(path)
			if openErr != nil {
				t.Errorf("open: %v", openErr)
				return
			}
			defer f.Close()
			sec, secErr := engine.GetSection(book, f, secIdx)
			if secErr != nil || !strings.Contains(sec.HTML, fmt.Sprintf("MOBI Large %d", secIdx)) {
				t.Errorf("concurrent chapter %d failed: err=%v", secIdx, secErr)
			}
		}(idx)
	}
	wg.Wait()

	// Corrupted & truncated file handling on paged cursor returns clean error, never panics.
	truncPath := filepath.Join(t.TempDir(), "truncated.mobi")
	fullBytes, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(truncPath, fullBytes[:min(len(fullBytes), 4096)], 0600); err != nil {
		t.Fatal(err)
	}
	truncFile, err := os.Open(truncPath)
	if err != nil {
		t.Fatal(err)
	}
	defer truncFile.Close()
	truncInfo, _ := truncFile.Stat()
	if _, err := cached.bindPagedSource(truncFile, truncInfo.Size()).renderSection(book.ID, "v1", numChapters-1); err == nil {
		t.Fatal("expected clean error when reading chapter from truncated MOBI file")
	}

	// Corrupt a text record payload so PalmDOC length changes -> clean length-mismatch error.
	corruptBytes := bytes.Clone(fullBytes)
	lastRecIdx := cached.paged.pdbStart + len(cached.paged.textRecordEnds)
	corruptOff := cached.paged.pdbOffsets[lastRecIdx]
	corruptBytes[corruptOff] = 0x80 | 'X' // Expands to 2 bytes (" X") instead of 1 literal byte.
	corruptPath := filepath.Join(t.TempDir(), "corrupt.mobi")
	if err := os.WriteFile(corruptPath, corruptBytes, 0600); err != nil {
		t.Fatal(err)
	}
	corruptFile, err := os.Open(corruptPath)
	if err != nil {
		t.Fatal(err)
	}
	defer corruptFile.Close()
	if _, err := cached.bindPagedSource(corruptFile, int64(len(corruptBytes))).renderSection(book.ID, "v1", numChapters-1); err == nil {
		t.Fatal("expected clean error when reading corrupted PalmDOC record")
	}

	// File replacement (new inode, same path & mtime) invalidates cached compact edition.
	mtime := info1.ModTime()
	replacement := assembleTestPDB("Replaced", [][]byte{testMOBI6Header(1), []byte("<p>Replaced Small Book</p>")})
	if err := os.WriteFile(path+".new", replacement, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(path+".new", mtime, mtime); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(path+".new", path); err != nil {
		t.Fatal(err)
	}
	file3, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer file3.Close()
	replacedSec, err := engine.GetSection(book, file3, 0)
	if err != nil || !strings.Contains(replacedSec.HTML, "Replaced Small Book") {
		t.Fatalf("expected replaced file to invalidate cached compact MOBI6, got %+v err=%v", replacedSec, err)
	}
}

func TestLargeAZW3KF8CompactPagedParityAndCaching(t *testing.T) {
	const numChapters = 64
	path, rawPlain := buildLargeTestAZW3Fixture(t, numChapters)
	book := &models.Book{ID: "large-azw3", Format: "azw3", ContentHash: "large-azw3-hash"}

	engine := NewEngine("", 0)
	defer engine.Close()

	// Cold open via GetSection(0) with file1, then close file1.
	file1, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	info1, err := file1.Stat()
	if err != nil {
		t.Fatal(err)
	}
	sec0, err := engine.GetSection(book, file1, 0)
	if err != nil {
		t.Fatalf("GetSection(0): %v", err)
	}
	if err := file1.Close(); err != nil {
		t.Fatal(err)
	}

	engine.mobiText.mu.Lock()
	if len(engine.mobiText.entries) != 1 {
		engine.mobiText.mu.Unlock()
		t.Fatalf("expected 1 cached compact AZW3 entry, got %d", len(engine.mobiText.entries))
	}
	cached := engine.mobiText.entries[0].sections
	cachedSize := engine.mobiText.entries[0].size
	engine.mobiText.mu.Unlock()

	if cached == nil || !cached.isKF8 || cached.rawText != nil || cached.paged == nil {
		t.Fatalf("expected compact paged KF8 entry with rawText=nil")
	}
	if cached.pagedReader != nil || cached.pagedFileSize != 0 {
		t.Fatal("cached compact KF8 entry must not hold an open file handle")
	}
	if cachedSize <= 0 || cachedSize > maxMemoizedMOBIBytes || cachedSize != cached.backingBytes() {
		t.Fatalf("unexpected cached KF8 backingBytes=%d (budget=%d)", cachedSize, maxMemoizedMOBIBytes)
	}

	// Verify FDST CSS flow, kindle:pos cross-chapter link, and kindle:embed resource URL.
	if !strings.Contains(sec0.CSS, "text-indent: 2em") {
		t.Fatalf("expected FDST CSS flow in chapter 0, got CSS=%q", sec0.CSS)
	}
	wantHref := fmt.Sprintf(`data-zr-href="zr:v1:sec=%d#ch%d"`, numChapters-1, numChapters-1)
	if !strings.Contains(sec0.HTML, wantHref) {
		t.Fatalf("expected rewritten KF8 link %s in chapter 0", wantHref)
	}
	if !strings.Contains(sec0.HTML, `/api/books/large-azw3/resources/mobi-res/0`) {
		t.Fatalf("expected rewritten KF8 image URL in chapter 0")
	}

	// Open file2 (after file1 closed!) and verify exact parity vs full-rawText reference.
	file2, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer file2.Close()

	ref := *cached
	ref.rawText = rawPlain
	ref.paged = nil
	ref.pagedReader = nil
	ref.pagedFileSize = 0

	pagedBound, err := engine.mobiText.read(book, file2, info1)
	if err != nil {
		t.Fatal(err)
	}
	for _, idx := range []int{0, numChapters / 2, numChapters - 1} {
		gotHTML, err := pagedBound.kf8SectionHTMLWithErr(idx)
		if err != nil {
			t.Fatalf("paged kf8SectionHTML(%d): %v", idx, err)
		}
		wantHTML := ref.kf8SectionHTML(idx)
		if gotHTML != wantHTML {
			t.Fatalf("KF8 chapter %d HTML mismatch (got %d bytes, want %d bytes)", idx, len(gotHTML), len(wantHTML))
		}
		gotPayload, err := pagedBound.renderSection(book.ID, "v1", idx)
		if err != nil {
			t.Fatalf("paged KF8 renderSection(%d): %v", idx, err)
		}
		wantPayload, err := ref.renderSection(book.ID, "v1", idx)
		if err != nil {
			t.Fatalf("ref KF8 renderSection(%d): %v", idx, err)
		}
		if !reflect.DeepEqual(gotPayload, wantPayload) {
			t.Fatalf("KF8 chapter %d rendered payload mismatch between paged and rawText", idx)
		}
	}

	// Verify GetManifest hitting cached FD-free KF8 entry resolves NCX TOC anchors cleanly!
	manifest, err := engine.GetManifest(book, file2)
	if err != nil {
		t.Fatalf("GetManifest on cached large AZW3: %v", err)
	}
	if len(manifest.Sections) != numChapters || len(manifest.TOC) != 3 {
		t.Fatalf("unexpected large AZW3 manifest: sections=%d toc=%+v", len(manifest.Sections), manifest.TOC)
	}
	wantLastHref := fmt.Sprintf("zr:v1:sec=%d#ch%d", numChapters-1, numChapters-1)
	if manifest.TOC[2].Href != wantLastHref {
		t.Fatalf("KF8 TOC[2].Href = %q, want %q", manifest.TOC[2].Href, wantLastHref)
	}

	// Concurrent chapter reads under -race.
	var wg sync.WaitGroup
	for _, idx := range []int{0, 1, numChapters / 2, numChapters - 1} {
		wg.Add(1)
		go func(secIdx int) {
			defer wg.Done()
			f, openErr := os.Open(path)
			if openErr != nil {
				t.Errorf("open: %v", openErr)
				return
			}
			defer f.Close()
			sec, secErr := engine.GetSection(book, f, secIdx)
			if secErr != nil || !strings.Contains(sec.HTML, fmt.Sprintf("AZW3 Large %d", secIdx)) {
				t.Errorf("concurrent KF8 chapter %d failed: err=%v", secIdx, secErr)
			}
		}(idx)
	}
	wg.Wait()
}

func TestLargeMOBIHuffCDICPagedAndOverCapFallback(t *testing.T) {
	// 8-bit HUFF/CDIC dictionary:
	//   code 0 -> 64-byte paragraph (decompressed)
	//   code 1 -> code 2 + code 3 (compressed, exercises recursive expansion & immutable compaction)
	//   code 2 -> "<mbp:pagebreak/>"
	//   code 3 -> "<h1>Huff Chapter</h1>"
	const (
		chunk64 = "<p>Huff padded text line 0123456789abcdefghijklmnopqrstuvwxyz</p>" // 65 bytes
		c2      = "<mbp:pagebreak/>"
		c3      = "<h1>Huff Chapter</h1>"
	)
	huff := make([]byte, 16+256*4+32*8)
	copy(huff[0:4], "HUFF")
	binary.BigEndian.PutUint32(huff[8:12], 16)
	binary.BigEndian.PutUint32(huff[12:16], 16+256*4)
	for code := range uint32(4) {
		// table1[code]: found=1 (0x80), codeLen=8, value=2*code -> code = value - bits = code
		val := code * 2
		binary.BigEndian.PutUint32(huff[16+code*4:16+code*4+4], (val<<8)|0x88)
	}

	dictVals := []struct {
		data []byte
		dec  bool
	}{
		{[]byte(chunk64), true},
		{[]byte{0x02, 0x03}, false},
		{[]byte(c2), true},
		{[]byte(c3), true},
	}
	cdicBody := make([]byte, len(dictVals)*2)
	for i, dv := range dictVals {
		off := uint16(len(cdicBody))
		binary.BigEndian.PutUint16(cdicBody[i*2:i*2+2], off)
		flag := uint16(len(dv.data))
		if dv.dec {
			flag |= 0x8000
		}
		cdicBody = binary.BigEndian.AppendUint16(cdicBody, flag)
		cdicBody = append(cdicBody, dv.data...)
	}
	cdic := make([]byte, 16)
	copy(cdic[0:4], "CDIC")
	binary.BigEndian.PutUint32(cdic[4:8], 16)
	binary.BigEndian.PutUint32(cdic[8:12], uint32(len(dictVals)))
	binary.BigEndian.PutUint32(cdic[12:16], 8)
	cdic = append(cdic, cdicBody...)

	// 4,200 records * 64 codes * 65 bytes ≈ 17.5 MiB uncompressed (> 16 MiB), only ~270 KiB on disk!
	const numTextRecs = 4200
	chapterRec := append([]byte{0x01}, bytes.Repeat([]byte{0x00}, 63)...)
	bodyRec := bytes.Repeat([]byte{0x00}, 64)
	totalText := 0
	textRecs := make([][]byte, numTextRecs)
	for i := range numTextRecs {
		if i%100 == 0 {
			textRecs[i] = chapterRec
			totalText += len(c2) + len(c3) + 63*len(chunk64)
		} else {
			textRecs[i] = bodyRec
			totalText += 64 * len(chunk64)
		}
	}

	rec0 := testMOBI6Header(numTextRecs)
	binary.BigEndian.PutUint16(rec0[0:2], 17480) // HUFF/CDIC
	binary.BigEndian.PutUint32(rec0[4:8], uint32(totalText))
	binary.BigEndian.PutUint32(rec0[112:116], uint32(1+numTextRecs))
	binary.BigEndian.PutUint32(rec0[116:120], 2)

	records := make([][]byte, 0, 1+numTextRecs+2)
	records = append(records, rec0)
	records = append(records, textRecs...)
	records = append(records, huff, cdic)

	path := filepath.Join(t.TempDir(), "large-huff.mobi")
	if err := os.WriteFile(path, assembleTestPDB("LargeHuff", records), 0600); err != nil {
		t.Fatal(err)
	}

	engine := NewEngine("", 0)
	defer engine.Close()
	book := &models.Book{ID: "large-huff", Format: "mobi", ContentHash: "huff-hash"}

	file, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()

	sec0, err := engine.GetSection(book, file, 0)
	if err != nil {
		t.Fatalf("GetSection(0) HUFF/CDIC: %v", err)
	}
	if !strings.Contains(sec0.HTML, "Huff Chapter") || !strings.Contains(sec0.HTML, "Huff padded text line") {
		t.Fatalf("unexpected HUFF/CDIC chapter 0 HTML: %s", sec0.HTML[:min(len(sec0.HTML), 300)])
	}

	engine.mobiText.mu.Lock()
	if len(engine.mobiText.entries) != 1 {
		engine.mobiText.mu.Unlock()
		t.Fatalf("expected 1 cached HUFF/CDIC compact entry, got %d", len(engine.mobiText.entries))
	}
	cached := engine.mobiText.entries[0].sections
	engine.mobiText.mu.Unlock()
	if cached.rawText != nil || cached.paged == nil || cached.paged.huff == nil {
		t.Fatal("expected compact paged HUFF/CDIC table with rawText=nil")
	}
	if cached.backingBytes() > maxMemoizedMOBIBytes {
		t.Fatalf("HUFF/CDIC compact index exceeded budget: %d", cached.backingBytes())
	}

	// Concurrent reads on cached immutable HUFF/CDIC table under -race.
	var wg sync.WaitGroup
	for _, idx := range []int{0, 10, 41} {
		wg.Add(1)
		go func(secIdx int) {
			defer wg.Done()
			f, openErr := os.Open(path)
			if openErr != nil {
				t.Errorf("open: %v", openErr)
				return
			}
			defer f.Close()
			sec, secErr := engine.GetSection(book, f, secIdx)
			if secErr != nil || !strings.Contains(sec.HTML, "Huff Chapter") {
				t.Errorf("concurrent HUFF chapter %d failed: err=%v", secIdx, secErr)
			}
		}(idx)
	}
	wg.Wait()

	// Over-cap fallback: if even a compact paged entry exceeds maxMemoizedMOBIBytes,
	// mobiSectionMemo gracefully declines caching without failing the request.
	info, _ := file.Stat()
	var memo mobiSectionMemo
	got, err := memo.load(book, info, func() (*mobiSections, error) {
		over := *cached
		over.mobi6TOC = []ManifestTOCItem{{Label: strings.Repeat("z", maxMemoizedMOBIBytes)}}
		return &over, nil
	})
	if err != nil || got == nil {
		t.Fatalf("over-cap compact load failed: err=%v", err)
	}
	memo.mu.Lock()
	kept := len(memo.entries)
	memo.mu.Unlock()
	if kept != 0 {
		t.Fatalf("expected over-cap compact entry to be declined from cache, got %d entries", kept)
	}
}

func buildLargeTestAZW3HuffCDICFixture(tb testing.TB, numChapters int) (filePath string, totalText int) {
	tb.Helper()
	const (
		skel     = `<html><head><link rel="stylesheet" href="kindle:flow:1?mime=text/css"/></head><body></body></html>`
		insertAt = len(`<html><head><link rel="stylesheet" href="kindle:flow:1?mime=text/css"/></head><body>`)
		fragOpen = `<h1 id="huff-ch">AZW3 Huff Chapter</h1><p class="lead">开篇正文</p>`
		filler   = `<p>Huff KF8 padded paragraph 0123456789abcdefghijklmnopqrstuvwxyz.</p>`
		cssFlow  = `.lead { text-indent: 2em; }`
	)
	// 8-bit HUFF/CDIC dictionary:
	//   code 0 -> skel (decompressed)
	//   code 1 -> fragOpen (decompressed)
	//   code 2 -> filler (decompressed)
	//   code 3 -> code 1 + code 2 (compressed, exercises recursive expansion)
	//   code 4 -> cssFlow (decompressed)
	huff := make([]byte, 16+256*4+32*8)
	copy(huff[0:4], "HUFF")
	binary.BigEndian.PutUint32(huff[8:12], 16)
	binary.BigEndian.PutUint32(huff[12:16], 16+256*4)
	for code := range uint32(5) {
		val := code * 2
		binary.BigEndian.PutUint32(huff[16+code*4:16+code*4+4], (val<<8)|0x88)
	}

	dictVals := []struct {
		data []byte
		dec  bool
	}{
		{[]byte(skel), true},
		{[]byte(fragOpen), true},
		{[]byte(filler), true},
		{[]byte{0x01, 0x02}, false},
		{[]byte(cssFlow), true},
	}
	cdicBody := make([]byte, len(dictVals)*2)
	for i, dv := range dictVals {
		off := uint16(len(cdicBody))
		binary.BigEndian.PutUint16(cdicBody[i*2:i*2+2], off)
		flag := uint16(len(dv.data))
		if dv.dec {
			flag |= 0x8000
		}
		cdicBody = binary.BigEndian.AppendUint16(cdicBody, flag)
		cdicBody = append(cdicBody, dv.data...)
	}
	cdic := make([]byte, 16)
	copy(cdic[0:4], "CDIC")
	binary.BigEndian.PutUint32(cdic[4:8], 16)
	binary.BigEndian.PutUint32(cdic[8:12], uint32(len(dictVals)))
	binary.BigEndian.PutUint32(cdic[12:16], 8)
	cdic = append(cdic, cdicBody...)

	// Ensure total uncompressed text exceeds maxMemoizedMOBIBytes (16 MiB).
	const codesPerRec = 64
	recsPerChapter := max((18*1024*1024)/(numChapters*codesPerRec*len(filler))+1, 2)
	// First record of each chapter: code 0 (skel) + code 3 (fragOpen+filler) + (codesPerRec-2)*code 2.
	firstRec := make([]byte, codesPerRec)
	firstRec[0] = 0x00
	firstRec[1] = 0x03
	for i := 2; i < codesPerRec; i++ {
		firstRec[i] = 0x02
	}
	bodyRec := bytes.Repeat([]byte{0x02}, codesPerRec)
	fragLen := len(fragOpen) + (codesPerRec-1)*len(filler) + (recsPerChapter-1)*codesPerRec*len(filler)
	secLen := len(skel) + fragLen

	skels := make([]testINDXRow, 0, numChapters)
	frags := make([]testINDXRow, 0, numChapters)
	textRecs := make([][]byte, 0, numChapters*recsPerChapter+1)
	for i := range numChapters {
		secStart := i * secLen
		skels = append(skels, testINDXRow{formatDec10(i), []byte{3}, []int{1, secStart, len(skel)}})
		frags = append(frags, testINDXRow{formatDec10(secStart + insertAt), []byte{7}, []int{0, i, 0, fragLen}})
		textRecs = append(textRecs, firstRec)
		for range recsPerChapter - 1 {
			textRecs = append(textRecs, bodyRec)
		}
	}
	htmlEnd := numChapters * secLen
	textRecs = append(textRecs, []byte{0x04})
	totalText = htmlEnd + len(cssFlow)
	if totalText <= maxMemoizedMOBIBytes {
		tb.Fatalf("kf8 huff fixture too small: %d <= %d", totalText, maxMemoizedMOBIBytes)
	}

	skelRecs := buildTestINDX([][4]byte{{1, 1, 0x01, 0}, {6, 2, 0x02, 0}, {0, 0, 0, 1}}, 1, skels, nil)
	fragRecs := buildTestINDX([][4]byte{{2, 1, 0x01, 0}, {4, 1, 0x02, 0}, {6, 2, 0x04, 0}, {0, 0, 0, 1}}, 1, frags, []string{""})

	fdstRec := make([]byte, 12+2*8)
	copy(fdstRec[0:4], "FDST")
	binary.BigEndian.PutUint32(fdstRec[4:8], 12)
	binary.BigEndian.PutUint32(fdstRec[8:12], 2)
	binary.BigEndian.PutUint32(fdstRec[12:16], 0)
	binary.BigEndian.PutUint32(fdstRec[16:20], uint32(htmlEnd))
	binary.BigEndian.PutUint32(fdstRec[20:24], uint32(htmlEnd))
	binary.BigEndian.PutUint32(fdstRec[24:28], uint32(totalText))

	numTextRecs := len(textRecs)
	huffIdx := uint32(1 + numTextRecs)
	skelIdx := huffIdx + 2
	fragIdx := skelIdx + uint32(len(skelRecs))
	fdstIdx := fragIdx + uint32(len(fragRecs))

	const mobiHeaderLen = 248
	rec0 := make([]byte, 16+mobiHeaderLen)
	binary.BigEndian.PutUint16(rec0[0:2], 17480) // HUFF/CDIC
	binary.BigEndian.PutUint32(rec0[4:8], uint32(totalText))
	binary.BigEndian.PutUint16(rec0[8:10], uint16(numTextRecs))
	binary.BigEndian.PutUint16(rec0[10:12], 4096)
	copy(rec0[16:20], "MOBI")
	binary.BigEndian.PutUint32(rec0[20:24], mobiHeaderLen)
	binary.BigEndian.PutUint32(rec0[24:28], 2)
	binary.BigEndian.PutUint32(rec0[28:32], 65001)
	binary.BigEndian.PutUint32(rec0[36:40], 8) // KF8
	binary.BigEndian.PutUint32(rec0[108:112], mobiNoIndex)
	binary.BigEndian.PutUint32(rec0[112:116], huffIdx)
	binary.BigEndian.PutUint32(rec0[116:120], 2)
	binary.BigEndian.PutUint32(rec0[192:196], fdstIdx)
	binary.BigEndian.PutUint32(rec0[196:200], 2)
	binary.BigEndian.PutUint32(rec0[244:248], mobiNoIndex)
	binary.BigEndian.PutUint32(rec0[248:252], fragIdx)
	binary.BigEndian.PutUint32(rec0[252:256], skelIdx)
	binary.BigEndian.PutUint32(rec0[260:264], mobiNoIndex)
	titleBytes := []byte("Large Huff AZW3")
	binary.BigEndian.PutUint32(rec0[84:88], uint32(len(rec0)))
	binary.BigEndian.PutUint32(rec0[88:92], uint32(len(titleBytes)))
	rec0 = append(rec0, titleBytes...)

	records := make([][]byte, 0, 1+numTextRecs+2+len(skelRecs)+len(fragRecs)+1)
	records = append(records, rec0)
	records = append(records, textRecs...)
	records = append(records, huff, cdic)
	records = append(records, skelRecs...)
	records = append(records, fragRecs...)
	records = append(records, fdstRec)

	filePath = filepath.Join(tb.TempDir(), "large-huff.azw3")
	if err := os.WriteFile(filePath, assembleTestPDB("LargeHuffAZW3", records), 0600); err != nil {
		tb.Fatal(err)
	}
	return filePath, totalText
}

func TestLargeAZW3KF8HuffCDICPagedAndCompactDeclineFallback(t *testing.T) {
	const numChapters = 64
	path, totalText := buildLargeTestAZW3HuffCDICFixture(t, numChapters)
	book := &models.Book{ID: "large-kf8-huff", Format: "azw3", ContentHash: "kf8-huff-hash"}

	t.Run("fast path installs paged HUFF/CDIC and renders all chapters", func(t *testing.T) {
		engine := NewEngine("", 0)
		defer engine.Close()

		file, err := os.Open(path)
		if err != nil {
			t.Fatal(err)
		}
		defer file.Close()

		for _, idx := range []int{0, numChapters / 2, numChapters - 1} {
			sec, err := engine.GetSection(book, file, idx)
			if err != nil {
				t.Fatalf("GetSection(%d): %v", idx, err)
			}
			if !strings.Contains(sec.HTML, "AZW3 Huff Chapter") || !strings.Contains(sec.HTML, "Huff KF8 padded paragraph") {
				t.Fatalf("chapter %d missing expected HUFF/CDIC content: %q", idx, sec.HTML[:min(len(sec.HTML), 200)])
			}
			if !strings.Contains(sec.CSS, "text-indent: 2em") {
				t.Fatalf("chapter %d missing FDST CSS: %q", idx, sec.CSS)
			}
		}

		engine.mobiText.mu.Lock()
		if len(engine.mobiText.entries) != 1 {
			engine.mobiText.mu.Unlock()
			t.Fatalf("expected 1 cached compact KF8 HUFF/CDIC entry, got %d", len(engine.mobiText.entries))
		}
		cached := engine.mobiText.entries[0].sections
		engine.mobiText.mu.Unlock()
		if cached.rawText != nil || cached.paged == nil || cached.paged.huff == nil {
			t.Fatalf("expected paged KF8 HUFF/CDIC entry, got rawText=%d paged=%v", len(cached.rawText), cached.paged != nil)
		}
	})

	t.Run("fast path falls back to rawText when HUFF/CDIC compaction declines instead of empty chapters", func(t *testing.T) {
		prevCap := mobiMaxCompactDictBytes
		mobiMaxCompactDictBytes = 1
		t.Cleanup(func() { mobiMaxCompactDictBytes = prevCap })

		file, err := os.Open(path)
		if err != nil {
			t.Fatal(err)
		}
		defer file.Close()
		info, err := file.Stat()
		if err != nil {
			t.Fatal(err)
		}

		container, err := openMOBIContainer(file, info.Size())
		if err != nil {
			t.Fatal(err)
		}
		secs, err := container.decodeSections()
		if err != nil {
			t.Fatalf("decodeSections fallback error: %v", err)
		}
		if secs.paged != nil {
			t.Fatal("expected paged == nil when HUFF/CDIC compact() declines")
		}
		if len(secs.rawText) != totalText {
			t.Fatalf("fallback rawText length = %d, want %d (must not silently return empty book)", len(secs.rawText), totalText)
		}
		for _, idx := range []int{0, numChapters / 2, numChapters - 1} {
			payload, err := secs.renderSection(book.ID, "v1", idx)
			if err != nil {
				t.Fatalf("fallback renderSection(%d): %v", idx, err)
			}
			if !strings.Contains(payload.Section.HTML, "AZW3 Huff Chapter") || !strings.Contains(payload.Section.CSS, "text-indent: 2em") {
				t.Fatalf("fallback chapter %d rendered empty or incomplete: html=%q css=%q",
					idx, payload.Section.HTML[:min(len(payload.Section.HTML), 200)], payload.Section.CSS)
			}
		}

		// Through Engine, the book renders completely and declines caching (>16 MiB rawText)
		// instead of caching an empty paged=nil rawText=nil entry.
		engine := NewEngine("", 0)
		defer engine.Close()
		sec, err := engine.GetSection(book, file, numChapters-1)
		if err != nil {
			t.Fatalf("Engine.GetSection fallback: %v", err)
		}
		if !strings.Contains(sec.HTML, "AZW3 Huff Chapter") {
			t.Fatalf("Engine.GetSection returned empty/wrong chapter: %q", sec.HTML[:min(len(sec.HTML), 200)])
		}
		engine.mobiText.mu.Lock()
		cachedCount := len(engine.mobiText.entries)
		engine.mobiText.mu.Unlock()
		if cachedCount != 0 {
			t.Fatalf("expected oversized rawText fallback not to be memoized, got %d entries", cachedCount)
		}
	})

	t.Run("installPagedText rejects compression 17480 with nil huffState", func(t *testing.T) {
		mb := &mobiBook{
			mobiSections: &mobiSections{isKF8: true},
			pdb:          &pdbReader{offsets: []int64{0, 10}},
			headers:      &mobiHeaders{compression: 17480},
		}
		if mb.installPagedText([]int{10}, 10, nil) {
			t.Fatal("expected installPagedText to return false when huffState is nil")
		}
		if mb.mobiSections.paged != nil {
			t.Fatal("expected paged to remain nil when installPagedText returns false")
		}
	})
}

func TestMOBISectionMemoRetainsUpToMaxEntriesWithinByteBudget(t *testing.T) {
	if maxMemoizedMOBIEntries != 16 {
		t.Fatalf("maxMemoizedMOBIEntries = %d, want 16", maxMemoizedMOBIEntries)
	}
	dir := t.TempDir()
	var memo mobiSectionMemo

	openDummy := func(i int) (*models.Book, os.FileInfo) {
		p := filepath.Join(dir, fmt.Sprintf("book-%d.azw3", i))
		if err := os.WriteFile(p, []byte("stub"), 0600); err != nil {
			t.Fatal(err)
		}
		info, err := os.Stat(p)
		if err != nil {
			t.Fatal(err)
		}
		return &models.Book{ID: fmt.Sprintf("b-%d", i), Format: "azw3", ContentHash: fmt.Sprintf("h-%d", i)}, info
	}

	// Insert 16 compact paged editions (each ~64 KiB): all 16 must fit without eviction.
	for i := range maxMemoizedMOBIEntries {
		book, info := openDummy(i)
		_, err := memo.load(book, info, func() (*mobiSections, error) {
			return &mobiSections{
				isKF8: true,
				paged: &mobiPagedText{
					pdbOffsets:     make([]int64, 1024),
					textRecordEnds: make([]int, 1000),
					totalTextBytes: 18 << 20,
				},
				kf8Secs: make([]kf8Section, 64),
			}, nil
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	memo.mu.Lock()
	count16 := len(memo.entries)
	bytes16 := memo.totalBytes
	memo.mu.Unlock()
	if count16 != maxMemoizedMOBIEntries {
		t.Fatalf("expected %d cached compact entries, got %d", maxMemoizedMOBIEntries, count16)
	}
	if bytes16 <= 0 || bytes16 > maxMemoizedMOBIBytes {
		t.Fatalf("unexpected totalBytes=%d (cap=%d)", bytes16, maxMemoizedMOBIBytes)
	}

	// 17th entry must evict oldest while staying capped at maxMemoizedMOBIEntries.
	book17, info17 := openDummy(maxMemoizedMOBIEntries)
	if _, err := memo.load(book17, info17, func() (*mobiSections, error) {
		return &mobiSections{
			isKF8:   true,
			paged:   &mobiPagedText{pdbOffsets: make([]int64, 128), textRecordEnds: make([]int, 64), totalTextBytes: 18 << 20},
			kf8Secs: make([]kf8Section, 8),
		}, nil
	}); err != nil {
		t.Fatal(err)
	}
	memo.mu.Lock()
	count17 := len(memo.entries)
	bytes17 := memo.totalBytes
	memo.mu.Unlock()
	if count17 != maxMemoizedMOBIEntries {
		t.Fatalf("expected entry count capped at %d after 17th insert, got %d", maxMemoizedMOBIEntries, count17)
	}
	if bytes17 > maxMemoizedMOBIBytes {
		t.Fatalf("totalBytes %d exceeded budget %d", bytes17, maxMemoizedMOBIBytes)
	}

	// Large rawText editions still enforce the 16 MiB byte budget even when entries < 16.
	var byteMemo mobiSectionMemo
	for i := range 4 {
		book, info := openDummy(100 + i)
		if _, err := byteMemo.load(book, info, func() (*mobiSections, error) {
			return &mobiSections{
				rawText: make([]byte, 6<<20),
			}, nil
		}); err != nil {
			t.Fatal(err)
		}
	}
	byteMemo.mu.Lock()
	rawCount := len(byteMemo.entries)
	rawBytes := byteMemo.totalBytes
	byteMemo.mu.Unlock()
	if rawCount > 2 || rawBytes > maxMemoizedMOBIBytes {
		t.Fatalf("byte cap violated: entries=%d totalBytes=%d cap=%d", rawCount, rawBytes, maxMemoizedMOBIBytes)
	}
}
