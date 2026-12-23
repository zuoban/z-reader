package bookrender

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"html"
	"io"
	"math"
	"math/bits"
	"net/url"
	"os"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"

	xhtml "golang.org/x/net/html"

	"z-reader/backend/internal/mobiparse"
)

const (
	mobiNoIndex              = 0xFFFFFFFF
	mobiMaxTextBytes         = 128 * 1024 * 1024
	mobiMaxRecordPlainBytes  = 4 * 1024 * 1024
	mobiMaxDictExpandedBytes = 16 * 1024 * 1024
	mobiMaxDictEntries       = 1 << 20
	mobiMaxINDXEntries       = 200_000
	mobiMaxINDXTagValues     = 2_000_000
	mobiMaxTOCDepth          = 16
)

var (
	mobiRecindexTagRe   = regexp.MustCompile(`(?i)(<img\b[^>]*?)\brecindex\s*=\s*['"]?(\d+)['"]?([^>]*>)`)
	mobiFileposAnchorRe = regexp.MustCompile(`(?i)(<a\b[^>]*?)\bfilepos\s*=\s*['"]?(\d+)['"]?([^>]*>)`)
	kindleResourceRe    = regexp.MustCompile(`kindle:(flow|embed):([0-9A-Za-z]+)(?:\?mime=([a-zA-Z0-9.+/-]+))?`)
	kindlePosRe         = regexp.MustCompile(`kindle:pos:fid:([0-9A-Za-z]+):off:([0-9A-Za-z]+)`)
	kf8FragAttrRe       = regexp.MustCompile(`(?i)\s(id|name|aid)\s*=\s*['"]([^'"]+)['"]`)
)

type pdbReader struct {
	r        io.ReaderAt
	fileSize int64
	name     string
	offsets  []int64
}

func openPDB(r io.ReaderAt, size int64) (*pdbReader, error) {
	header, err := mobiparse.ReadPalmDBHeader(r, size)
	if err != nil {
		return nil, err
	}
	if header.Magic != "BOOKMOBI" && header.Magic != "TEXtREAd" {
		return nil, fmt.Errorf("unsupported PalmDB magic %q", header.Magic)
	}
	offsets, err := header.ReadRecordOffsets(r, size)
	if err != nil {
		return nil, err
	}
	return &pdbReader{
		r:        r,
		fileSize: size,
		name:     header.Name,
		offsets:  offsets,
	}, nil
}

func (p *pdbReader) loadRecord(index int) ([]byte, error) {
	if index < 0 || index >= len(p.offsets) {
		return nil, fmt.Errorf("PalmDB record %d out of bounds", index)
	}
	start := p.offsets[index]
	end := p.fileSize
	if index+1 < len(p.offsets) {
		end = p.offsets[index+1]
	}
	if start < 0 || end < start || end > p.fileSize {
		return nil, fmt.Errorf("PalmDB record %d invalid range", index)
	}
	length := end - start
	if length > maxResourceBytes {
		return nil, fmt.Errorf("PalmDB record %d exceeds size limit", index)
	}
	if length == 0 {
		return []byte{}, nil
	}
	return mobiparse.ReadExactAt(p.r, start, int(length))
}

type mobiHeaders struct {
	compression    uint16
	textLength     uint32
	numTextRecords uint16
	encryption     uint16

	headerLen     uint32
	encoding      uint32
	version       uint32
	fullName      string
	resourceStart uint32
	huffcdic      uint32
	numHuffcdic   uint32
	trailingFlags uint32
	indx          uint32

	// KF8 fields
	fdst    uint32
	numFdst uint32
	frag    uint32
	skel    uint32
	guide   uint32

	// EXTH fields
	exthTitle    string
	exthAuthors  []string
	exthLanguage string
	exthDir      string
	kf8Boundary  uint32
}

func parseMOBIHeaders(rec []byte) (*mobiHeaders, error) {
	if len(rec) < 24 {
		return nil, fmt.Errorf("MOBI record too short")
	}
	h := &mobiHeaders{
		compression:    binary.BigEndian.Uint16(rec[0:2]),
		textLength:     binary.BigEndian.Uint32(rec[4:8]),
		numTextRecords: binary.BigEndian.Uint16(rec[8:10]),
		encryption:     binary.BigEndian.Uint16(rec[12:14]),
		resourceStart:  mobiNoIndex,
		huffcdic:       mobiNoIndex,
		indx:           mobiNoIndex,
		fdst:           mobiNoIndex,
		frag:           mobiNoIndex,
		skel:           mobiNoIndex,
		guide:          mobiNoIndex,
		kf8Boundary:    mobiNoIndex,
		encoding:       1252,
	}
	if string(rec[16:20]) != "MOBI" {
		return nil, fmt.Errorf("missing MOBI header")
	}
	h.headerLen = binary.BigEndian.Uint32(rec[20:24])
	if len(rec) >= 32 {
		h.encoding = binary.BigEndian.Uint32(rec[28:32])
	}
	if len(rec) >= 40 {
		h.version = binary.BigEndian.Uint32(rec[36:40])
	}
	if len(rec) >= 92 && h.headerLen >= 76 {
		off := uint64(binary.BigEndian.Uint32(rec[84:88]))
		ln := uint64(binary.BigEndian.Uint32(rec[88:92]))
		if ln > 0 && off <= uint64(len(rec)) && ln <= uint64(len(rec))-off {
			h.fullName = mobiparse.DecodeText(rec[off:off+ln], h.encoding)
		}
	}
	if len(rec) >= 112 && h.headerLen >= 96 {
		h.resourceStart = binary.BigEndian.Uint32(rec[108:112])
	}
	if len(rec) >= 120 && h.headerLen >= 104 {
		h.huffcdic = binary.BigEndian.Uint32(rec[112:116])
		h.numHuffcdic = binary.BigEndian.Uint32(rec[116:120])
	}
	if len(rec) >= 244 && h.headerLen >= 228 {
		h.trailingFlags = binary.BigEndian.Uint32(rec[240:244])
	}
	if len(rec) >= 248 && h.headerLen >= 232 {
		h.indx = binary.BigEndian.Uint32(rec[244:248])
	}
	if h.version >= 8 {
		if len(rec) >= 200 {
			h.fdst = binary.BigEndian.Uint32(rec[192:196])
			h.numFdst = binary.BigEndian.Uint32(rec[196:200])
		}
		if len(rec) >= 256 {
			h.frag = binary.BigEndian.Uint32(rec[248:252])
			h.skel = binary.BigEndian.Uint32(rec[252:256])
		}
		if len(rec) >= 264 {
			h.guide = binary.BigEndian.Uint32(rec[260:264])
		}
	}

	if len(rec) >= 132 && h.headerLen >= 116 {
		exthFlags := binary.BigEndian.Uint32(rec[128:132])
		if exthFlags&0x40 != 0 {
			parseMOBIEXTHInto(rec, uint64(16)+uint64(h.headerLen), h)
		}
	}
	return h, nil
}

func parseMOBIEXTHInto(rec []byte, start uint64, h *mobiHeaders) {
	for recType, data := range mobiparse.EXTHRecords(rec, start) {
		switch recType {
		case 100:
			if a := strings.TrimSpace(html.UnescapeString(mobiparse.DecodeText(data, h.encoding))); a != "" {
				h.exthAuthors = append(h.exthAuthors, a)
			}
		case 121:
			if len(data) == 4 {
				h.kf8Boundary = binary.BigEndian.Uint32(data)
			}
		case 503:
			if t := strings.TrimSpace(html.UnescapeString(mobiparse.DecodeText(data, h.encoding))); t != "" && h.exthTitle == "" {
				h.exthTitle = t
			}
		case 524:
			if l := strings.TrimSpace(mobiparse.DecodeText(data, h.encoding)); l != "" && h.exthLanguage == "" {
				h.exthLanguage = l
			}
		case 527:
			if d := strings.ToLower(strings.TrimSpace(mobiparse.DecodeText(data, h.encoding))); d == "rtl" || d == "ltr" {
				h.exthDir = d
			}
		}
	}
}

type mobiBook struct {
	*mobiSections
	pdb     *pdbReader
	start   int
	headers *mobiHeaders
}

// Immutable after decoding; rendering a section needs no open container.
type mobiSections struct {
	isKF8    bool
	encoding uint32
	rawText  []byte

	// MOBI6 fields
	mobi6Sections   []mobi6Section
	mobi6Filepos    []int
	mobi6NCXTargets []int
	mobi6TOC        []ManifestTOCItem

	// KF8 fields
	kf8FDST  [][2]int
	kf8Frags []kf8FragEntry
	kf8Secs  []kf8Section
	kf8FIDs  []kf8FIDRef // Only needed when FIDs differ from fragment ordinals.
}

type mobi6Section struct {
	start int
	end   int
}

type kf8FragEntry struct {
	insertOffset int
	section      int
	offset       int
	length       int
}

type kf8Section struct {
	offset, length     int
	firstFrag, endFrag int // Half-open range in kf8Frags, in rendering order.
	size               int
}

type kf8FIDRef struct{ fid, ordinal int }

func openMOBIContainer(r io.ReaderAt, size int64) (*mobiBook, error) {
	pdb, err := openPDB(r, size)
	if err != nil {
		return nil, err
	}
	rec0, err := pdb.loadRecord(0)
	if err != nil {
		return nil, err
	}
	hdr, err := parseMOBIHeaders(rec0)
	if err != nil {
		return nil, err
	}
	start := 0

	if hdr.version < 8 && hdr.kf8Boundary != mobiNoIndex && int(hdr.kf8Boundary) > 0 && int(hdr.kf8Boundary) < len(pdb.offsets) {
		if kf8Rec, recErr := pdb.loadRecord(int(hdr.kf8Boundary)); recErr == nil {
			if kf8Hdr, parseErr := parseMOBIHeaders(kf8Rec); parseErr == nil && kf8Hdr.version >= 8 {
				if kf8Hdr.exthTitle == "" {
					kf8Hdr.exthTitle = hdr.exthTitle
				}
				if len(kf8Hdr.exthAuthors) == 0 {
					kf8Hdr.exthAuthors = hdr.exthAuthors
				}
				start = int(hdr.kf8Boundary)
				hdr = kf8Hdr
			}
		}
	}

	if hdr.encryption != 0 {
		return nil, fmt.Errorf("encrypted DRM MOBI/AZW3 files are not supported")
	}

	return &mobiBook{pdb: pdb, start: start, headers: hdr}, nil
}

func (b *mobiBook) decodeSections() (*mobiSections, error) {
	b.mobiSections = &mobiSections{isKF8: b.headers.version >= 8, encoding: b.headers.encoding}

	if err := b.loadAllTextRecords(); err != nil {
		return nil, err
	}

	if b.isKF8 {
		if err := b.initKF8(); err != nil {
			return nil, err
		}
	} else {
		b.initMOBI6()
	}

	return b.mobiSections, nil
}

func (b *mobiBook) loadRelRecord(index int) ([]byte, error) {
	return b.pdb.loadRecord(b.start + index)
}

func (b *mobiBook) stripTrailingEntries(data []byte) []byte {
	flags := b.headers.trailingFlags
	multibyte := flags & 1
	numTrailing := bits.OnesCount32(flags >> 1)

	for i := 0; i < numTrailing && len(data) > 0; i++ {
		ln := getVarLenFromEnd(data)
		if ln <= 0 || ln > len(data) {
			break
		}
		data = data[:len(data)-ln]
	}
	if multibyte != 0 && len(data) > 0 {
		ln := int(data[len(data)-1]&0x03) + 1
		if ln <= len(data) {
			data = data[:len(data)-ln]
		}
	}
	return data
}

func (b *mobiBook) loadAllTextRecords() error {
	var buf bytes.Buffer
	if b.headers.textLength > 0 {
		growTarget := min(
			uint64(b.headers.textLength),
			uint64(mobiMaxTextBytes),
			uint64(max(int64(4096), b.pdb.fileSize*8)),
		)
		buf.Grow(int(growTarget))
	}
	var decompress func([]byte) ([]byte, error)
	switch b.headers.compression {
	case 1:
		decompress = func(data []byte) ([]byte, error) { return data, nil }
	case 2:
		decompress = func(data []byte) ([]byte, error) {
			// Decode into the unused tail when it fits. Write below commits it
			// only after checking the whole-book limit.
			return decompressPalmDOC(buf.AvailableBuffer(), data)
		}
	case 17480:
		fn, err := buildHuffCDICDecompressor(b)
		if err != nil {
			return err
		}
		decompress = func(data []byte) ([]byte, error) {
			return fn(buf.AvailableBuffer(), data)
		}
	default:
		return fmt.Errorf("unsupported MOBI compression %d", b.headers.compression)
	}

	for i := 0; i < int(b.headers.numTextRecords); i++ {
		rec, err := b.loadRelRecord(i + 1)
		if err != nil {
			return fmt.Errorf("load MOBI text record %d: %w", i, err)
		}
		trimmed := b.stripTrailingEntries(rec)
		plain, err := decompress(trimmed)
		if err != nil {
			return fmt.Errorf("decompress MOBI text record %d: %w", i, err)
		}
		if buf.Len()+len(plain) > mobiMaxTextBytes {
			return fmt.Errorf("MOBI decompressed content exceeds size limit")
		}
		buf.Write(plain)
	}
	raw := buf.Bytes()
	if int64(cap(raw)) > maxMemoizedMOBIBytes && int64(len(raw)) <= maxMemoizedMOBIBytes {
		raw = bytes.Clone(raw)
	}
	b.rawText = raw
	return nil
}

func nextMOBIPagebreakBytes(b []byte, from int) (int, int) {
	n := len(b)
	for i := from; i < n; {
		rel := bytes.IndexByte(b[i:], '<')
		if rel < 0 {
			return -1, -1
		}
		start := i + rel
		p := start + 1
		for p < n && isHTMLSpace(b[p]) {
			p++
		}
		if p+4 <= n &&
			(b[p]|0x20) == 'm' && (b[p+1]|0x20) == 'b' && (b[p+2]|0x20) == 'p' && b[p+3] == ':' {
			p += 4
		}
		if p+9 <= n &&
			(b[p]|0x20) == 'p' && (b[p+1]|0x20) == 'a' && (b[p+2]|0x20) == 'g' &&
			(b[p+3]|0x20) == 'e' && (b[p+4]|0x20) == 'b' && (b[p+5]|0x20) == 'r' &&
			(b[p+6]|0x20) == 'e' && (b[p+7]|0x20) == 'a' && (b[p+8]|0x20) == 'k' {
			gt := bytes.IndexByte(b[p+9:], '>')
			if gt >= 0 {
				return start, p + 9 + gt + 1
			}
			return -1, -1
		}
		i = start + 1
	}
	return -1, -1
}

func nextMOBIPagebreakString(s string, from int) (int, int) {
	n := len(s)
	for i := from; i < n; {
		rel := strings.IndexByte(s[i:], '<')
		if rel < 0 {
			return -1, -1
		}
		start := i + rel
		p := start + 1
		for p < n && isHTMLSpace(s[p]) {
			p++
		}
		if p+4 <= n && hasASCIIPrefixFoldStr(s[p:], "mbp:") {
			p += 4
		}
		if p+9 <= n && hasASCIIPrefixFoldStr(s[p:], "pagebreak") {
			gt := strings.IndexByte(s[p+9:], '>')
			if gt >= 0 {
				return start, p + 9 + gt + 1
			}
			return -1, -1
		}
		i = start + 1
	}
	return -1, -1
}

func stripMOBIPagebreaks(s string) string {
	firstStart, firstEnd := nextMOBIPagebreakString(s, 0)
	if firstStart < 0 {
		return s
	}
	var out strings.Builder
	out.Grow(len(s) - (firstEnd - firstStart))
	out.WriteString(s[:firstStart])
	cursor := firstEnd
	for {
		nextStart, nextEnd := nextMOBIPagebreakString(s, cursor)
		if nextStart < 0 {
			out.WriteString(s[cursor:])
			return out.String()
		}
		out.WriteString(s[cursor:nextStart])
		cursor = nextEnd
	}
}

func parseTrimmedASCIIInt(b []byte) int {
	i, j := 0, len(b)
	for i < j && isHTMLSpace(b[i]) {
		i++
	}
	for j > i && isHTMLSpace(b[j-1]) {
		j--
	}
	if i == j {
		return 0
	}
	s := b[i:j]
	neg := false
	switch s[0] {
	case '-':
		neg = true
		s = s[1:]
	case '+':
		s = s[1:]
	}
	if len(s) == 0 {
		return 0
	}
	var acc uint64
	const maxPos = uint64(math.MaxInt)
	limit := maxPos
	if neg {
		limit = maxPos + 1
	}
	for _, c := range s {
		if c < '0' || c > '9' {
			return 0
		}
		d := uint64(c - '0')
		if acc > (limit-d)/10 {
			return 0
		}
		acc = acc*10 + d
	}
	if neg {
		if acc == maxPos+1 {
			return math.MinInt
		}
		return -int(acc)
	}
	return int(acc)
}

func (b *mobiBook) initMOBI6() {
	b.mobi6Sections = make([]mobi6Section, 0, 8)
	start := 0
	for scan := 0; ; {
		mStart, mEnd := nextMOBIPagebreakBytes(b.rawText, scan)
		if mStart < 0 {
			break
		}
		if mStart > start {
			b.mobi6Sections = append(b.mobi6Sections, mobi6Section{start, mStart})
			start = mStart
		}
		scan = mEnd
	}
	b.mobi6Sections = append(b.mobi6Sections, mobi6Section{start, len(b.rawText)})

	// True for inline references; false for additional destinations from the NCX.
	positions := make(map[int]bool)
	scanMOBI6FileposAttrs(b.rawText, func(fp int) {
		if fp >= 0 && fp < len(b.rawText) {
			positions[fp] = true
		}
	})
	inlineCount := len(positions)
	if index := b.readNavigationIndex(); index != nil {
		b.mobi6TOC = b.indexedTOC(index, positions)
	}
	b.mobi6Filepos = make([]int, 0, inlineCount)
	b.mobi6NCXTargets = make([]int, 0, len(positions)-inlineCount)
	for fp, inline := range positions {
		if inline {
			b.mobi6Filepos = append(b.mobi6Filepos, fp)
		} else {
			b.mobi6NCXTargets = append(b.mobi6NCXTargets, fp)
		}
	}
	sort.Ints(b.mobi6Filepos)
	sort.Ints(b.mobi6NCXTargets)
}

func scanMOBI6FileposAttrs(raw []byte, yield func(int)) {
	n := len(raw)
	for i := 0; i < n; {
		lt := bytes.IndexByte(raw[i:], '<')
		if lt < 0 {
			return
		}
		tagStart := i + lt + 1
		gt := bytes.IndexByte(raw[tagStart:], '>')
		if gt < 0 {
			return
		}
		tagEnd := tagStart + gt
		i = tagEnd + 1
		tag := raw[tagStart:tagEnd]
		for j := 0; j+8 <= len(tag); j++ {
			if tag[j] != ' ' && tag[j] != '\t' && tag[j] != '\n' && tag[j] != '\r' && tag[j] != '\f' {
				continue
			}
			if !hasASCIIPrefixFold(tag[j+1:], "filepos") {
				continue
			}
			p := j + 8
			for p < len(tag) && (tag[p] == ' ' || tag[p] == '\t' || tag[p] == '\n' || tag[p] == '\r' || tag[p] == '\f') {
				p++
			}
			if p >= len(tag) || tag[p] != '=' {
				continue
			}
			p++
			for p < len(tag) && (tag[p] == ' ' || tag[p] == '\t' || tag[p] == '\n' || tag[p] == '\r' || tag[p] == '\f') {
				p++
			}
			if p < len(tag) && (tag[p] == '"' || tag[p] == '\'') {
				p++
			}
			if p >= len(tag) || tag[p] < '0' || tag[p] > '9' {
				continue
			}
			val := 0
			overflow := false
			for p < len(tag) && tag[p] >= '0' && tag[p] <= '9' {
				digit := int(tag[p] - '0')
				if val > (math.MaxInt-digit)/10 {
					overflow = true
					break
				}
				val = val*10 + digit
				p++
			}
			if !overflow {
				yield(val)
			}
		}
	}
}

func hasASCIIPrefixFold(b []byte, lowerPrefix string) bool {
	if len(b) < len(lowerPrefix) {
		return false
	}
	for i := 0; i < len(lowerPrefix); i++ {
		c := b[i]
		if c >= 'A' && c <= 'Z' {
			c += 'a' - 'A'
		}
		if c != lowerPrefix[i] {
			return false
		}
	}
	return true
}

func (b *mobiBook) initKF8() error {
	if b.headers.fdst != mobiNoIndex {
		if fdstRec, err := b.loadRelRecord(int(b.headers.fdst)); err == nil && len(fdstRec) >= 12 && string(fdstRec[0:4]) == "FDST" {
			numEntries := int(binary.BigEndian.Uint32(fdstRec[8:12]))
			for i := 0; i < numEntries && 12+i*8+8 <= len(fdstRec); i++ {
				s := int(binary.BigEndian.Uint32(fdstRec[12+i*8 : 12+i*8+4]))
				e := int(binary.BigEndian.Uint32(fdstRec[12+i*8+4 : 12+i*8+8]))
				b.kf8FDST = append(b.kf8FDST, [2]int{s, e})
			}
		}
	}

	if b.headers.skel == mobiNoIndex || b.headers.frag == mobiNoIndex {
		// Fallback to MOBI6-style splitting if KF8 tables are missing.
		b.isKF8 = false
		b.initMOBI6()
		return nil
	}

	skelIdx, err := b.parseINDX(int(b.headers.skel))
	if err != nil {
		b.isKF8 = false
		b.initMOBI6()
		return nil
	}
	fragIdx, err := b.parseINDX(int(b.headers.frag))
	if err != nil {
		b.isKF8 = false
		b.initMOBI6()
		return nil
	}

	b.indexKF8Sections(skelIdx.entries, fragIdx.entries)

	if len(b.kf8Secs) == 0 {
		b.isKF8 = false
		b.initMOBI6()
	}
	return nil
}

func (b *mobiSections) indexKF8Sections(skels, fragments []indxRow) {
	// SKEL assigns consecutive FRAG rows to each section. Unclaimed trailing rows
	// are neither renderable nor valid navigation targets.
	used := 0
	for _, row := range skels {
		length := row.tag6[1]
		count := min(row.tag1, len(fragments)-used)
		if count == 0 && length == 0 {
			continue
		}
		b.kf8Secs = append(b.kf8Secs, kf8Section{
			offset: row.tag6[0], length: length, size: length,
			firstFrag: used, endFrag: used + count,
		})
		used += count
	}

	fragments = fragments[:used]
	b.kf8Frags = make([]kf8FragEntry, used)
	needsFIDIndex := false
	for section := range b.kf8Secs {
		sec := &b.kf8Secs[section]
		for i := sec.firstFrag; i < sec.endFrag; i++ {
			row := fragments[i]
			insertOffset := row.nameInt
			length := row.tag6[1]
			b.kf8Frags[i] = kf8FragEntry{
				insertOffset: insertOffset, section: section,
				offset: row.tag6[0], length: length,
			}
			sec.size += length
			needsFIDIndex = needsFIDIndex || row.tag4 != i
		}
	}
	if needsFIDIndex {
		// Size by row count, not the largest ID. A stable sort preserves the
		// original resolver's first match when multiple fragments claim one ID.
		refs := make([]kf8FIDRef, used)
		for i, row := range fragments {
			refs[i] = kf8FIDRef{fid: row.tag4, ordinal: i}
		}
		sort.SliceStable(refs, func(i, j int) bool { return refs[i].fid < refs[j].fid })
		b.kf8FIDs = refs
	}
}

func (b *mobiBook) buildManifest(bookID, contentHash, format, fallbackTitle, fallbackAuthor string) *BookManifest {
	title := b.headers.exthTitle
	if title == "" {
		title = strings.TrimSpace(html.UnescapeString(b.headers.fullName))
	}
	if title == "" {
		title = strings.TrimSpace(mobiparse.DecodeWindows1252([]byte(b.pdb.name)))
	}
	if title == "" {
		title = fallbackTitle
	}

	author := strings.Join(b.headers.exthAuthors, ", ")
	if author == "" {
		author = fallbackAuthor
	}
	dir := b.headers.exthDir
	if dir != "rtl" {
		dir = "ltr"
	}

	var sections []ManifestSection
	var totalWeight int64
	if b.isKF8 {
		sections = make([]ManifestSection, len(b.kf8Secs))
		for i, sec := range b.kf8Secs {
			w := max(int64(sec.size), 1)
			sections[i] = ManifestSection{
				Index:  i,
				ID:     fmt.Sprintf("kf8-%d", i),
				Weight: w,
				Linear: true,
			}
			totalWeight += w
		}
	} else {
		sections = make([]ManifestSection, len(b.mobi6Sections))
		for i, sec := range b.mobi6Sections {
			w := max(int64(sec.end-sec.start), 1)
			sections[i] = ManifestSection{
				Index:  i,
				ID:     fmt.Sprintf("mobi-%d", i),
				Weight: w,
				Linear: true,
			}
			totalWeight += w
		}
	}
	assignSectionFractions(sections, totalWeight)

	toc := b.extractTOC()
	applyTOCLabelsToSections(sections, toc)

	return &BookManifest{
		BookID:      bookID,
		ContentHash: contentHash,
		Format:      format,
		Mode:        ModeReflow,
		Title:       title,
		Author:      author,
		Dir:         dir,
		Language:    b.headers.exthLanguage,
		TotalWeight: totalWeight,
		TOC:         toc,
		Sections:    sections,
	}
}

func (b *mobiSections) ncxItem(
	row indxRow, labels map[int]string, positions map[int]bool,
) (ManifestTOCItem, bool) {
	if !row.hasTag3 {
		return ManifestTOCItem{}, false
	}
	label := labels[row.tag3]
	if label == "" {
		return ManifestTOCItem{}, false
	}
	var section int
	var anchor string
	if b.isKF8 {
		if row.tag6Len < 2 {
			return ManifestTOCItem{}, false
		}
		section, anchor = b.resolveKF8Pos(row.tag6[0], row.tag6[1])
		if section < 0 {
			return ManifestTOCItem{}, false
		}
	} else {
		if !row.hasTag1 || row.tag1 < 0 || row.tag1 >= len(b.rawText) {
			return ManifestTOCItem{}, false
		}
		fp := row.tag1
		section = b.sectionForFilepos(fp)
		if positions[fp] {
			anchor = mobiFileposID(fp)
		} else if fp != b.mobi6Sections[section].start {
			positions[fp] = false
			anchor = mobiFileposID(fp)
		}
	}
	return ManifestTOCItem{
		Label: label, Section: section, Anchor: anchor, Href: formatSectionTarget(section, anchor),
	}, true
}

func (b *mobiSections) indexedTOC(index *indxData, positions map[int]bool) []ManifestTOCItem {
	// Slot 0 is the root; row i lives at i+1. Prepend in reverse so siblings keep file order.
	type links struct{ firstChild, nextSibling int }
	tree := make([]links, len(index.entries)+1)
	for id := len(index.entries); id > 0; id-- {
		parent := 0
		row := &index.entries[id-1]
		if row.hasTag21 && row.tag21 >= 0 && row.tag21 != id-1 {
			if row.tag21 >= len(index.entries) {
				continue
			}
			parent = row.tag21 + 1
		}
		tree[id].nextSibling = tree[parent].firstChild
		tree[parent].firstChild = id
	}

	// Each row has only one parent. Self-parents are roots; other cycles cannot be
	// reached from a root. Unlabelled or unresolvable nodes promote their children.
	var appendChildren func([]ManifestTOCItem, int, int) []ManifestTOCItem
	appendChildren = func(out []ManifestTOCItem, parent, depth int) []ManifestTOCItem {
		if depth > mobiMaxTOCDepth {
			return out
		}
		for id := tree[parent].firstChild; id != 0; id = tree[id].nextSibling {
			item, ok := b.ncxItem(index.entries[id-1], index.cncx, positions)
			if !ok {
				out = appendChildren(out, id, depth+1)
				continue
			}
			item.Subitems = appendChildren(nil, id, depth+1)
			out = append(out, item)
		}
		return out
	}
	if toc := appendChildren(nil, 0, 0); len(toc) != 0 {
		return toc
	}
	// If there is no usable rooted tree, preserve the original flat directory.
	var flat []ManifestTOCItem
	for _, row := range index.entries {
		if item, ok := b.ncxItem(row, index.cncx, positions); ok {
			flat = append(flat, item)
		}
	}
	return flat
}

func (b *mobiBook) readNavigationIndex() *indxData {
	if b.headers.indx != mobiNoIndex {
		if index, err := b.parseINDX(int(b.headers.indx)); err == nil && len(index.entries) != 0 {
			for key, raw := range index.cncx {
				label := strings.TrimSpace(html.UnescapeString(raw))
				if !b.isKF8 {
					// Keep only visible bytes in the decoded edition. Rows sharing a
					// CNCX label also share the same bounded string allocation.
					label = strings.Clone(label)
				}
				index.cncx[key] = label
			}
			return index
		}
	}
	return nil
}

func cloneMOBITOC(items []ManifestTOCItem) []ManifestTOCItem {
	out := slices.Clone(items)
	for i := range out {
		out[i].Subitems = cloneMOBITOC(out[i].Subitems)
	}
	return out
}

func (b *mobiBook) extractTOC() []ManifestTOCItem {
	if len(b.mobi6TOC) > 0 {
		// Manifests can be mutated by their callers; the decoded edition cannot.
		return cloneMOBITOC(b.mobi6TOC)
	}
	if b.isKF8 {
		if index := b.readNavigationIndex(); index != nil {
			if toc := b.indexedTOC(index, nil); len(toc) > 0 {
				return toc
			}
		}
	}

	// 2. MOBI6 fallback: parse <a filepos="..."> inside <guide> toc section.
	if !b.isKF8 && len(b.mobi6Sections) > 0 {
		firstRaw := b.mobi6SectionHTML(0)
		doc, err := xhtml.Parse(strings.NewReader(firstRaw))
		if err == nil {
			var tocFilepos = -1
			var findRef func(*xhtml.Node)
			findRef = func(n *xhtml.Node) {
				if n == nil || tocFilepos >= 0 {
					return
				}
				if n.Type == xhtml.ElementNode && strings.EqualFold(n.Data, "reference") {
					if strings.Contains(strings.ToLower(getAttr(n, "type")), "toc") {
						if fp, convErr := strconv.Atoi(getAttr(n, "filepos")); convErr == nil {
							tocFilepos = fp
							return
						}
					}
				}
				for c := n.FirstChild; c != nil; c = c.NextSibling {
					findRef(c)
				}
			}
			findRef(doc)
			if tocFilepos >= 0 {
				tocSec := b.sectionForFilepos(tocFilepos)
				tocDoc, parseErr := xhtml.Parse(strings.NewReader(b.mobi6SectionHTML(tocSec)))
				if parseErr == nil {
					var items []ManifestTOCItem
					var collectLinks func(*xhtml.Node)
					collectLinks = func(n *xhtml.Node) {
						if n == nil {
							return
						}
						if n.Type == xhtml.ElementNode && strings.EqualFold(n.Data, "a") {
							if fpStr := strings.TrimSpace(getAttr(n, "filepos")); fpStr != "" {
								if fp, convErr := strconv.Atoi(fpStr); convErr == nil {
									label := strings.TrimSpace(collapseInlineWhitespace(extractNodeText(n)))
									if label != "" {
										secIdx := b.sectionForFilepos(fp)
										anchor := mobiFileposID(fp)
										items = append(items, ManifestTOCItem{
											Label:   label,
											Href:    formatSectionTarget(secIdx, anchor),
											Section: secIdx,
											Anchor:  anchor,
										})
									}
								}
							}
						}
						for c := n.FirstChild; c != nil; c = c.NextSibling {
							collectLinks(c)
						}
					}
					collectLinks(tocDoc)
					if len(items) > 0 {
						return items
					}
				}
			}
		}
	}

	return []ManifestTOCItem{}
}

func mobiFileposID(fp int) string {
	return "filepos" + strconv.Itoa(fp)
}

func (b *mobiSections) sectionForFilepos(fp int) int {
	// Ends are ordered; the last section also handles positions past EOF.
	last := max(0, len(b.mobi6Sections)-1)
	return sort.Search(last, func(i int) bool { return fp < b.mobi6Sections[i].end })
}

func (b *mobiSections) mobi6SectionHTML(sectionIndex int) string {
	sec := b.mobi6Sections[sectionIndex]
	raw := b.rawText[sec.start:sec.end]

	inSection := func(positions []int) []int {
		tail := positions[sort.SearchInts(positions, sec.start):]
		return tail[:sort.SearchInts(tail, sec.end)]
	}
	inline := inSection(b.mobi6Filepos)
	indexed := inSection(b.mobi6NCXTargets)
	if count := len(inline) + len(indexed); count > 0 {
		// Merge inline and indexed targets and emit <span id="filepos..."> through
		// HTML/entity/UTF-8 safe placement so anchors never split tags or nest inside <a>.
		merged := make([]int, 0, count)
		i, j := 0, 0
		for i < len(inline) || j < len(indexed) {
			if j >= len(indexed) || (i < len(inline) && inline[i] <= indexed[j]) {
				fp := inline[i]
				i++
				if j < len(indexed) && indexed[j] == fp {
					j++
				}
				merged = append(merged, fp)
				continue
			}
			merged = append(merged, indexed[j])
			j++
		}

		var rebuilt bytes.Buffer
		rebuilt.Grow(len(raw) + len(merged)*len(`<span id="filepos0"></span>`))
		prev := 0
		placeNCXAnchors(raw, sec.start, b.encoding, merged, func(at, fp int) {
			rebuilt.Write(raw[prev:at])
			rebuilt.WriteString(`<span id="` + mobiFileposID(fp) + `"></span>`)
			prev = at
		})
		rebuilt.Write(raw[prev:])
		raw = rebuilt.Bytes()
	}

	decoded := mobiparse.DecodeText(raw, b.encoding)
	if containsASCIIFold(decoded, "pagebreak") {
		return stripMOBIPagebreaks(decoded)
	}
	return decoded
}

func (b *mobiSections) kf8SectionHTML(sectionIndex int) string {
	sec := b.kf8Secs[sectionIndex]
	skelEnd := min(sec.offset+sec.length, len(b.rawText))
	if sec.offset < 0 || sec.offset > len(b.rawText) || skelEnd < sec.offset {
		return ""
	}
	skeleton := b.rawText[sec.offset:skelEnd]
	fragBase := sec.offset + sec.length
	fragmentBytes := func(f kf8FragEntry) []byte {
		start := fragBase + f.offset
		end := min(start+f.length, len(b.rawText))
		if start < 0 || start > end {
			return nil
		}
		return b.rawText[start:end]
	}

	// Size the buffer from readable spans, not the lengths claimed by the index.
	frags := b.kf8Frags[sec.firstFrag:sec.endFrag]
	size := len(skeleton)
	for i, frag := range frags {
		n := len(fragmentBytes(frag))
		if int64(size+n) > maxEPUBTextEntryBytes {
			frags = frags[:i]
			break
		}
		size += n
	}
	if size == len(skeleton) {
		return mobiparse.DecodeText(skeleton, b.encoding)
	}

	// Keep the unread skeleton tail in rawText. Ordered insertions only append;
	// a backwards insertion can target bytes produced by an earlier fragment.
	prefix := make([]byte, 0, size)
	consumed := 0
	for _, frag := range frags {
		data := fragmentBytes(frag)
		if len(data) == 0 {
			continue
		}
		inserted := len(prefix) - consumed
		at := min(max(0, frag.insertOffset-sec.offset+inserted), len(skeleton)+inserted)
		if at < len(prefix) {
			prefix = slices.Insert(prefix, at, data...)
			continue
		}
		next := at - inserted
		prefix = append(prefix, skeleton[consumed:next]...)
		prefix = append(prefix, data...)
		consumed = next
	}
	return mobiparse.DecodeText(append(prefix, skeleton[consumed:]...), b.encoding)
}

// KF8 index values use at most four 7-bit groups (see getVarLen). Apply the
// same limit to base-32 links before converting them to native indexes.
func parseKF8Index(encoded string) (int, error) {
	value, err := strconv.ParseUint(encoded, 32, 28)
	if err != nil {
		return 0, err
	}
	return int(value), nil
}

func (b *mobiSections) resolveKF8Pos(fid, off int) (int, string) {
	ordinal := fid
	if refs := b.kf8FIDs; refs != nil {
		i := sort.Search(len(refs), func(i int) bool { return refs[i].fid >= fid })
		if i == len(refs) || refs[i].fid != fid {
			return -1, ""
		}
		ordinal = refs[i].ordinal
	} else if fid < 0 || fid >= len(b.kf8Frags) {
		return -1, ""
	}
	frag := b.kf8Frags[ordinal]
	if off < 0 || off >= frag.length {
		return frag.section, ""
	}
	sec := b.kf8Secs[frag.section]
	fragBase := sec.offset + sec.length + frag.offset
	start := fragBase + off
	end := min(fragBase+frag.length, len(b.rawText))
	if start >= 0 && start < end {
		snippet := mobiparse.DecodeText(b.rawText[start:min(start+256, end)], b.encoding)
		if m := kf8FragAttrRe.FindStringSubmatch(snippet); len(m) >= 3 {
			return frag.section, m[2]
		}
	}
	return frag.section, ""
}

func (b *mobiSections) rewriteKF8Resources(raw, bookID, versionTag string) (string, []string) {
	if !strings.Contains(raw, "kindle:") {
		return raw, nil
	}
	idxs := kindleResourceRe.FindAllStringSubmatchIndex(raw, -1)
	if len(idxs) == 0 {
		return raw, nil
	}
	var (
		extraCSS []string
		rebuilt  strings.Builder
	)
	rebuilt.Grow(len(raw))
	cursor := 0
	for _, m := range idxs {
		rebuilt.WriteString(raw[cursor:m[0]])
		cursor = m[1]
		id, err := parseKF8Index(raw[m[4]:m[5]])
		if err != nil {
			continue
		}
		if raw[m[2]:m[3]] == "flow" {
			if m[6] >= 0 && m[7] >= 0 && containsASCIIFold(raw[m[6]:m[7]], "css") {
				if css := b.loadKF8Flow(id); len(css) > 0 {
					extraCSS = append(extraCSS, mobiparse.DecodeText(css, b.encoding))
				}
			}
			continue
		}
		if id <= 0 {
			continue
		}
		rebuilt.WriteString(buildResourceURL(bookID, fmt.Sprintf("mobi-res/%d", id-1), versionTag))
	}
	rebuilt.WriteString(raw[cursor:])
	return rebuilt.String(), extraCSS
}

func isSafeMOBIResourceURL(rawRef, bookResourcePrefix, versionTag string) bool {
	prefix := bookResourcePrefix + "mobi-res/"
	if !strings.HasPrefix(rawRef, prefix) {
		return false
	}
	rest := rawRef[len(prefix):]
	if versionTag != "" {
		suffix := "?v=" + url.QueryEscape(versionTag)
		if !strings.HasSuffix(rest, suffix) {
			return false
		}
		rest = rest[:len(rest)-len(suffix)]
	}
	if rest == "" {
		return false
	}
	for i := 0; i < len(rest); i++ {
		if rest[i] < '0' || rest[i] > '9' {
			return false
		}
	}
	return true
}

func unescapeMOBIAnchor(rawAnchor string) string {
	if unescaped, err := url.PathUnescape(rawAnchor); err == nil {
		return unescaped
	}
	return rawAnchor
}

func (b *mobiSections) sectionPlainHTML(sectionIndex int) (string, error) {
	if b.isKF8 {
		if sectionIndex < 0 || sectionIndex >= len(b.kf8Secs) {
			return "", ErrSectionNotFound
		}
		return b.kf8SectionHTML(sectionIndex), nil
	}
	if sectionIndex < 0 || sectionIndex >= len(b.mobi6Sections) {
		return "", ErrSectionNotFound
	}
	return b.mobi6SectionHTML(sectionIndex), nil
}

func (b *mobiSections) renderSection(bookID, versionTag string, sectionIndex int) (*SectionCachePayload, error) {
	if b.isKF8 {
		if sectionIndex < 0 || sectionIndex >= len(b.kf8Secs) {
			return nil, ErrSectionNotFound
		}
		rawHTML, extraCSS := b.rewriteKF8Resources(b.kf8SectionHTML(sectionIndex), bookID, versionTag)

		bookResourcePrefix := "/api/books/" + url.PathEscape(bookID) + "/resources/"
		opts := SanitizeOptions{
			DocumentPath: fmt.Sprintf("kf8-%d", sectionIndex),
			ExtraCSS:     extraCSS,
			ResolveResource: func(_, rawRef string) string {
				if isSafeMOBIResourceURL(rawRef, bookResourcePrefix, versionTag) {
					return rawRef
				}
				if strings.Contains(rawRef, "kindle:") {
					if sub := kindleResourceRe.FindStringSubmatch(rawRef); len(sub) >= 3 && strings.EqualFold(sub[1], "embed") {
						if idVal, err := parseKF8Index(sub[2]); err == nil && idVal > 0 {
							return buildResourceURL(bookID, fmt.Sprintf("mobi-res/%d", idVal-1), versionTag)
						}
					}
				}
				return ""
			},
			ResolveHref: func(_, rawHref string) string {
				trimmed := strings.TrimSpace(rawHref)
				if strings.HasPrefix(trimmed, "#") {
					return formatSectionTarget(sectionIndex, unescapeMOBIAnchor(strings.TrimPrefix(trimmed, "#")))
				}
				if strings.Contains(trimmed, "kindle:") {
					if sub := kindlePosRe.FindStringSubmatch(trimmed); len(sub) >= 3 {
						fid, err1 := parseKF8Index(sub[1])
						off, err2 := parseKF8Index(sub[2])
						if err1 == nil && err2 == nil {
							if secIdx, anchor := b.resolveKF8Pos(fid, off); secIdx >= 0 {
								return formatSectionTarget(secIdx, anchor)
							}
						}
					}
				}
				return ""
			},
		}
		return SanitizeAndIndexChapter(sectionIndex, rawHTML, opts)
	}

	// MOBI6
	if sectionIndex < 0 || sectionIndex >= len(b.mobi6Sections) {
		return nil, ErrSectionNotFound
	}
	rawHTML := b.mobi6SectionHTML(sectionIndex)
	// Rewrite <img recindex="K"> -> <img src="/api/books/.../resources/mobi-res/K-1">
	if containsASCIIFold(rawHTML, "recindex") {
		if idxs := mobiRecindexTagRe.FindAllStringSubmatchIndex(rawHTML, -1); len(idxs) > 0 {
			var rebuilt strings.Builder
			rebuilt.Grow(len(rawHTML))
			cursor := 0
			for _, m := range idxs {
				rebuilt.WriteString(rawHTML[cursor:m[0]])
				cursor = m[1]
				if len(m) < 8 || m[4] < 0 {
					rebuilt.WriteString(rawHTML[m[0]:m[1]])
					continue
				}
				idx, err := strconv.Atoi(rawHTML[m[4]:m[5]])
				if err != nil || idx <= 0 {
					rebuilt.WriteString(rawHTML[m[0]:m[1]])
					continue
				}
				rebuilt.WriteString(rawHTML[m[2]:m[3]])
				rebuilt.WriteString(`src="`)
				rebuilt.WriteString(buildResourceURL(bookID, fmt.Sprintf("mobi-res/%d", idx-1), versionTag))
				rebuilt.WriteByte('"')
				rebuilt.WriteString(rawHTML[m[6]:m[7]])
			}
			rebuilt.WriteString(rawHTML[cursor:])
			rawHTML = rebuilt.String()
		}
	}
	// Rewrite <a filepos="N"> -> <a href="filepos:N">
	if containsASCIIFold(rawHTML, "filepos") {
		rawHTML = mobiFileposAnchorRe.ReplaceAllString(rawHTML, `${1}href="filepos:${2}"${3}`)
	}

	bookResourcePrefix := "/api/books/" + url.PathEscape(bookID) + "/resources/"
	opts := SanitizeOptions{
		DocumentPath: fmt.Sprintf("mobi-%d", sectionIndex),
		ExtraCSS:     []string{"blockquote { margin-inline-start: 1em; }"},
		ResolveResource: func(_, rawRef string) string {
			if isSafeMOBIResourceURL(rawRef, bookResourcePrefix, versionTag) {
				return rawRef
			}
			return ""
		},
		ResolveHref: func(_, rawHref string) string {
			trimmed := strings.TrimSpace(rawHref)
			if strings.HasPrefix(trimmed, "#") {
				return formatSectionTarget(sectionIndex, unescapeMOBIAnchor(strings.TrimPrefix(trimmed, "#")))
			}
			if strings.HasPrefix(strings.ToLower(trimmed), "filepos:") {
				fpStr := strings.TrimSpace(trimmed[len("filepos:"):])
				if fp, err := strconv.Atoi(fpStr); err == nil {
					secIdx := b.sectionForFilepos(fp)
					return formatSectionTarget(secIdx, mobiFileposID(fp))
				}
			}
			return ""
		},
	}
	return SanitizeAndIndexChapter(sectionIndex, rawHTML, opts)
}

func (b *mobiSections) loadKF8Flow(index int) []byte {
	if index < 0 || index >= len(b.kf8FDST) {
		return nil
	}
	span := b.kf8FDST[index]
	if span[0] < 0 || span[1] <= span[0] || span[1] > len(b.rawText) {
		return nil
	}
	return b.rawText[span[0]:span[1]]
}

func (e *Engine) readMOBIResourceCached(bookID, cacheKey string, file *os.File, info os.FileInfo, relPath string) (*ResourceData, error) {
	cleaned := cleanZipPath(relPath)
	if !strings.HasPrefix(cleaned, "mobi-res/") {
		return nil, ErrResourceNotFound
	}
	idx, err := strconv.Atoi(strings.TrimPrefix(cleaned, "mobi-res/"))
	if err != nil || idx < 0 {
		return nil, ErrResourceNotFound
	}
	meta := e.mobiResources.get(cacheKey, info)
	if meta == nil {
		pdb, err := openPDB(file, info.Size())
		if err != nil {
			return nil, ErrResourceNotFound
		}
		rec0, err := pdb.loadRecord(0)
		if err != nil {
			return nil, ErrResourceNotFound
		}
		hdr, err := parseMOBIHeaders(rec0)
		if err != nil {
			return nil, ErrResourceNotFound
		}
		resourceStart := hdr.resourceStart
		if resourceStart == mobiNoIndex && hdr.kf8Boundary != mobiNoIndex &&
			int(hdr.kf8Boundary) > 0 && int(hdr.kf8Boundary) < len(pdb.offsets) {
			if kf8Rec, recErr := pdb.loadRecord(int(hdr.kf8Boundary)); recErr == nil {
				if kf8Hdr, parseErr := parseMOBIHeaders(kf8Rec); parseErr == nil {
					resourceStart = kf8Hdr.resourceStart
				}
			}
		}
		if resourceStart == mobiNoIndex {
			return nil, ErrResourceNotFound
		}
		meta = &mobiResourceIndex{
			key:           cacheKey,
			bookID:        bookID,
			info:          info,
			size:          info.Size(),
			offsets:       pdb.offsets,
			resourceStart: resourceStart,
		}
		e.mobiResources.put(meta)
	}
	pdb := &pdbReader{r: file, fileSize: meta.size, offsets: meta.offsets}
	data, err := pdb.loadRecord(int(meta.resourceStart) + idx)
	if err != nil || len(data) == 0 {
		return nil, ErrResourceNotFound
	}
	contentType := detectSafeResourceType(cleaned, data)
	if contentType == "" {
		return nil, ErrResourceNotFound
	}
	return &ResourceData{
		Data:        data,
		ContentType: contentType,
	}, nil
}

func readMOBIResource(r io.ReaderAt, size int64, relPath string) (*ResourceData, error) {
	cleaned := cleanZipPath(relPath)
	if !strings.HasPrefix(cleaned, "mobi-res/") {
		return nil, ErrResourceNotFound
	}
	idxStr := strings.TrimPrefix(cleaned, "mobi-res/")
	idx, err := strconv.Atoi(idxStr)
	if err != nil || idx < 0 {
		return nil, ErrResourceNotFound
	}
	pdb, err := openPDB(r, size)
	if err != nil {
		return nil, ErrResourceNotFound
	}
	rec0, err := pdb.loadRecord(0)
	if err != nil {
		return nil, ErrResourceNotFound
	}
	hdr, err := parseMOBIHeaders(rec0)
	if err != nil {
		return nil, ErrResourceNotFound
	}
	resourceStart := hdr.resourceStart
	if resourceStart == mobiNoIndex && hdr.kf8Boundary != mobiNoIndex &&
		int(hdr.kf8Boundary) > 0 && int(hdr.kf8Boundary) < len(pdb.offsets) {
		if kf8Rec, recErr := pdb.loadRecord(int(hdr.kf8Boundary)); recErr == nil {
			if kf8Hdr, parseErr := parseMOBIHeaders(kf8Rec); parseErr == nil {
				resourceStart = kf8Hdr.resourceStart
			}
		}
	}
	if resourceStart == mobiNoIndex {
		return nil, ErrResourceNotFound
	}
	data, err := pdb.loadRecord(int(resourceStart) + idx)
	if err != nil || len(data) == 0 {
		return nil, ErrResourceNotFound
	}
	contentType := detectSafeResourceType(cleaned, data)
	if contentType == "" {
		return nil, ErrResourceNotFound
	}
	return &ResourceData{
		Data:        data,
		ContentType: contentType,
	}, nil
}

// --- PalmDOC, HUFF/CDIC, and INDX helpers ---

func decompressPalmDOC(scratch, in []byte) ([]byte, error) {
	out := scratch[:0] // Back-references are relative to this record only.
	if cap(out) < min(len(in), mobiMaxRecordPlainBytes) {
		out = make([]byte, 0, min(2*len(in), mobiMaxRecordPlainBytes))
	}
	for i := 0; i < len(in); i++ {
		b := in[i]
		switch {
		case b == 0:
			out = append(out, 0)
		case b <= 8:
			count := int(b)
			end := min(i+1+count, len(in))
			out = append(out, in[i+1:end]...)
			i += count
		case b <= 0x7F:
			out = append(out, b)
		case b <= 0xBF:
			if i+1 >= len(in) {
				break
			}
			pair := (uint16(b) << 8) | uint16(in[i+1])
			i++
			distance := int((pair & 0x3FFF) >> 3)
			length := int(pair&0x07) + 3
			if distance == 0 || distance > len(out) {
				continue
			}
			// For overlapping runs, each copy also extends the readable source.
			for src := len(out) - distance; length > 0; {
				n := min(length, len(out)-src)
				out = append(out, out[src:src+n]...)
				length -= n
			}
		default:
			out = append(out, ' ', b^0x80)
		}
		if len(out) > mobiMaxRecordPlainBytes {
			return nil, fmt.Errorf("PalmDOC record output exceeds limit")
		}
	}
	return out, nil
}

func buildHuffCDICDecompressor(book *mobiBook) (func([]byte, []byte) ([]byte, error), error) {
	huffIdx := int(book.headers.huffcdic)
	numRecords := int(book.headers.numHuffcdic)
	maxAvail := max(0, len(book.pdb.offsets)-book.start)
	if huffIdx < 0 || numRecords < 2 || huffIdx >= maxAvail || numRecords > maxAvail-huffIdx {
		return nil, fmt.Errorf("invalid HUFF/CDIC header")
	}
	huffRec, err := book.loadRelRecord(huffIdx)
	if err != nil || len(huffRec) < 16 || string(huffRec[0:4]) != "HUFF" {
		return nil, fmt.Errorf("invalid HUFF record")
	}
	offset1 := int(binary.BigEndian.Uint32(huffRec[8:12]))
	offset2 := int(binary.BigEndian.Uint32(huffRec[12:16]))
	if offset1+256*4 > len(huffRec) || offset2+32*8 > len(huffRec) {
		return nil, fmt.Errorf("HUFF tables out of bounds")
	}

	type t1Entry struct {
		found   bool
		codeLen uint32
		value   uint32
	}
	var table1 [256]t1Entry
	for i := range 256 {
		x := binary.BigEndian.Uint32(huffRec[offset1+i*4 : offset1+i*4+4])
		table1[i] = t1Entry{
			found:   (x & 0x80) != 0,
			codeLen: x & 0x1F,
			value:   x >> 8,
		}
	}
	var table2 [33][2]uint32
	for i := 1; i <= 32; i++ {
		off := offset2 + (i-1)*8
		table2[i][0] = binary.BigEndian.Uint32(huffRec[off : off+4])
		table2[i][1] = binary.BigEndian.Uint32(huffRec[off+4 : off+8])
	}

	type dictEntry struct {
		val          []byte
		decompressed bool
	}
	var dict []dictEntry
	totalDictBytes := 0
	for i := 1; i < numRecords; i++ {
		rec, err := book.loadRelRecord(huffIdx + i)
		if err != nil || len(rec) < 16 || string(rec[0:4]) != "CDIC" {
			return nil, fmt.Errorf("invalid CDIC record %d", i)
		}
		hdrLen := int(binary.BigEndian.Uint32(rec[4:8]))
		totalEntries := int(binary.BigEndian.Uint32(rec[8:12]))
		codeLen := binary.BigEndian.Uint32(rec[12:16])
		if hdrLen < 16 || hdrLen > len(rec) || codeLen > 24 || totalEntries < 0 {
			return nil, fmt.Errorf("invalid CDIC dimensions")
		}
		buf := rec[hdrLen:]
		n := min(1<<codeLen, totalEntries-len(dict))
		for j := 0; j < n && j*2+2 <= len(buf); j++ {
			if len(dict) >= mobiMaxDictEntries {
				return nil, fmt.Errorf("HUFF/CDIC dictionary entries exceed limit")
			}
			off := int(binary.BigEndian.Uint16(buf[j*2 : j*2+2]))
			if off+2 > len(buf) {
				break
			}
			x := binary.BigEndian.Uint16(buf[off : off+2])
			ln := int(x & 0x7FFF)
			dec := (x & 0x8000) != 0
			if off+2+ln > len(buf) {
				break
			}
			if totalDictBytes+ln > mobiMaxDictExpandedBytes {
				return nil, fmt.Errorf("HUFF/CDIC dictionary size exceeds limit")
			}
			totalDictBytes += ln
			dict = append(dict, dictEntry{val: buf[off+2 : off+2+ln], decompressed: dec})
		}
	}

	var decode func([]byte, []byte, int, int) ([]byte, error)
	decode = func(scratch, in []byte, depth, maxOut int) ([]byte, error) {
		if depth > 32 {
			return nil, fmt.Errorf("HUFF/CDIC recursion limit exceeded")
		}
		var out []byte
		if depth == 0 {
			out = scratch[:0]
			if cap(out) < min(len(in)*2, maxOut) {
				out = make([]byte, 0, min(len(in)*2, maxOut))
			}
		} else {
			out = make([]byte, 0, min(len(in)*2, 64))
		}
		bitLen := len(in) * 8
		for pos := 0; pos < bitLen; {
			bits32 := read32Bits(in, pos)
			entry := table1[bits32>>24]
			codeLen := entry.codeLen
			val := entry.value
			if !entry.found {
				for codeLen < 32 && (bits32>>(32-codeLen)) < table2[codeLen][0] {
					codeLen++
				}
				if codeLen == 0 || codeLen > 32 {
					break
				}
				val = table2[codeLen][1]
			}
			if codeLen == 0 {
				break
			}
			pos += int(codeLen)
			if pos > bitLen {
				break
			}
			code := int(val - (bits32 >> (32 - codeLen)))
			if code < 0 || code >= len(dict) {
				break
			}
			if !dict[code].decompressed {
				expanded, err := decode(nil, dict[code].val, depth+1, min(maxOut, mobiMaxRecordPlainBytes))
				if err != nil {
					return nil, err
				}
				if totalDictBytes+len(expanded) > mobiMaxDictExpandedBytes {
					return nil, fmt.Errorf("HUFF/CDIC dictionary expansion exceeds limit")
				}
				totalDictBytes += len(expanded)
				dict[code] = dictEntry{val: expanded, decompressed: true}
			}
			if len(out)+len(dict[code].val) > maxOut {
				return nil, fmt.Errorf("HUFF/CDIC record output exceeds limit")
			}
			out = append(out, dict[code].val...)
		}
		return out, nil
	}

	return func(scratch, in []byte) ([]byte, error) {
		return decode(scratch, in, 0, mobiMaxRecordPlainBytes)
	}, nil
}

func read32Bits(data []byte, bitPos int) uint32 {
	startByte := bitPos >> 3
	if startByte+8 <= len(data) {
		return uint32(binary.BigEndian.Uint64(data[startByte:]) >> uint(32-(bitPos&7)))
	}
	end := bitPos + 32
	endByte := end >> 3
	var acc uint64
	for i := startByte; i <= endByte; i++ {
		var b byte
		if i < len(data) {
			b = data[i]
		}
		acc = (acc << 8) | uint64(b)
	}
	return uint32((acc >> uint(8-(end&7))) & 0xFFFFFFFF)
}

func getVarLen(data []byte, start int) (int, int) {
	val := 0
	ln := 0
	for i := start; i < len(data) && ln < 4; i++ {
		b := data[i]
		val = (val << 7) | int(b&0x7F)
		ln++
		if b&0x80 != 0 {
			break
		}
	}
	return val, ln
}

func getVarLenFromEnd(data []byte) int {
	start := max(0, len(data)-4)
	val := 0
	for _, b := range data[start:] {
		if b&0x80 != 0 {
			val = 0
		}
		val = (val << 7) | int(b&0x7F)
	}
	return val
}

type indxRow struct {
	nameInt  int
	tag1     int
	tag3     int
	tag4     int
	tag6     [2]int
	tag21    int
	tag6Len  uint8
	hasTag1  bool
	hasTag3  bool
	hasTag21 bool
}

type indxData struct {
	entries []indxRow
	cncx    map[int]string
}

func (b *mobiBook) parseINDX(indxRecordIdx int) (*indxData, error) {
	rec, err := b.loadRelRecord(indxRecordIdx)
	if err != nil || len(rec) < 56 || string(rec[0:4]) != "INDX" {
		return nil, fmt.Errorf("invalid INDX header")
	}
	hdrLen := int(binary.BigEndian.Uint32(rec[4:8]))
	rawNumRecords := binary.BigEndian.Uint32(rec[24:28])
	encoding := binary.BigEndian.Uint32(rec[28:32])
	rawNumCNCX := binary.BigEndian.Uint32(rec[52:56])

	maxRel := max(0, len(b.pdb.offsets)-(b.start+indxRecordIdx+1))
	numRecords := int(min(uint64(rawNumRecords), uint64(maxRel)))
	numCNCX := int(min(uint64(rawNumCNCX), uint64(max(0, maxRel-numRecords))))

	if hdrLen < 0 || hdrLen+12 > len(rec) || string(rec[hdrLen:hdrLen+4]) != "TAGX" {
		return nil, fmt.Errorf("missing TAGX section")
	}
	tagxBuf := rec[hdrLen:]
	tagxLen := int(binary.BigEndian.Uint32(tagxBuf[4:8]))
	numCtrlBytes := int(binary.BigEndian.Uint32(tagxBuf[8:12]))
	if tagxLen < 12 || tagxLen > len(tagxBuf) || numCtrlBytes < 0 {
		return nil, fmt.Errorf("invalid TAGX length")
	}
	numTags := (tagxLen - 12) / 4
	type tagDef struct {
		tag, numValues, mask, end byte
	}
	tagTable := make([]tagDef, 0, numTags)
	for i := range numTags {
		off := 12 + i*4
		tagTable = append(tagTable, tagDef{
			tag:       tagxBuf[off],
			numValues: tagxBuf[off+1],
			mask:      tagxBuf[off+2],
			end:       tagxBuf[off+3],
		})
	}

	cncx := make(map[int]string)
	for i := 0; i < numCNCX; i++ {
		cncxOffset := i * 0x10000
		crec, err := b.loadRelRecord(indxRecordIdx + numRecords + i + 1)
		if err != nil {
			continue
		}
		for pos := 0; pos < len(crec); {
			idx := pos
			valLen, consumed := getVarLen(crec, pos)
			pos += consumed
			if consumed == 0 || pos+valLen > len(crec) {
				break
			}
			cncx[cncxOffset+idx] = mobiparse.DecodeText(crec[pos:pos+valLen], encoding)
			pos += valLen
		}
	}

	type parsedTag struct {
		tag        int
		valueCount int
		valueBytes int
		numValues  int
	}
	var ptags []parsedTag // Scratch for one row; not retained by the index.
	var entries []indxRow
	seenOff := make(map[int]struct{})
	totalValues := 0
	for i := 0; i < numRecords; i++ {
		irec, err := b.loadRelRecord(indxRecordIdx + 1 + i)
		if err != nil || len(irec) < 28 || string(irec[0:4]) != "INDX" {
			continue
		}
		idxt := int(binary.BigEndian.Uint32(irec[20:24]))
		rawCount := binary.BigEndian.Uint32(irec[24:28])
		if idxt < 0 || idxt+4 > len(irec) {
			continue
		}
		count := int(min(uint64(rawCount), uint64((len(irec)-idxt-4)/2)))
		clear(seenOff)
		for j := 0; j < count; j++ {
			offOff := idxt + 4 + 2*j
			if offOff+2 > len(irec) {
				break
			}
			off := int(binary.BigEndian.Uint16(irec[offOff : offOff+2]))
			if off >= len(irec) {
				continue
			}
			if _, dup := seenOff[off]; dup {
				continue
			}
			seenOff[off] = struct{}{}
			if len(entries) >= mobiMaxINDXEntries {
				return nil, fmt.Errorf("INDX entry count exceeds limit")
			}
			nameLen := int(irec[off])
			if off+1+nameLen > len(irec) {
				continue
			}
			nameInt := parseTrimmedASCIIInt(irec[off+1 : off+1+nameLen])
			startPos := off + 1 + nameLen
			pos := startPos + numCtrlBytes
			if pos > len(irec) {
				continue
			}

			ptags = ptags[:0]
			ctrlIdx := 0
			for _, td := range tagTable {
				if td.end&1 != 0 {
					ctrlIdx++
					continue
				}
				if ctrlIdx >= numCtrlBytes || startPos+ctrlIdx >= len(irec) {
					break
				}
				if td.mask == 0 {
					continue
				}
				val := irec[startPos+ctrlIdx] & td.mask
				if val == td.mask {
					if bits.OnesCount8(td.mask) > 1 {
						vBytes, consumed := getVarLen(irec, pos)
						pos += consumed
						ptags = append(ptags, parsedTag{
							tag:        int(td.tag),
							valueCount: -1,
							valueBytes: vBytes,
							numValues:  int(td.numValues),
						})
					} else {
						ptags = append(ptags, parsedTag{
							tag:        int(td.tag),
							valueCount: 1,
							numValues:  int(td.numValues),
						})
					}
				} else {
					shift := bits.TrailingZeros8(td.mask)
					ptags = append(ptags, parsedTag{
						tag:        int(td.tag),
						valueCount: int(val >> shift),
						numValues:  int(td.numValues),
					})
				}
			}

			row := indxRow{nameInt: nameInt}
			for _, pt := range ptags {
				recordVal := func(idx, v int) {
					switch pt.tag {
					case 1:
						if idx == 0 {
							row.tag1 = v
							row.hasTag1 = true
						}
					case 3:
						if idx == 0 {
							row.tag3 = v
							row.hasTag3 = true
						}
					case 4:
						if idx == 0 {
							row.tag4 = v
						}
					case 6:
						if idx < 2 {
							row.tag6[idx] = v
							row.tag6Len = uint8(idx + 1)
						}
					case 21:
						if idx == 0 {
							row.tag21 = v
							row.hasTag21 = true
						}
					}
				}
				valIdx := 0
				if pt.valueCount >= 0 {
					for k := 0; k < pt.valueCount*pt.numValues && pos < len(irec); k++ {
						v, consumed := getVarLen(irec, pos)
						if consumed == 0 {
							break
						}
						totalValues++
						if totalValues > mobiMaxINDXTagValues {
							return nil, fmt.Errorf("INDX tag value count exceeds limit")
						}
						recordVal(valIdx, v)
						valIdx++
						pos += consumed
					}
				} else {
					consumedTotal := 0
					for consumedTotal < pt.valueBytes && pos < len(irec) {
						v, consumed := getVarLen(irec, pos)
						if consumed == 0 {
							break
						}
						totalValues++
						if totalValues > mobiMaxINDXTagValues {
							return nil, fmt.Errorf("INDX tag value count exceeds limit")
						}
						recordVal(valIdx, v)
						valIdx++
						pos += consumed
						consumedTotal += consumed
					}
				}
			}
			entries = append(entries, row)
		}
	}

	return &indxData{entries: entries, cncx: cncx}, nil
}
