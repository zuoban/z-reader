package bookrender

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"html"
	"io"
	"math/bits"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"

	xhtml "golang.org/x/net/html"
)

const (
	mobiNoIndex              = 0xFFFFFFFF
	mobiPalmDBHeaderLen      = 78
	mobiMaxTextBytes         = 128 * 1024 * 1024
	mobiMaxRecordPlainBytes  = 4 * 1024 * 1024
	mobiMaxDictExpandedBytes = 16 * 1024 * 1024
	mobiMaxTOCDepth          = 16
)

var (
	mobiPagebreakRe     = regexp.MustCompile(`(?i)<\s*(?:mbp:)?pagebreak[^>]*>`)
	mobiFileposAttrRe   = regexp.MustCompile(`(?i)<[^<>]+\bfilepos\s*=\s*['"]?(\d+)['"]?[^<>]*>`)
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
	if size < mobiPalmDBHeaderLen {
		return nil, fmt.Errorf("file too small for PalmDB header")
	}
	header, err := readAtExact(r, 0, mobiPalmDBHeaderLen)
	if err != nil {
		return nil, err
	}
	magic := string(header[60:68])
	if magic != "BOOKMOBI" && magic != "TEXtREAd" {
		return nil, fmt.Errorf("unsupported PalmDB magic %q", magic)
	}
	numRecords := int(binary.BigEndian.Uint16(header[76:78]))
	if numRecords <= 0 {
		return nil, fmt.Errorf("PalmDB has no records")
	}
	tableBytes := int64(numRecords) * 8
	if int64(mobiPalmDBHeaderLen)+tableBytes > size {
		return nil, fmt.Errorf("PalmDB record table out of bounds")
	}
	table, err := readAtExact(r, mobiPalmDBHeaderLen, int(tableBytes))
	if err != nil {
		return nil, err
	}
	offsets := make([]int64, numRecords)
	for i := range numRecords {
		offsets[i] = int64(binary.BigEndian.Uint32(table[i*8 : i*8+4]))
	}
	rawName := header[:32]
	if nul := bytes.IndexByte(rawName, 0); nul >= 0 {
		rawName = rawName[:nul]
	}
	return &pdbReader{
		r:        r,
		fileSize: size,
		name:     string(rawName),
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
	return readAtExact(p.r, start, int(length))
}

func readAtExact(r io.ReaderAt, offset int64, length int) ([]byte, error) {
	buf := make([]byte, length)
	n, err := r.ReadAt(buf, offset)
	if n == length && (err == nil || err == io.EOF) {
		return buf, nil
	}
	if err != nil {
		return nil, err
	}
	return nil, io.ErrUnexpectedEOF
}

type mobiHeaders struct {
	compression    uint16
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
			h.fullName = decodeMOBIString(rec[off:off+ln], h.encoding)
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
	if start+12 > uint64(len(rec)) || string(rec[start:start+4]) != "EXTH" {
		return
	}
	exthLen := uint64(binary.BigEndian.Uint32(rec[start+4 : start+8]))
	count := binary.BigEndian.Uint32(rec[start+8 : start+12])
	end := uint64(len(rec))
	if exthLen >= 12 && exthLen <= uint64(len(rec))-start {
		end = start + exthLen
	}
	pos := start + 12
	for i := uint32(0); i < count && pos+8 <= end; i++ {
		recType := binary.BigEndian.Uint32(rec[pos : pos+4])
		recLen := uint64(binary.BigEndian.Uint32(rec[pos+4 : pos+8]))
		if recLen < 8 || recLen > end-pos {
			break
		}
		data := rec[pos+8 : pos+recLen]
		switch recType {
		case 100:
			if a := strings.TrimSpace(html.UnescapeString(decodeMOBIString(data, h.encoding))); a != "" {
				h.exthAuthors = append(h.exthAuthors, a)
			}
		case 121:
			if len(data) == 4 {
				h.kf8Boundary = binary.BigEndian.Uint32(data)
			}
		case 503:
			if t := strings.TrimSpace(html.UnescapeString(decodeMOBIString(data, h.encoding))); t != "" && h.exthTitle == "" {
				h.exthTitle = t
			}
		case 524:
			if l := strings.TrimSpace(decodeMOBIString(data, h.encoding)); l != "" && h.exthLanguage == "" {
				h.exthLanguage = l
			}
		case 527:
			if d := strings.ToLower(strings.TrimSpace(decodeMOBIString(data, h.encoding))); d == "rtl" || d == "ltr" {
				h.exthDir = d
			}
		}
		pos += recLen
	}
}

type mobiBook struct {
	pdb           *pdbReader
	start         int
	resourceStart uint32
	headers       *mobiHeaders
	isKF8         bool
	decompress    func([]byte) ([]byte, error)
	rawText       []byte

	// MOBI6 fields
	mobi6Sections []mobi6Section
	mobi6Filepos  []int

	// KF8 fields
	kf8FDST  [][2]int
	kf8Skels []kf8SkelEntry
	kf8Frags []kf8FragEntry
	kf8Secs  []kf8Section
}

type mobi6Section struct {
	start int
	end   int
}

type kf8SkelEntry struct {
	index   int
	name    string
	numFrag int
	offset  int
	length  int
}

type kf8FragEntry struct {
	insertOffset int
	selector     string
	index        int
	offset       int
	length       int
}

type kf8Section struct {
	skel  kf8SkelEntry
	frags []kf8FragEntry
	size  int
}

func openMOBIBook(r io.ReaderAt, size int64) (*mobiBook, error) {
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
	// Crucial: resourceStart from Record 0 is the global PDB record index for embedded images
	// even in combo MOBI6+KF8 files.
	resourceStart := hdr.resourceStart
	start := 0
	isKF8 := hdr.version >= 8

	if !isKF8 && hdr.kf8Boundary != mobiNoIndex && int(hdr.kf8Boundary) > 0 && int(hdr.kf8Boundary) < len(pdb.offsets) {
		if kf8Rec, recErr := pdb.loadRecord(int(hdr.kf8Boundary)); recErr == nil {
			if kf8Hdr, parseErr := parseMOBIHeaders(kf8Rec); parseErr == nil && kf8Hdr.version >= 8 {
				if kf8Hdr.exthTitle == "" {
					kf8Hdr.exthTitle = hdr.exthTitle
				}
				if len(kf8Hdr.exthAuthors) == 0 {
					kf8Hdr.exthAuthors = hdr.exthAuthors
				}
				if resourceStart == mobiNoIndex {
					resourceStart = kf8Hdr.resourceStart
				}
				hdr = kf8Hdr
				start = int(hdr.kf8Boundary)
				isKF8 = true
			}
		}
	}

	if hdr.encryption != 0 {
		return nil, fmt.Errorf("encrypted DRM MOBI/AZW3 files are not supported")
	}

	book := &mobiBook{
		pdb:           pdb,
		start:         start,
		resourceStart: resourceStart,
		headers:       hdr,
		isKF8:         isKF8,
	}

	switch hdr.compression {
	case 1:
		book.decompress = func(b []byte) ([]byte, error) { return b, nil }
	case 2:
		book.decompress = decompressPalmDOC
	case 17480:
		fn, err := buildHuffCDICDecompressor(book)
		if err != nil {
			return nil, err
		}
		book.decompress = fn
	default:
		return nil, fmt.Errorf("unsupported MOBI compression %d", hdr.compression)
	}

	if err := book.loadAllTextRecords(); err != nil {
		return nil, err
	}

	if book.isKF8 {
		if err := book.initKF8(); err != nil {
			return nil, err
		}
	} else {
		book.initMOBI6()
	}

	return book, nil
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
	for i := 0; i < int(b.headers.numTextRecords); i++ {
		rec, err := b.loadRelRecord(i + 1)
		if err != nil {
			return fmt.Errorf("load MOBI text record %d: %w", i, err)
		}
		trimmed := b.stripTrailingEntries(rec)
		plain, err := b.decompress(trimmed)
		if err != nil {
			return fmt.Errorf("decompress MOBI text record %d: %w", i, err)
		}
		if buf.Len()+len(plain) > mobiMaxTextBytes {
			return fmt.Errorf("MOBI decompressed content exceeds size limit")
		}
		buf.Write(plain)
	}
	b.rawText = buf.Bytes()
	return nil
}

func (b *mobiBook) initMOBI6() {
	matches := mobiPagebreakRe.FindAllIndex(b.rawText, -1)
	starts := make([]int, 0, len(matches)+1)
	starts = append(starts, 0)
	for _, m := range matches {
		if m[0] > starts[len(starts)-1] {
			starts = append(starts, m[0])
		}
	}
	b.mobi6Sections = make([]mobi6Section, 0, len(starts))
	for i, s := range starts {
		e := len(b.rawText)
		if i+1 < len(starts) {
			e = starts[i+1]
		}
		b.mobi6Sections = append(b.mobi6Sections, mobi6Section{start: s, end: e})
	}
	if len(b.mobi6Sections) == 0 {
		b.mobi6Sections = []mobi6Section{{start: 0, end: len(b.rawText)}}
	}

	seen := make(map[int]struct{})
	for _, m := range mobiFileposAttrRe.FindAllSubmatch(b.rawText, -1) {
		if len(m) < 2 {
			continue
		}
		if fp, err := strconv.Atoi(string(m[1])); err == nil && fp >= 0 && fp < len(b.rawText) {
			seen[fp] = struct{}{}
		}
	}
	b.mobi6Filepos = make([]int, 0, len(seen))
	for fp := range seen {
		b.mobi6Filepos = append(b.mobi6Filepos, fp)
	}
	sort.Ints(b.mobi6Filepos)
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

	for i, row := range skelIdx.entries {
		numFrag := firstInt(row.tags[1])
		off := firstInt(row.tags[6])
		ln := secondInt(row.tags[6])
		b.kf8Skels = append(b.kf8Skels, kf8SkelEntry{
			index:   i,
			name:    row.name,
			numFrag: numFrag,
			offset:  off,
			length:  ln,
		})
	}
	for _, row := range fragIdx.entries {
		insOff, _ := strconv.Atoi(strings.TrimSpace(row.name))
		sel := fragIdx.cncx[firstInt(row.tags[2])]
		b.kf8Frags = append(b.kf8Frags, kf8FragEntry{
			insertOffset: insOff,
			selector:     sel,
			index:        firstInt(row.tags[4]),
			offset:       firstInt(row.tags[6]),
			length:       secondInt(row.tags[6]),
		})
	}

	fragPos := 0
	for _, skel := range b.kf8Skels {
		end := min(fragPos+skel.numFrag, len(b.kf8Frags))
		frags := b.kf8Frags[fragPos:end]
		fragPos = end
		secSize := skel.length
		for _, f := range frags {
			secSize += f.length
		}
		if len(frags) == 0 && secSize == 0 {
			continue
		}
		b.kf8Secs = append(b.kf8Secs, kf8Section{
			skel:  skel,
			frags: frags,
			size:  secSize,
		})
	}

	if len(b.kf8Secs) == 0 {
		b.isKF8 = false
		b.initMOBI6()
	}
	return nil
}

func (b *mobiBook) buildManifest(bookID, contentHash, format, fallbackTitle, fallbackAuthor string) *BookManifest {
	title := b.headers.exthTitle
	if title == "" {
		title = strings.TrimSpace(html.UnescapeString(b.headers.fullName))
	}
	if title == "" {
		title = strings.TrimSpace(decodeWindows1252([]byte(b.pdb.name)))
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

func (b *mobiBook) extractTOC() []ManifestTOCItem {
	// 1. Try INDX/NCX table.
	if b.headers.indx != mobiNoIndex {
		if idxData, err := b.parseINDX(int(b.headers.indx)); err == nil && len(idxData.entries) > 0 {
			type rawNCX struct {
				index        int
				offset       int
				label        string
				headingLevel int
				pos          []int
				parent       int
				hasParent    bool
			}
			items := make([]rawNCX, 0, len(idxData.entries))
			for i, row := range idxData.entries {
				label := strings.TrimSpace(html.UnescapeString(idxData.cncx[firstInt(row.tags[3])]))
				parent, hasParent := -1, false
				if vals := row.tags[21]; len(vals) > 0 {
					parent = vals[0]
					hasParent = true
				}
				items = append(items, rawNCX{
					index:        i,
					offset:       firstInt(row.tags[1]),
					label:        label,
					headingLevel: firstInt(row.tags[4]),
					pos:          row.tags[6],
					parent:       parent,
					hasParent:    hasParent,
				})
			}

			toTOC := func(r rawNCX) (ManifestTOCItem, bool) {
				if r.label == "" {
					return ManifestTOCItem{}, false
				}
				if b.isKF8 && len(r.pos) >= 2 {
					secIdx, anchor := b.resolveKF8Pos(r.pos[0], r.pos[1])
					if secIdx >= 0 {
						return ManifestTOCItem{
							Label:   r.label,
							Href:    formatSectionTarget(secIdx, anchor),
							Section: secIdx,
							Anchor:  anchor,
						}, true
					}
				}
				if !b.isKF8 {
					secIdx := b.sectionForFilepos(r.offset)
					anchor := fmt.Sprintf("filepos%d", r.offset)
					return ManifestTOCItem{
						Label:   r.label,
						Href:    formatSectionTarget(secIdx, anchor),
						Section: secIdx,
						Anchor:  anchor,
					}, true
				}
				return ManifestTOCItem{}, false
			}

			visited := make(map[int]bool, len(items))
			var buildTree func(parentIdx, depth int) []ManifestTOCItem
			buildTree = func(parentIdx, depth int) []ManifestTOCItem {
				if depth > mobiMaxTOCDepth {
					return nil
				}
				var out []ManifestTOCItem
				for _, item := range items {
					if visited[item.index] {
						continue
					}
					if parentIdx == -1 {
						if item.hasParent && item.parent >= 0 && item.parent != item.index {
							continue
						}
					} else if !item.hasParent || item.parent != parentIdx {
						continue
					}
					visited[item.index] = true
					node, ok := toTOC(item)
					sub := buildTree(item.index, depth+1)
					if ok {
						node.Subitems = sub
						out = append(out, node)
					} else if len(sub) > 0 {
						out = append(out, sub...)
					}
				}
				return out
			}

			if tree := buildTree(-1, 0); len(tree) > 0 {
				return tree
			}
			// Fallback flat list if heading levels were non-standard.
			var flat []ManifestTOCItem
			for _, item := range items {
				if node, ok := toTOC(item); ok {
					flat = append(flat, node)
				}
			}
			if len(flat) > 0 {
				return flat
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
										anchor := "filepos" + fpStr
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

func (b *mobiBook) sectionForFilepos(fp int) int {
	for i, sec := range b.mobi6Sections {
		if fp < sec.end {
			return i
		}
	}
	if len(b.mobi6Sections) == 0 {
		return 0
	}
	return len(b.mobi6Sections) - 1
}

func (b *mobiBook) mobi6SectionHTML(sectionIndex int) string {
	sec := b.mobi6Sections[sectionIndex]
	raw := b.rawText[sec.start:sec.end]

	// Insert <a id="filepos..."></a> at byte offsets referenced in the book.
	var local []int
	for _, fp := range b.mobi6Filepos {
		if fp >= sec.start && fp < sec.end {
			local = append(local, fp)
		}
	}
	if len(local) > 0 {
		var rebuilt bytes.Buffer
		prev := 0
		for _, fp := range local {
			off := fp - sec.start
			if off < prev || off > len(raw) {
				continue
			}
			rebuilt.Write(raw[prev:off])
			rebuilt.WriteString(fmt.Sprintf(`<a id="filepos%d"></a>`, fp))
			prev = off
		}
		rebuilt.Write(raw[prev:])
		raw = rebuilt.Bytes()
	}

	decoded := decodeMOBIString(raw, b.headers.encoding)
	return mobiPagebreakRe.ReplaceAllString(decoded, "")
}

func (b *mobiBook) kf8SectionHTML(sectionIndex int) string {
	sec := b.kf8Secs[sectionIndex]
	skelEnd := min(sec.skel.offset+sec.skel.length, len(b.rawText))
	if sec.skel.offset < 0 || sec.skel.offset > len(b.rawText) || skelEnd < sec.skel.offset {
		return ""
	}
	skeleton := append([]byte(nil), b.rawText[sec.skel.offset:skelEnd]...)
	fragBase := sec.skel.offset + sec.skel.length
	inserted := 0
	for _, frag := range sec.frags {
		insOff := frag.insertOffset - sec.skel.offset + inserted
		if insOff < 0 {
			insOff = 0
		}
		if insOff > len(skeleton) {
			insOff = len(skeleton)
		}
		fStart := fragBase + frag.offset
		fEnd := min(fStart+frag.length, len(b.rawText))
		if fStart < 0 || fStart > len(b.rawText) || fEnd < fStart {
			continue
		}
		fragRaw := b.rawText[fStart:fEnd]
		if int64(len(skeleton)+len(fragRaw)) > maxEPUBTextEntryBytes {
			break
		}
		next := make([]byte, 0, len(skeleton)+len(fragRaw))
		next = append(next, skeleton[:insOff]...)
		next = append(next, fragRaw...)
		next = append(next, skeleton[insOff:]...)
		skeleton = next
		inserted += len(fragRaw)
	}
	return decodeMOBIString(skeleton, b.headers.encoding)
}

func (b *mobiBook) resolveKF8Pos(fid, off int) (int, string) {
	for secIdx, sec := range b.kf8Secs {
		for _, frag := range sec.frags {
			if frag.index != fid {
				continue
			}
			fragBase := sec.skel.offset + sec.skel.length + frag.offset
			start := fragBase + off
			end := min(fragBase+frag.length, len(b.rawText))
			if start >= 0 && start < end {
				snippet := decodeMOBIString(b.rawText[start:min(start+256, end)], b.headers.encoding)
				if m := kf8FragAttrRe.FindStringSubmatch(snippet); len(m) >= 3 {
					return secIdx, m[2]
				}
			}
			return secIdx, ""
		}
	}
	return -1, ""
}

func (b *mobiBook) renderSection(bookID, versionTag string, sectionIndex int) (*SectionCachePayload, error) {
	if b.isKF8 {
		if sectionIndex < 0 || sectionIndex >= len(b.kf8Secs) {
			return nil, ErrSectionNotFound
		}
		rawHTML := b.kf8SectionHTML(sectionIndex)
		var extraCSS []string

		// Rewrite kindle:flow / kindle:embed URIs before HTML parsing.
		rawHTML = kindleResourceRe.ReplaceAllStringFunc(rawHTML, func(match string) string {
			sub := kindleResourceRe.FindStringSubmatch(match)
			if len(sub) < 3 {
				return match
			}
			resType := strings.ToLower(sub[1])
			idVal, err := strconv.ParseInt(sub[2], 32, 64)
			if err != nil {
				return ""
			}
			mimeType := ""
			if len(sub) >= 4 {
				mimeType = strings.ToLower(sub[3])
			}
			if resType == "flow" {
				if strings.Contains(mimeType, "css") {
					if cssBytes := b.loadKF8Flow(int(idVal)); len(cssBytes) > 0 {
						extraCSS = append(extraCSS, decodeMOBIString(cssBytes, b.headers.encoding))
					}
					return ""
				}
				return ""
			}
			// embed: 1-based resource index
			if idVal <= 0 {
				return ""
			}
			return buildResourceURL(bookID, fmt.Sprintf("mobi-res/%d", idVal-1), versionTag)
		})

		bookResourcePrefix := "/api/books/" + url.PathEscape(bookID) + "/resources/"
		opts := SanitizeOptions{
			DocumentPath: fmt.Sprintf("kf8-%d", sectionIndex),
			ExtraCSS:     extraCSS,
			ResolveResource: func(_, rawRef string) string {
				if strings.HasPrefix(rawRef, bookResourcePrefix) {
					return rawRef
				}
				if sub := kindleResourceRe.FindStringSubmatch(rawRef); len(sub) >= 3 && strings.EqualFold(sub[1], "embed") {
					if idVal, err := strconv.ParseInt(sub[2], 32, 64); err == nil && idVal > 0 {
						return buildResourceURL(bookID, fmt.Sprintf("mobi-res/%d", idVal-1), versionTag)
					}
				}
				return ""
			},
			ResolveHref: func(_, rawHref string) string {
				trimmed := strings.TrimSpace(rawHref)
				if strings.HasPrefix(trimmed, "#") {
					return formatSectionTarget(sectionIndex, strings.TrimPrefix(trimmed, "#"))
				}
				if sub := kindlePosRe.FindStringSubmatch(trimmed); len(sub) >= 3 {
					fid, err1 := strconv.ParseInt(sub[1], 32, 64)
					off, err2 := strconv.ParseInt(sub[2], 32, 64)
					if err1 == nil && err2 == nil {
						if secIdx, anchor := b.resolveKF8Pos(int(fid), int(off)); secIdx >= 0 {
							return formatSectionTarget(secIdx, anchor)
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
	rawHTML = mobiRecindexTagRe.ReplaceAllStringFunc(rawHTML, func(match string) string {
		sub := mobiRecindexTagRe.FindStringSubmatch(match)
		if len(sub) < 4 {
			return match
		}
		idx, err := strconv.Atoi(sub[2])
		if err != nil || idx <= 0 {
			return match
		}
		src := buildResourceURL(bookID, fmt.Sprintf("mobi-res/%d", idx-1), versionTag)
		return sub[1] + `src="` + src + `"` + sub[3]
	})
	// Rewrite <a filepos="N"> -> <a href="filepos:N">
	rawHTML = mobiFileposAnchorRe.ReplaceAllString(rawHTML, `${1}href="filepos:${2}"${3}`)

	bookResourcePrefix := "/api/books/" + url.PathEscape(bookID) + "/resources/"
	opts := SanitizeOptions{
		DocumentPath: fmt.Sprintf("mobi-%d", sectionIndex),
		ExtraCSS:     []string{"blockquote { margin-inline-start: 1em; }"},
		ResolveResource: func(_, rawRef string) string {
			if strings.HasPrefix(rawRef, bookResourcePrefix) {
				return rawRef
			}
			return ""
		},
		ResolveHref: func(_, rawHref string) string {
			trimmed := strings.TrimSpace(rawHref)
			if strings.HasPrefix(trimmed, "#") {
				return formatSectionTarget(sectionIndex, strings.TrimPrefix(trimmed, "#"))
			}
			if strings.HasPrefix(strings.ToLower(trimmed), "filepos:") {
				fpStr := strings.TrimSpace(trimmed[len("filepos:"):])
				if fp, err := strconv.Atoi(fpStr); err == nil {
					secIdx := b.sectionForFilepos(fp)
					return formatSectionTarget(secIdx, "filepos"+fpStr)
				}
			}
			return ""
		},
	}
	return SanitizeAndIndexChapter(sectionIndex, rawHTML, opts)
}

func (b *mobiBook) loadKF8Flow(index int) []byte {
	if index < 0 || index >= len(b.kf8FDST) {
		return nil
	}
	span := b.kf8FDST[index]
	if span[0] < 0 || span[1] <= span[0] || span[1] > len(b.rawText) {
		return nil
	}
	return b.rawText[span[0]:span[1]]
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

func decompressPalmDOC(in []byte) ([]byte, error) {
	out := make([]byte, 0, len(in)*2)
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
			for range length {
				out = append(out, out[len(out)-distance])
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

func buildHuffCDICDecompressor(book *mobiBook) (func([]byte) ([]byte, error), error) {
	huffIdx := int(book.headers.huffcdic)
	numRecords := int(book.headers.numHuffcdic)
	if huffIdx < 0 || numRecords < 2 {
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
	for i := 1; i < numRecords; i++ {
		rec, err := book.loadRelRecord(huffIdx + i)
		if err != nil || len(rec) < 16 || string(rec[0:4]) != "CDIC" {
			return nil, fmt.Errorf("invalid CDIC record %d", i)
		}
		hdrLen := int(binary.BigEndian.Uint32(rec[4:8]))
		totalEntries := int(binary.BigEndian.Uint32(rec[8:12]))
		codeLen := binary.BigEndian.Uint32(rec[12:16])
		if hdrLen > len(rec) || codeLen > 24 {
			return nil, fmt.Errorf("invalid CDIC dimensions")
		}
		buf := rec[hdrLen:]
		n := min(1<<codeLen, totalEntries-len(dict))
		for j := 0; j < n && j*2+2 <= len(buf); j++ {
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
			val := append([]byte(nil), buf[off+2:off+2+ln]...)
			dict = append(dict, dictEntry{val: val, decompressed: dec})
		}
	}

	totalDictBytes := 0
	for _, entry := range dict {
		totalDictBytes += len(entry.val)
	}

	var decode func([]byte, int, int) ([]byte, error)
	decode = func(in []byte, depth, maxOut int) ([]byte, error) {
		if depth > 32 {
			return nil, fmt.Errorf("HUFF/CDIC recursion limit exceeded")
		}
		var out bytes.Buffer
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
				expanded, err := decode(dict[code].val, depth+1, min(maxOut, mobiMaxRecordPlainBytes))
				if err != nil {
					return nil, err
				}
				if totalDictBytes+len(expanded) > mobiMaxDictExpandedBytes {
					return nil, fmt.Errorf("HUFF/CDIC dictionary expansion exceeds limit")
				}
				totalDictBytes += len(expanded)
				dict[code] = dictEntry{val: expanded, decompressed: true}
			}
			if out.Len()+len(dict[code].val) > maxOut {
				return nil, fmt.Errorf("HUFF/CDIC record output exceeds limit")
			}
			out.Write(dict[code].val)
		}
		return out.Bytes(), nil
	}

	return func(in []byte) ([]byte, error) {
		return decode(in, 0, mobiMaxRecordPlainBytes)
	}, nil
}

func read32Bits(data []byte, bitPos int) uint32 {
	startByte := bitPos >> 3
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
	name string
	tags map[int][]int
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

	if hdrLen+12 > len(rec) || string(rec[hdrLen:hdrLen+4]) != "TAGX" {
		return nil, fmt.Errorf("missing TAGX section")
	}
	tagxBuf := rec[hdrLen:]
	tagxLen := int(binary.BigEndian.Uint32(tagxBuf[4:8]))
	numCtrlBytes := int(binary.BigEndian.Uint32(tagxBuf[8:12]))
	if tagxLen < 12 || tagxLen > len(tagxBuf) {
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
	cncxOffset := 0
	for i := 0; i < numCNCX; i++ {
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
			cncx[cncxOffset+idx] = decodeMOBIString(crec[pos:pos+valLen], encoding)
			pos += valLen
		}
		cncxOffset += 0x10000
	}

	var entries []indxRow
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
		for j := 0; j < count; j++ {
			offOff := idxt + 4 + 2*j
			if offOff+2 > len(irec) {
				break
			}
			off := int(binary.BigEndian.Uint16(irec[offOff : offOff+2]))
			if off >= len(irec) {
				continue
			}
			nameLen := int(irec[off])
			if off+1+nameLen > len(irec) {
				continue
			}
			name := string(irec[off+1 : off+1+nameLen])
			startPos := off + 1 + nameLen
			pos := startPos + numCtrlBytes
			if pos > len(irec) {
				continue
			}

			type parsedTag struct {
				tag        int
				valueCount int
				valueBytes int
				numValues  int
			}
			var ptags []parsedTag
			ctrlIdx := 0
			for _, td := range tagTable {
				if td.end&1 != 0 {
					ctrlIdx++
					continue
				}
				if startPos+ctrlIdx >= len(irec) {
					break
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

			tagMap := make(map[int][]int, len(ptags))
			for _, pt := range ptags {
				var vals []int
				if pt.valueCount >= 0 {
					for k := 0; k < pt.valueCount*pt.numValues && pos < len(irec); k++ {
						v, consumed := getVarLen(irec, pos)
						if consumed == 0 {
							break
						}
						vals = append(vals, v)
						pos += consumed
					}
				} else {
					consumedTotal := 0
					for consumedTotal < pt.valueBytes && pos < len(irec) {
						v, consumed := getVarLen(irec, pos)
						if consumed == 0 {
							break
						}
						vals = append(vals, v)
						pos += consumed
						consumedTotal += consumed
					}
				}
				tagMap[pt.tag] = vals
			}
			entries = append(entries, indxRow{name: name, tags: tagMap})
		}
	}

	return &indxData{entries: entries, cncx: cncx}, nil
}

func firstInt(vals []int) int {
	if len(vals) == 0 {
		return 0
	}
	return vals[0]
}

func secondInt(vals []int) int {
	if len(vals) < 2 {
		return 0
	}
	return vals[1]
}

var win1252Table = [32]rune{
	0x20AC, 0x0081, 0x201A, 0x0192, 0x201E, 0x2026, 0x2020, 0x2021,
	0x02C6, 0x2030, 0x0160, 0x2039, 0x0152, 0x008D, 0x017D, 0x008F,
	0x0090, 0x2018, 0x2019, 0x201C, 0x201D, 0x2022, 0x2013, 0x2014,
	0x02DC, 0x2122, 0x0161, 0x203A, 0x0153, 0x009D, 0x017E, 0x0178,
}

func decodeMOBIString(data []byte, encoding uint32) string {
	if len(data) == 0 {
		return ""
	}
	switch encoding {
	case 65001:
		if utf8.Valid(data) {
			return string(data)
		}
		return strings.ToValidUTF8(string(data), "")
	case 1252:
		return decodeWindows1252(data)
	default:
		if utf8.Valid(data) {
			return string(data)
		}
		return decodeWindows1252(data)
	}
}

func decodeWindows1252(data []byte) string {
	var b strings.Builder
	b.Grow(len(data))
	for _, ch := range data {
		switch {
		case ch == 0:
			continue
		case ch < 0x80 || ch >= 0xA0:
			b.WriteRune(rune(ch))
		default:
			b.WriteRune(win1252Table[ch-0x80])
		}
	}
	return b.String()
}
