package bookrender

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"hash/crc32"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"

	"z-reader/backend/models"
)

func reSealMOBIIndexCRC(raw []byte) []byte {
	out := bytes.Clone(raw)
	if len(out) < mobiIndexCRCSize {
		return out
	}
	payloadEnd := len(out) - mobiIndexCRCSize
	binary.LittleEndian.PutUint32(out[payloadEnd:], crc32.ChecksumIEEE(out[:payloadEnd]))
	return out
}

// buildLargeTestAZW3UncompressedSparseFIDFixture builds a >16 MiB uncompressed KF8/AZW3
// with trailing record entries (trailingFlags=0x02), FDST CSS, and sparse/non-ordinal FIDs.
func buildLargeTestAZW3UncompressedSparseFIDFixture(tb testing.TB, numChapters int) string {
	tb.Helper()
	const (
		recordSize = 4096
		skel       = `<html><head><link rel="stylesheet" href="kindle:flow:1?mime=text/css"/></head><body></body></html>`
		insertAt   = len(`<html><head><link rel="stylesheet" href="kindle:flow:1?mime=text/css"/></head><body>`)
		fillerUnit = "Uncompressed KF8 body text 0123456789 abcdefghijklmnopqrstuvwxyz. "
	)
	targetPerChapter := max((maxMemoizedMOBIBytes+256*1024)/numChapters, 1024)
	repeats := max(targetPerChapter/len(fillerUnit), 1)
	bodyPart := "<p>" + strings.Repeat(fillerUnit, repeats) + "</p>"
	cssFlow := `.uncomp { font-style: italic; }`

	var text bytes.Buffer
	text.Grow(numChapters*(len(skel)+len(bodyPart)+128) + len(cssFlow))
	skels := make([]testINDXRow, 0, numChapters)
	frags := make([]testINDXRow, 0, numChapters)

	// Assign non-ordinal, reversed & sparse FIDs so kf8FIDs is populated and tested.
	fidFor := func(i int) int { return (numChapters-i)*10 + 7 }
	lastFID := fidFor(numChapters - 1)

	for i := range numChapters {
		secStart := text.Len()
		var frag string
		if i == 0 {
			link := "kindle:pos:fid:" + strconv.FormatInt(int64(lastFID), 32) + ":off:0"
			frag = `<h1 id="u0">Uncomp 0</h1><p class="uncomp"><a href="` + link + `">End</a></p>` + bodyPart
		} else {
			frag = fmt.Sprintf(`<h1 id="u%d">Uncomp %d</h1><p class="uncomp">Body %d</p>`, i, i, i) + bodyPart
		}
		skels = append(skels, testINDXRow{formatDec10(i), []byte{3}, []int{1, secStart, len(skel)}})
		frags = append(frags, testINDXRow{formatDec10(secStart + insertAt), []byte{7}, []int{0, fidFor(i), 0, len(frag)}})
		text.WriteString(skel)
		text.WriteString(frag)
	}
	htmlEnd := text.Len()
	text.WriteString(cssFlow)
	rawPlain := text.Bytes()
	if len(rawPlain) <= maxMemoizedMOBIBytes {
		tb.Fatalf("uncompressed kf8 fixture too small: %d <= %d", len(rawPlain), maxMemoizedMOBIBytes)
	}

	numTextRecs := (len(rawPlain) + recordSize - 1) / recordSize
	textRecs := make([][]byte, 0, numTextRecs)
	for off := 0; off < len(rawPlain); off += recordSize {
		chunk := bytes.Clone(rawPlain[off:min(off+recordSize, len(rawPlain))])
		// Append 2-byte trailing entry (trailingFlags = 0x02) to verify flags persistence.
		chunk = append(chunk, 0x00, 0x82)
		textRecs = append(textRecs, chunk)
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
	binary.BigEndian.PutUint32(fdstRec[24:28], uint32(len(rawPlain)))

	skelIdx := uint32(1 + numTextRecs)
	fragIdx := skelIdx + uint32(len(skelRecs))
	fdstIdx := fragIdx + uint32(len(fragRecs))

	const mobiHeaderLen = 248
	rec0 := make([]byte, 16+mobiHeaderLen)
	binary.BigEndian.PutUint16(rec0[0:2], 1) // Uncompressed
	binary.BigEndian.PutUint32(rec0[4:8], uint32(len(rawPlain)))
	binary.BigEndian.PutUint16(rec0[8:10], uint16(numTextRecs))
	binary.BigEndian.PutUint16(rec0[10:12], recordSize)
	copy(rec0[16:20], "MOBI")
	binary.BigEndian.PutUint32(rec0[20:24], mobiHeaderLen)
	binary.BigEndian.PutUint32(rec0[24:28], 2)
	binary.BigEndian.PutUint32(rec0[28:32], 65001)
	binary.BigEndian.PutUint32(rec0[36:40], 8) // KF8
	binary.BigEndian.PutUint32(rec0[108:112], mobiNoIndex)
	binary.BigEndian.PutUint32(rec0[192:196], fdstIdx)
	binary.BigEndian.PutUint32(rec0[196:200], 2)
	binary.BigEndian.PutUint32(rec0[240:244], 0x02) // 1 trailing entry
	binary.BigEndian.PutUint32(rec0[244:248], mobiNoIndex)
	binary.BigEndian.PutUint32(rec0[248:252], fragIdx)
	binary.BigEndian.PutUint32(rec0[252:256], skelIdx)
	binary.BigEndian.PutUint32(rec0[260:264], mobiNoIndex)
	titleBytes := []byte("Large Uncompressed AZW3")
	binary.BigEndian.PutUint32(rec0[84:88], uint32(len(rec0)))
	binary.BigEndian.PutUint32(rec0[88:92], uint32(len(titleBytes)))
	rec0 = append(rec0, titleBytes...)

	records := make([][]byte, 0, 1+numTextRecs+len(skelRecs)+len(fragRecs)+1)
	records = append(records, rec0)
	records = append(records, textRecs...)
	records = append(records, skelRecs...)
	records = append(records, fragRecs...)
	records = append(records, fdstRec)

	filePath := filepath.Join(tb.TempDir(), "large-uncomp.azw3")
	if err := os.WriteFile(filePath, assembleTestPDB("LargeUncompAZW3", records), 0600); err != nil {
		tb.Fatal(err)
	}
	return filePath
}

func assertKF8SectionsRenderEquivalence(
	t *testing.T, bookID string, cold, reused *mobiSections, chapters []int,
) {
	t.Helper()
	if !bytes.Equal(cold.loadKF8Flow(1), reused.loadKF8Flow(1)) {
		t.Fatalf("FDST flow 1 CSS mismatch between cold and reused index")
	}
	for _, idx := range chapters {
		wantPlain, err := cold.sectionPlainHTML(idx)
		if err != nil {
			t.Fatalf("cold sectionPlainHTML(%d): %v", idx, err)
		}
		gotPlain, err := reused.sectionPlainHTML(idx)
		if err != nil {
			t.Fatalf("reused sectionPlainHTML(%d): %v", idx, err)
		}
		if gotPlain != wantPlain {
			t.Fatalf("chapter %d plain HTML mismatch (got %d bytes, want %d bytes)", idx, len(gotPlain), len(wantPlain))
		}

		wantPayload, err := cold.renderSection(bookID, "v1", idx)
		if err != nil {
			t.Fatalf("cold renderSection(%d): %v", idx, err)
		}
		gotPayload, err := reused.renderSection(bookID, "v1", idx)
		if err != nil {
			t.Fatalf("reused renderSection(%d): %v", idx, err)
		}
		if !reflect.DeepEqual(gotPayload, wantPayload) {
			t.Fatalf("chapter %d rendered payload mismatch between cold and reused index", idx)
		}
	}
}

func TestMOBIPagedIndexCodecRoundTripAndEquivalence(t *testing.T) {
	const numChapters = 32
	cases := []struct {
		name         string
		build        func(*testing.T) string
		compression  uint16
		wantHuff     bool
		wantSparseID bool
	}{
		{
			name: "HUFF/CDIC AZW3",
			build: func(t *testing.T) string {
				p, _ := buildLargeTestAZW3HuffCDICFixture(t, numChapters)
				return p
			},
			compression: 17480,
			wantHuff:    true,
		},
		{
			name: "PalmDOC AZW3",
			build: func(t *testing.T) string {
				p, _ := buildLargeTestAZW3Fixture(t, numChapters)
				return p
			},
			compression: 2,
			wantHuff:    false,
		},
		{
			name: "Uncompressed AZW3 with sparse FIDs and trailing flags",
			build: func(t *testing.T) string {
				return buildLargeTestAZW3UncompressedSparseFIDFixture(t, numChapters)
			},
			compression:  1,
			wantHuff:     false,
			wantSparseID: true,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			path := tc.build(t)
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
			cold, err := container.decodeSections()
			if err != nil {
				t.Fatal(err)
			}
			if !cold.isKF8 || cold.paged == nil || cold.rawText != nil {
				t.Fatalf("expected paged KF8 sections, got isKF8=%v paged=%v rawText=%d",
					cold.isKF8, cold.paged != nil, len(cold.rawText))
			}
			if cold.paged.compression != tc.compression {
				t.Fatalf("compression = %d, want %d", cold.paged.compression, tc.compression)
			}

			const contentHash = "sha256-test-content-hash-0123456789abcdef"
			encoded, ok := encodeMOBIPagedIndex(cold.detachPagedSource(), info.Size(), contentHash)
			if !ok {
				t.Fatal("encodeMOBIPagedIndex returned ok=false for valid paged KF8")
			}
			if string(encoded[0:4]) != mobiIndexMagic {
				t.Fatalf("magic = %q, want %q", string(encoded[0:4]), mobiIndexMagic)
			}
			if gotVer := binary.LittleEndian.Uint16(encoded[4:6]); gotVer != mobiIndexFormatVersion {
				t.Fatalf("version = %d, want %d", gotVer, mobiIndexFormatVersion)
			}
			if len(encoded) > mobiIndexMaxFileBytes {
				t.Fatalf("encoded index too large: %d > %d", len(encoded), mobiIndexMaxFileBytes)
			}

			decoded, ok := decodeMOBIPagedIndex(encoded, info.Size(), contentHash)
			if !ok || decoded == nil {
				t.Fatal("decodeMOBIPagedIndex failed for freshly encoded payload")
			}
			if decoded.rawText != nil || decoded.pagedReader != nil || decoded.pagedFileSize != 0 {
				t.Fatal("decoded index must be FD-free with rawText == nil")
			}
			if decoded.kf8CSSMemo == nil {
				t.Fatal("decoded index must initialize kf8CSSMemo")
			}
			if (decoded.paged.huff != nil) != tc.wantHuff {
				t.Fatalf("decoded huff presence = %v, want %v", decoded.paged.huff != nil, tc.wantHuff)
			}
			if tc.wantSparseID {
				if len(decoded.kf8FIDs) == 0 {
					t.Fatal("expected non-empty sparse kf8FIDs after decode")
				}
			} else if decoded.kf8FIDs != nil {
				t.Fatalf("expected nil kf8FIDs when original was nil, got len=%d", len(decoded.kf8FIDs))
			}

			// Verify structural equality on all persisted fields.
			if decoded.encoding != cold.encoding ||
				decoded.paged.pdbStart != cold.paged.pdbStart ||
				decoded.paged.compression != cold.paged.compression ||
				decoded.paged.trailingFlags != cold.paged.trailingFlags ||
				decoded.paged.totalTextBytes != cold.paged.totalTextBytes ||
				!reflect.DeepEqual(decoded.paged.pdbOffsets, cold.paged.pdbOffsets) ||
				!reflect.DeepEqual(decoded.paged.textRecordEnds, cold.paged.textRecordEnds) ||
				!reflect.DeepEqual(decoded.paged.huff, cold.paged.huff) ||
				!reflect.DeepEqual(decoded.kf8FDST, cold.kf8FDST) ||
				!reflect.DeepEqual(decoded.kf8Frags, cold.kf8Frags) ||
				!reflect.DeepEqual(decoded.kf8Secs, cold.kf8Secs) ||
				!reflect.DeepEqual(decoded.kf8FIDs, cold.kf8FIDs) {
				t.Fatal("decoded mobiSections does not match original cold decode")
			}

			// Verify 100% byte-for-byte render equivalence on first, middle, and last chapters.
			coldBound := cold.bindPagedSource(file, info.Size())
			decodedBound := decoded.bindPagedSource(file, info.Size())
			assertKF8SectionsRenderEquivalence(
				t, "codec-book", coldBound, decodedBound,
				[]int{0, numChapters / 2, numChapters - 1},
			)
		})
	}

	t.Run("rejects non-paged KF8 and MOBI6 editions", func(t *testing.T) {
		if _, ok := encodeMOBIPagedIndex(nil, 100, "h"); ok {
			t.Fatal("expected nil sections to be rejected")
		}
		// Small non-paged AZW3
		smallPath := buildTestAZW3(t, nil)
		f, err := os.Open(smallPath)
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		info, _ := f.Stat()
		mb, err := openMOBIContainer(f, info.Size())
		if err != nil {
			t.Fatal(err)
		}
		secs, err := mb.decodeSections()
		if err != nil {
			t.Fatal(err)
		}
		if _, ok := encodeMOBIPagedIndex(secs, info.Size(), "small"); ok {
			t.Fatal("expected non-paged small AZW3 to decline encoding")
		}

		// Large paged MOBI6 (isKF8 == false)
		mobi6Path, _ := buildLargeTestMOBI6Fixture(t, 16)
		mf, err := os.Open(mobi6Path)
		if err != nil {
			t.Fatal(err)
		}
		defer mf.Close()
		minfo, _ := mf.Stat()
		m6, err := openMOBIContainer(mf, minfo.Size())
		if err != nil {
			t.Fatal(err)
		}
		m6Secs, err := m6.decodeSections()
		if err != nil {
			t.Fatal(err)
		}
		if m6Secs.isKF8 || m6Secs.paged == nil {
			t.Fatalf("expected paged MOBI6 fixture, got isKF8=%v paged=%v", m6Secs.isKF8, m6Secs.paged != nil)
		}
		if _, ok := encodeMOBIPagedIndex(m6Secs, minfo.Size(), "mobi6"); ok {
			t.Fatal("expected paged MOBI6 to decline KF8 disk index encoding")
		}
	})
}

func TestMOBIPagedIndexCorruptionAndBoundsRejection(t *testing.T) {
	path, _ := buildLargeTestAZW3HuffCDICFixture(t, 16)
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
	cold, err := container.decodeSections()
	if err != nil {
		t.Fatal(err)
	}

	const hash = "corrupt-test-hash"
	validHuff, ok := encodeMOBIPagedIndex(cold.detachPagedSource(), info.Size(), hash)
	if !ok {
		t.Fatal("encodeMOBIPagedIndex failed")
	}

	// Compute key offsets in validHuff for targeted semantic tampering.
	pdbOff := mobiIndexHeaderSize + len(hash)
	textRecOff := pdbOff + len(cold.paged.pdbOffsets)*4
	huffOff := textRecOff + len(cold.paged.textRecordEnds)*4
	huffMetaOff := huffOff + 256*mobiIndexHuffT1EntryBytes + mobiIndexHuffT2Bytes
	huffDictOff := huffMetaOff + 8
	huffArenaOff := huffDictOff + len(cold.paged.huff.dict)*mobiIndexHuffDictRefBytes
	fdstOff := huffArenaOff + len(cold.paged.huff.arena)
	fragOff := fdstOff + len(cold.kf8FDST)*mobiIndexFDSTEntryBytes
	secOff := fragOff + len(cold.kf8Frags)*mobiIndexFragEntryBytes

	mut := func(fn func(b []byte)) []byte {
		cp := bytes.Clone(validHuff)
		fn(cp)
		return reSealMOBIIndexCRC(cp)
	}

	badCases := []struct {
		name string
		data []byte
	}{
		{"nil", nil},
		{"empty", []byte{}},
		{"too short", validHuff[:mobiIndexHeaderSize]},
		{"truncated mid-payload", validHuff[:len(validHuff)/2]},
		{"truncated 1 byte", validHuff[:len(validHuff)-1]},
		{"trailing garbage raw", append(bytes.Clone(validHuff), 0xAB)},
		{"trailing garbage resealed", func() []byte {
			withGarbage := append(bytes.Clone(validHuff[:len(validHuff)-mobiIndexCRCSize]), 0x00, 0x00, 0x00, 0x00, 0x00)
			return reSealMOBIIndexCRC(withGarbage)
		}()},
		{"bit flip in header without reseal", func() []byte {
			cp := bytes.Clone(validHuff)
			cp[16] ^= 0x01
			return cp
		}()},
		{"bit flip in middle without reseal", func() []byte {
			cp := bytes.Clone(validHuff)
			cp[len(cp)/2] ^= 0x80
			return cp
		}()},
		{"bit flip in CRC", func() []byte {
			cp := bytes.Clone(validHuff)
			cp[len(cp)-1] ^= 0x01
			return cp
		}()},
		{"wrong magic", mut(func(b []byte) { copy(b[0:4], "ZRMX") })},
		{"wrong version 0", mut(func(b []byte) { binary.LittleEndian.PutUint16(b[4:6], 0) })},
		{"wrong version 2", mut(func(b []byte) { binary.LittleEndian.PutUint16(b[4:6], 2) })},
		{"unknown flag bit", mut(func(b []byte) { binary.LittleEndian.PutUint16(b[6:8], mobiIndexFlagHasHuff|0x0002) })},
		{"fileSize mismatch", mut(func(b []byte) { binary.LittleEndian.PutUint64(b[8:16], uint64(info.Size()+1)) })},
		{"negative fileSize", mut(func(b []byte) { binary.LittleEndian.PutUint64(b[8:16], ^uint64(0)) })},
		{"unsupported compression", mut(func(b []byte) { binary.LittleEndian.PutUint16(b[24:26], 99) })},
		{"hasHuff flag mismatch", mut(func(b []byte) { binary.LittleEndian.PutUint16(b[6:8], 0) })},
		{"contentHash mismatch", mut(func(b []byte) { b[mobiIndexHeaderSize] ^= 0x01 })},
		{"pdbStart out of bounds", mut(func(b []byte) {
			binary.LittleEndian.PutUint32(b[20:24], uint32(len(cold.paged.pdbOffsets)))
		})},
		{"pdbOffsets non-monotonic", mut(func(b []byte) {
			binary.LittleEndian.PutUint32(b[pdbOff+4:pdbOff+8], 0)
		})},
		{"pdbOffsets exceeds fileSize", mut(func(b []byte) {
			last := pdbOff + (len(cold.paged.pdbOffsets)-1)*4
			binary.LittleEndian.PutUint32(b[last:last+4], uint32(info.Size()+10))
		})},
		{"textRecordEnds non-monotonic", mut(func(b []byte) {
			binary.LittleEndian.PutUint32(b[textRecOff+4:textRecOff+8], 0)
		})},
		{"textRecordEnds last != totalTextBytes", mut(func(b []byte) {
			last := textRecOff + (len(cold.paged.textRecordEnds)-1)*4
			binary.LittleEndian.PutUint32(b[last:last+4], uint32(cold.paged.totalTextBytes-1))
		})},
		{"huff table1 invalid bool byte", mut(func(b []byte) {
			b[huffOff] = 2
		})},
		{"huff table1 codeLen > 32", mut(func(b []byte) {
			binary.LittleEndian.PutUint32(b[huffOff+1:huffOff+5], 33)
		})},
		{"huff dict invalid bool byte", mut(func(b []byte) {
			b[huffDictOff+8] = 2
		})},
		{"huff dict out-of-bounds arena", mut(func(b []byte) {
			binary.LittleEndian.PutUint32(b[huffDictOff:huffDictOff+4], uint32(len(cold.paged.huff.arena)))
			binary.LittleEndian.PutUint32(b[huffDictOff+4:huffDictOff+8], 1)
		})},
		{"huff dict uint32 overflow arena", mut(func(b []byte) {
			binary.LittleEndian.PutUint32(b[huffDictOff:huffDictOff+4], 0xFFFFFFFF)
			binary.LittleEndian.PutUint32(b[huffDictOff+4:huffDictOff+8], 2)
		})},
		{"fdst negative start", mut(func(b []byte) {
			binary.LittleEndian.PutUint32(b[fdstOff:fdstOff+4], 0xFFFFFFFF)
		})},
		{"fdst inverted end < start", mut(func(b []byte) {
			binary.LittleEndian.PutUint32(b[fdstOff:fdstOff+4], 100)
			binary.LittleEndian.PutUint32(b[fdstOff+4:fdstOff+8], 50)
		})},
		{"fdst end > totalTextBytes", mut(func(b []byte) {
			binary.LittleEndian.PutUint32(b[fdstOff+4:fdstOff+8], uint32(cold.paged.totalTextBytes+1))
		})},
		{"frag negative insertOffset", mut(func(b []byte) {
			binary.LittleEndian.PutUint32(b[fragOff:fragOff+4], 0xFFFFFFFF)
		})},
		{"frag negative section", mut(func(b []byte) {
			binary.LittleEndian.PutUint32(b[fragOff+4:fragOff+8], 0xFFFFFFFF)
		})},
		{"frag out-of-range section", mut(func(b []byte) {
			binary.LittleEndian.PutUint32(b[fragOff+4:fragOff+8], uint32(len(cold.kf8Secs)))
		})},
		{"frag negative offset", mut(func(b []byte) {
			binary.LittleEndian.PutUint32(b[fragOff+8:fragOff+12], 0xFFFFFFFF)
		})},
		{"frag negative length", mut(func(b []byte) {
			binary.LittleEndian.PutUint32(b[fragOff+12:fragOff+16], 0xFFFFFFFF)
		})},
		{"sec negative offset", mut(func(b []byte) {
			binary.LittleEndian.PutUint32(b[secOff:secOff+4], 0xFFFFFFFF)
		})},
		{"sec negative length", mut(func(b []byte) {
			binary.LittleEndian.PutUint32(b[secOff+4:secOff+8], 0xFFFFFFFF)
		})},
		{"sec invalid firstFrag", mut(func(b []byte) {
			binary.LittleEndian.PutUint32(b[secOff+8:secOff+12], 1)
		})},
		{"sec endFrag < firstFrag", mut(func(b []byte) {
			binary.LittleEndian.PutUint32(b[secOff+12:secOff+16], 0xFFFFFFFF)
		})},
		{"sec negative size", mut(func(b []byte) {
			binary.LittleEndian.PutUint64(b[secOff+16:secOff+24], ^uint64(0))
		})},
	}

	for _, tc := range badCases {
		t.Run(tc.name, func(t *testing.T) {
			if got, ok := decodeMOBIPagedIndex(tc.data, info.Size(), hash); ok || got != nil {
				t.Fatalf("expected decodeMOBIPagedIndex to reject %q, but succeeded", tc.name)
			}
		})
	}

	// Sparse FID corruption checks (negative fid, out-of-bounds ordinal, unsorted fids).
	t.Run("sparse FID validation", func(t *testing.T) {
		uPath := buildLargeTestAZW3UncompressedSparseFIDFixture(t, 16)
		uf, err := os.Open(uPath)
		if err != nil {
			t.Fatal(err)
		}
		defer uf.Close()
		uinfo, _ := uf.Stat()
		uc, err := openMOBIContainer(uf, uinfo.Size())
		if err != nil {
			t.Fatal(err)
		}
		usecs, err := uc.decodeSections()
		if err != nil {
			t.Fatal(err)
		}
		raw, ok := encodeMOBIPagedIndex(usecs.detachPagedSource(), uinfo.Size(), hash)
		if !ok {
			t.Fatal("encode uncompressed sparse FID failed")
		}
		fidOff := len(raw) - mobiIndexCRCSize - len(usecs.kf8FIDs)*mobiIndexFIDEntryBytes

		// Unsorted FIDs
		unsorted := bytes.Clone(raw)
		binary.LittleEndian.PutUint32(unsorted[fidOff:fidOff+4], 99999)
		if _, ok := decodeMOBIPagedIndex(reSealMOBIIndexCRC(unsorted), uinfo.Size(), hash); ok {
			t.Fatal("expected unsorted kf8FIDs to be rejected")
		}
		// Negative FID
		negFID := bytes.Clone(raw)
		binary.LittleEndian.PutUint32(negFID[fidOff:fidOff+4], 0xFFFFFFFF)
		if _, ok := decodeMOBIPagedIndex(reSealMOBIIndexCRC(negFID), uinfo.Size(), hash); ok {
			t.Fatal("expected negative fid to be rejected")
		}
		// Out-of-range ordinal
		badOrd := bytes.Clone(raw)
		binary.LittleEndian.PutUint32(badOrd[fidOff+4:fidOff+8], uint32(len(usecs.kf8Frags)))
		if _, ok := decodeMOBIPagedIndex(reSealMOBIIndexCRC(badOrd), uinfo.Size(), hash); ok {
			t.Fatal("expected out-of-range ordinal to be rejected")
		}
	})

	// Backing-bytes budget rejection: file size <= 16 MiB, but decoded RAM footprint > 16 MiB.
	t.Run("backingBytes over maxMemoizedMOBIBytes rejected before allocation", func(t *testing.T) {
		// 180,000 kf8Frags (16B disk = 2.88 MB) + 180,000 kf8Secs (24B disk = 4.32 MB) +
		// 180,000 kf8FIDs (8B disk = 1.44 MB) = 8.64 MB on disk, but
		// 180,000*(32+40+16) = 15.84 MB + arena/fdst -> easily > 16 MiB in RAM.
		if _, ok := estimateMOBIPagedBackingBytes(100, 10, 0, 200_000, 200_000, 200_000, false, 0, 0); ok {
			t.Fatal("expected >16 MiB estimated backing bytes to be rejected")
		}
	})

	// Oversized raw file (> maxMemoizedMOBIBytes) rejected immediately.
	t.Run("file larger than maxMemoizedMOBIBytes rejected", func(t *testing.T) {
		oversized := make([]byte, mobiIndexMaxFileBytes+1)
		copy(oversized[0:4], mobiIndexMagic)
		binary.LittleEndian.PutUint16(oversized[4:6], mobiIndexFormatVersion)
		if _, ok := decodeMOBIPagedIndex(oversized, info.Size(), hash); ok {
			t.Fatal("expected oversized payload to be rejected")
		}
	})
}

func TestLargeAZW3DiskIndexRestartReuseAndCorruptionFallback(t *testing.T) {
	const numChapters = 32
	fixtures := []struct {
		name  string
		build func(*testing.T) string
	}{
		{
			name: "HUFF/CDIC AZW3",
			build: func(t *testing.T) string {
				p, _ := buildLargeTestAZW3HuffCDICFixture(t, numChapters)
				return p
			},
		},
		{
			name: "PalmDOC AZW3",
			build: func(t *testing.T) string {
				p, _ := buildLargeTestAZW3Fixture(t, numChapters)
				return p
			},
		},
	}

	for _, fx := range fixtures {
		t.Run(fx.name, func(t *testing.T) {
			path := fx.build(t)
			cacheDir := t.TempDir()
			cache := newDiskCache(cacheDir, 64<<20)
			defer cache.Close()

			book := &models.Book{
				ID:          "disk-azw3-" + strings.ReplaceAll(strings.ToLower(fx.name), "/", "-"),
				Format:      "azw3",
				ContentHash: "disk-index-hash-" + fx.name,
			}

			file1, err := os.Open(path)
			if err != nil {
				t.Fatal(err)
			}
			info1, err := file1.Stat()
			if err != nil {
				file1.Close()
				t.Fatal(err)
			}
			cacheKey := bookCacheKey(book.ID, book.ContentHash, info1.Size(), info1.ModTime())
			indexPath := filepath.Join(cacheDir, cacheKey, mobiIndexFilename)

			// 1. Cold open: misses disk, decodes full book, persists mobi-index.bin.
			var memo1 mobiSectionMemo
			cold, err := memo1.readWithCache(cache, cacheKey, book, file1, info1)
			if err != nil {
				file1.Close()
				t.Fatalf("cold readWithCache: %v", err)
			}
			if memo1.diskIndexMisses.Load() != 1 || memo1.diskIndexHits.Load() != 0 || memo1.diskIndexCorrupt.Load() != 0 {
				file1.Close()
				t.Fatalf("unexpected cold counters: hits=%d misses=%d corrupt=%d",
					memo1.diskIndexHits.Load(), memo1.diskIndexMisses.Load(), memo1.diskIndexCorrupt.Load())
			}

			// Capture reference rendered payloads for first, middle, and last chapters.
			checkChapters := []int{0, numChapters / 2, numChapters - 1}
			refPayloads := make(map[int]*SectionCachePayload, len(checkChapters))
			refPlain := make(map[int]string, len(checkChapters))
			for _, idx := range checkChapters {
				refPlain[idx], err = cold.sectionPlainHTML(idx)
				if err != nil {
					file1.Close()
					t.Fatalf("cold sectionPlainHTML(%d): %v", idx, err)
				}
				refPayloads[idx], err = cold.renderSection(book.ID, "v1", idx)
				if err != nil {
					file1.Close()
					t.Fatalf("cold renderSection(%d): %v", idx, err)
				}
			}
			if err := file1.Close(); err != nil {
				t.Fatal(err)
			}

			validDiskBytes, err := os.ReadFile(indexPath)
			if err != nil {
				t.Fatalf("expected persisted %s on disk: %v", mobiIndexFilename, err)
			}
			if _, ok := decodeMOBIPagedIndex(validDiskBytes, info1.Size(), book.ContentHash); !ok {
				t.Fatalf("persisted %s failed standalone decode validation", mobiIndexFilename)
			}

			// 2. Simulated process restart: fresh memo + fresh diskCache + fresh *os.File.
			cache2 := newDiskCache(cacheDir, 64<<20)
			defer cache2.Close()
			file2, err := os.Open(path)
			if err != nil {
				t.Fatal(err)
			}
			defer file2.Close()
			info2, err := file2.Stat()
			if err != nil {
				t.Fatal(err)
			}

			var memo2 mobiSectionMemo
			reused, err := memo2.readWithCache(cache2, cacheKey, book, file2, info2)
			if err != nil {
				t.Fatalf("restart readWithCache: %v", err)
			}
			if memo2.diskIndexHits.Load() != 1 || memo2.diskIndexMisses.Load() != 0 || memo2.diskIndexCorrupt.Load() != 0 {
				t.Fatalf("unexpected restart counters: hits=%d misses=%d corrupt=%d",
					memo2.diskIndexHits.Load(), memo2.diskIndexMisses.Load(), memo2.diskIndexCorrupt.Load())
			}
			for _, idx := range checkChapters {
				gotPlain, err := reused.sectionPlainHTML(idx)
				if err != nil {
					t.Fatalf("reused sectionPlainHTML(%d): %v", idx, err)
				}
				if gotPlain != refPlain[idx] {
					t.Fatalf("restart chapter %d plain HTML mismatch", idx)
				}
				gotPayload, err := reused.renderSection(book.ID, "v1", idx)
				if err != nil {
					t.Fatalf("reused renderSection(%d): %v", idx, err)
				}
				if !reflect.DeepEqual(gotPayload, refPayloads[idx]) {
					t.Fatalf("restart chapter %d rendered payload mismatch", idx)
				}
			}

			// Prove loadWithCache skips decode() completely on disk hit.
			var memoSkip mobiSectionMemo
			if _, err := memoSkip.loadWithCache(cache2, cacheKey, book, info2, func() (*mobiSections, error) {
				return nil, fmt.Errorf("decode should not be invoked when disk index hits")
			}); err != nil {
				t.Fatalf("loadWithCache should have bypassed decode on disk hit: %v", err)
			}
			if memoSkip.diskIndexHits.Load() != 1 {
				t.Fatalf("expected 1 disk hit on memoSkip, got %d", memoSkip.diskIndexHits.Load())
			}

			// 3. Concurrent restart reads under -race coalesce to a single disk read.
			var memoConc mobiSectionMemo
			var wg sync.WaitGroup
			for range 8 {
				wg.Add(1)
				go func() {
					defer wg.Done()
					f, openErr := os.Open(path)
					if openErr != nil {
						t.Errorf("open: %v", openErr)
						return
					}
					defer f.Close()
					st, _ := f.Stat()
					s, rErr := memoConc.readWithCache(cache2, cacheKey, book, f, st)
					if rErr != nil {
						t.Errorf("concurrent readWithCache: %v", rErr)
						return
					}
					p, pErr := s.renderSection(book.ID, "v1", numChapters-1)
					if pErr != nil || !reflect.DeepEqual(p, refPayloads[numChapters-1]) {
						t.Errorf("concurrent render mismatch: err=%v", pErr)
					}
				}()
			}
			wg.Wait()
			if memoConc.diskIndexHits.Load() != 1 {
				t.Fatalf("expected concurrent reads to coalesce to 1 disk hit, got %d", memoConc.diskIndexHits.Load())
			}

			// 4. Corruption fallback & automatic self-healing rewrite.
			corruptVariants := []struct {
				name          string
				makeBytes     func([]byte) []byte
				expectCorrupt int64
			}{
				{
					name:          "empty 0-byte truncation",
					makeBytes:     func([]byte) []byte { return []byte{} },
					expectCorrupt: 0, // diskCache rejects 0-byte files before valid()
				},
				{
					name:          "half truncation",
					makeBytes:     func(b []byte) []byte { return bytes.Clone(b[:len(b)/2]) },
					expectCorrupt: 1,
				},
				{
					name: "middle bit flip (CRC failure)",
					makeBytes: func(b []byte) []byte {
						cp := bytes.Clone(b)
						cp[len(cp)/2] ^= 0x55
						return cp
					},
					expectCorrupt: 1,
				},
				{
					name: "wrong magic",
					makeBytes: func(b []byte) []byte {
						cp := bytes.Clone(b)
						copy(cp[0:4], "BAD!")
						return reSealMOBIIndexCRC(cp)
					},
					expectCorrupt: 1,
				},
				{
					name: "wrong version",
					makeBytes: func(b []byte) []byte {
						cp := bytes.Clone(b)
						binary.LittleEndian.PutUint16(cp[4:6], 99)
						return reSealMOBIIndexCRC(cp)
					},
					expectCorrupt: 1,
				},
				{
					name: "fileSize mismatch",
					makeBytes: func(b []byte) []byte {
						cp := bytes.Clone(b)
						binary.LittleEndian.PutUint64(cp[8:16], uint64(info1.Size()+123))
						return reSealMOBIIndexCRC(cp)
					},
					expectCorrupt: 1,
				},
				{
					name: "contentHash mismatch",
					makeBytes: func(b []byte) []byte {
						cp := bytes.Clone(b)
						cp[mobiIndexHeaderSize] ^= 0x01
						return reSealMOBIIndexCRC(cp)
					},
					expectCorrupt: 1,
				},
				{
					name: "negative kf8Secs offset",
					makeBytes: func(b []byte) []byte {
						cp := bytes.Clone(b)
						secStart := len(cp) - mobiIndexCRCSize - len(cold.kf8FIDs)*mobiIndexFIDEntryBytes - len(cold.kf8Secs)*mobiIndexSecEntryBytes
						binary.LittleEndian.PutUint32(cp[secStart:secStart+4], 0xFFFFFFFF)
						return reSealMOBIIndexCRC(cp)
					},
					expectCorrupt: 1,
				},
				{
					name: "negative kf8Frags offset",
					makeBytes: func(b []byte) []byte {
						cp := bytes.Clone(b)
						fragStart := len(cp) - mobiIndexCRCSize -
							len(cold.kf8FIDs)*mobiIndexFIDEntryBytes -
							len(cold.kf8Secs)*mobiIndexSecEntryBytes -
							len(cold.kf8Frags)*mobiIndexFragEntryBytes
						binary.LittleEndian.PutUint32(cp[fragStart+8:fragStart+12], 0xFFFFFFFF)
						return reSealMOBIIndexCRC(cp)
					},
					expectCorrupt: 1,
				},
			}
			if cold.paged.huff != nil {
				corruptVariants = append(corruptVariants, struct {
					name          string
					makeBytes     func([]byte) []byte
					expectCorrupt int64
				}{
					name: "out-of-bounds huff arena ref",
					makeBytes: func(b []byte) []byte {
						cp := bytes.Clone(b)
						dictStart := mobiIndexHeaderSize + len(book.ContentHash) +
							len(cold.paged.pdbOffsets)*4 +
							len(cold.paged.textRecordEnds)*4 +
							mobiIndexHuffFixedBytes
						binary.LittleEndian.PutUint32(cp[dictStart:dictStart+4], uint32(len(cold.paged.huff.arena)))
						binary.LittleEndian.PutUint32(cp[dictStart+4:dictStart+8], 4)
						return reSealMOBIIndexCRC(cp)
					},
					expectCorrupt: 1,
				})
			}

			for _, cv := range corruptVariants {
				t.Run("fallback/"+cv.name, func(t *testing.T) {
					badBytes := cv.makeBytes(validDiskBytes)
					if err := os.WriteFile(indexPath, badBytes, 0600); err != nil {
						t.Fatal(err)
					}

					var memoRecover mobiSectionMemo
					recovered, err := memoRecover.readWithCache(cache2, cacheKey, book, file2, info2)
					if err != nil {
						t.Fatalf("expected graceful fallback on %s, got err=%v", cv.name, err)
					}
					if memoRecover.diskIndexHits.Load() != 0 {
						t.Fatalf("expected 0 disk hits on corrupt %s, got %d", cv.name, memoRecover.diskIndexHits.Load())
					}
					if memoRecover.diskIndexCorrupt.Load() != cv.expectCorrupt {
						t.Fatalf("diskIndexCorrupt = %d, want %d for %s",
							memoRecover.diskIndexCorrupt.Load(), cv.expectCorrupt, cv.name)
					}
					for _, idx := range checkChapters {
						gotPayload, err := recovered.renderSection(book.ID, "v1", idx)
						if err != nil {
							t.Fatalf("recovered renderSection(%d): %v", idx, err)
						}
						if !reflect.DeepEqual(gotPayload, refPayloads[idx]) {
							t.Fatalf("recovered chapter %d payload mismatch after %s", idx, cv.name)
						}
					}

					// Verify mobi-index.bin was automatically repaired on disk.
					var memoHealed mobiSectionMemo
					if _, err := memoHealed.readWithCache(cache2, cacheKey, book, file2, info2); err != nil {
						t.Fatalf("post-heal readWithCache: %v", err)
					}
					if memoHealed.diskIndexHits.Load() != 1 || memoHealed.diskIndexCorrupt.Load() != 0 {
						t.Fatalf("expected repaired disk index to hit cleanly, got hits=%d corrupt=%d misses=%d",
							memoHealed.diskIndexHits.Load(), memoHealed.diskIndexCorrupt.Load(), memoHealed.diskIndexMisses.Load())
					}
				})
			}
		})
	}

	// Non-eligible formats (small AZW3 and large MOBI6) must not write mobi-index.bin.
	t.Run("non-eligible books do not persist mobi-index.bin", func(t *testing.T) {
		cacheDir := t.TempDir()
		cache := newDiskCache(cacheDir, 64<<20)
		defer cache.Close()

		smallAZW3 := buildTestAZW3(t, nil)
		largeMOBI6, _ := buildLargeTestMOBI6Fixture(t, 16)
		for _, tc := range []struct {
			id, format, path string
		}{
			{"small-azw3", "azw3", smallAZW3},
			{"large-mobi6", "mobi", largeMOBI6},
		} {
			f, err := os.Open(tc.path)
			if err != nil {
				t.Fatal(err)
			}
			info, _ := f.Stat()
			book := &models.Book{ID: tc.id, Format: tc.format, ContentHash: tc.id + "-hash"}
			key := bookCacheKey(book.ID, book.ContentHash, info.Size(), info.ModTime())
			var memo mobiSectionMemo
			if _, err := memo.readWithCache(cache, key, book, f, info); err != nil {
				f.Close()
				t.Fatalf("readWithCache %s: %v", tc.id, err)
			}
			f.Close()
			if _, err := os.Stat(filepath.Join(cacheDir, key, mobiIndexFilename)); !os.IsNotExist(err) {
				t.Fatalf("expected no %s persisted for %s, stat err=%v", mobiIndexFilename, tc.id, err)
			}
		}
	})
}

func TestMOBIPagedIndexOversizedFileRejectedBeforeAllocation(t *testing.T) {
	const numChapters = 16
	path, _ := buildLargeTestAZW3Fixture(t, numChapters)
	book := &models.Book{
		ID:          "oversized-mobi-index-book",
		Format:      "azw3",
		ContentHash: "oversized-mobi-index-hash",
	}

	file, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		t.Fatal(err)
	}

	cacheDir := t.TempDir()
	cache := newDiskCache(cacheDir, 64<<20) // 64 MiB > 16 MiB mobi-index.bin limit
	cache.Close()                           // deterministic: no background goroutines skewing MemStats
	cacheKey := bookCacheKey(book.ID, book.ContentHash, info.Size(), info.ModTime())
	indexPath := filepath.Join(cacheDir, cacheKey, mobiIndexFilename)

	// Warm valid mobi-index.bin and capture reference payload.
	var warmMemo mobiSectionMemo
	cold, err := warmMemo.readWithCache(cache, cacheKey, book, file, info)
	if err != nil {
		t.Fatalf("warm readWithCache: %v", err)
	}
	refPayload, err := cold.renderSection(book.ID, "v1", numChapters-1)
	if err != nil {
		t.Fatalf("cold renderSection: %v", err)
	}

	for _, fakeSize := range []int64{maxMemoizedMOBIBytes + 4096, 32 << 20} {
		t.Run(fmt.Sprintf("size_%d", fakeSize), func(t *testing.T) {
			f, err := os.OpenFile(indexPath, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0600)
			if err != nil {
				t.Fatal(err)
			}
			if err := f.Truncate(fakeSize); err != nil {
				f.Close()
				t.Fatal(err)
			}
			if err := f.Close(); err != nil {
				t.Fatal(err)
			}

			// 1. Direct diskCache.readEntry path must reject BEFORE allocating fakeSize bytes.
			const calls = 5
			validCalled := false
			runtime.GC()
			var before, after runtime.MemStats
			runtime.ReadMemStats(&before)
			for range calls {
				if _, ok := cache.readEntry(cacheKey, mobiIndexFilename, true, func(raw []byte) bool {
					validCalled = true
					_, valid := decodeMOBIPagedIndex(raw, info.Size(), book.ContentHash)
					return valid
				}); ok {
					t.Fatal("expected readEntry to reject oversized mobi-index.bin")
				}
			}
			runtime.ReadMemStats(&after)
			allocPerCall := (after.TotalAlloc - before.TotalAlloc) / calls
			if validCalled {
				t.Fatalf("readEntry allocated and invoked validator for %d-byte mobi-index.bin (alloc/call=%d bytes)",
					fakeSize, allocPerCall)
			}
			if allocPerCall >= 64*1024 {
				t.Fatalf("readEntry allocated %d bytes/call for %d-byte mobi-index.bin, want < 65536",
					allocPerCall, fakeSize)
			}
			t.Logf("rejected %d-byte mobi-index.bin before allocation: alloc/call=%d bytes", fakeSize, allocPerCall)

			// 2. mobiSectionMemo.readWithCache must fall back cleanly and overwrite with compact valid index.
			var memo mobiSectionMemo
			recovered, err := memo.readWithCache(cache, cacheKey, book, file, info)
			if err != nil {
				t.Fatalf("readWithCache fallback failed: %v", err)
			}
			if memo.diskIndexHits.Load() != 0 || memo.diskIndexCorrupt.Load() != 0 || memo.diskIndexMisses.Load() != 1 {
				t.Fatalf("expected pre-alloc miss without corrupt callback, got hits=%d misses=%d corrupt=%d",
					memo.diskIndexHits.Load(), memo.diskIndexMisses.Load(), memo.diskIndexCorrupt.Load())
			}
			gotPayload, err := recovered.renderSection(book.ID, "v1", numChapters-1)
			if err != nil {
				t.Fatalf("recovered renderSection: %v", err)
			}
			if !reflect.DeepEqual(gotPayload, refPayload) {
				t.Fatal("recovered payload mismatch after oversized mobi-index.bin fallback")
			}

			repairedStat, err := os.Stat(indexPath)
			if err != nil {
				t.Fatalf("repaired mobi-index.bin missing: %v", err)
			}
			if repairedStat.Size() <= 0 || repairedStat.Size() > maxMemoizedMOBIBytes || repairedStat.Size() >= fakeSize {
				t.Fatalf("expected compact repaired mobi-index.bin, got size=%d", repairedStat.Size())
			}

			var memoHealed mobiSectionMemo
			if _, err := memoHealed.readWithCache(cache, cacheKey, book, file, info); err != nil {
				t.Fatalf("post-heal readWithCache: %v", err)
			}
			if memoHealed.diskIndexHits.Load() != 1 {
				t.Fatalf("expected healed mobi-index.bin to hit, got hits=%d", memoHealed.diskIndexHits.Load())
			}
		})
	}
}

func BenchmarkLargeAZW3ReopenColdVsDiskIndex(b *testing.B) {
	const numChapters = 64
	path, _ := buildLargeTestAZW3HuffCDICFixture(b, numChapters)
	book := &models.Book{
		ID:          "bench-large-huff-azw3",
		Format:      "azw3",
		ContentHash: "bench-large-huff-azw3-hash",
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

	cacheDir := b.TempDir()
	cache := newDiskCache(cacheDir, 64<<20)
	defer cache.Close()
	cacheKey := bookCacheKey(book.ID, book.ContentHash, info.Size(), info.ModTime())

	// Warm mobi-index.bin on disk before benchmarking disk-index reopen.
	var warmMemo mobiSectionMemo
	if _, err := warmMemo.readWithCache(cache, cacheKey, book, file, info); err != nil {
		b.Fatalf("warm readWithCache: %v", err)
	}
	indexPath := filepath.Join(cacheDir, cacheKey, mobiIndexFilename)
	indexStat, err := os.Stat(indexPath)
	if err != nil {
		b.Fatalf("warm mobi-index.bin missing: %v", err)
	}
	b.Logf("fixture=%d bytes, mobi-index.bin=%d bytes", info.Size(), indexStat.Size())

	b.Run("ColdDecode", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for range b.N {
			var memo mobiSectionMemo
			secs, err := memo.read(book, file, info)
			if err != nil || secs == nil || secs.paged == nil {
				b.Fatalf("cold read failed: err=%v", err)
			}
		}
	})

	b.Run("DiskIndexReopen", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for range b.N {
			var memo mobiSectionMemo
			secs, err := memo.readWithCache(cache, cacheKey, book, file, info)
			if err != nil || secs == nil || secs.paged == nil {
				b.Fatalf("disk index reopen failed: err=%v", err)
			}
			if memo.diskIndexHits.Load() != 1 {
				b.Fatalf("expected disk index hit, got hits=%d misses=%d corrupt=%d",
					memo.diskIndexHits.Load(), memo.diskIndexMisses.Load(), memo.diskIndexCorrupt.Load())
			}
		}
	})
}
