package handlers

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"io"
	"os"
	"strings"
	"unicode"
	"unicode/utf8"

	"z-reader/backend/internal/mobiparse"
)

const (
	mobiPalmDOCHeaderSize    = 16
	mobiMaxHeaderRecordBytes = 4 * 1024 * 1024
	mobiMaxCoverBytes        = maxEPUBCoverBytes
	mobiEncodingUTF8         = 65001
	mobiEncodingCP1252       = 1252
	mobiNoIndex              = 0xFFFFFFFF
	mobiEXTHFlagPresent      = 0x40

	exthTypeAuthor       = 100
	exthTypeKF8Boundary  = 121
	exthTypeCoverOffset  = 201
	exthTypeThumbOffset  = 202
	exthTypeUpdatedTitle = 503
)

type palmDBHeader struct {
	name          string
	recordOffsets []int64
	fileSize      int64
}

type mobiHeaderInfo struct {
	title           string
	authors         []string
	fullName        string
	firstImageIndex uint32
	hasFirstImage   bool
	coverOffset     uint32
	hasCoverOffset  bool
	thumbOffset     uint32
	hasThumbOffset  bool
	kf8Boundary     uint32
	hasKF8Boundary  bool
}

func extractMOBIPreview(file *os.File) (*epubMetadata, []byte, string, error) {
	info, err := file.Stat()
	if err != nil {
		return &epubMetadata{}, nil, "", nil
	}
	meta, coverData, contentType := extractMOBIPreviewFromReaderAt(file, info.Size())
	return meta, coverData, contentType, nil
}

func extractMOBICover(file *os.File) ([]byte, string, error) {
	info, err := file.Stat()
	if err != nil {
		return nil, "", err
	}
	_, coverData, contentType := extractMOBIPreviewFromReaderAt(file, info.Size())
	if len(coverData) == 0 || contentType == "" {
		return nil, "", fmt.Errorf("封面不存在")
	}
	return coverData, contentType, nil
}

func extractMOBIPreviewFromReaderAt(r io.ReaderAt, fileSize int64) (*epubMetadata, []byte, string) {
	meta := &epubMetadata{}
	pdb, ok := readPalmDBHeader(r, fileSize)
	if !ok {
		return meta, nil, ""
	}

	info, ok := readAndParseMOBIHeaderRecord(r, pdb, 0)
	if !ok {
		if fallback := sanitizeExtractedMetadataValue(mobiparse.DecodeWindows1252([]byte(pdb.name)), maxBookTitleRunes); fallback != "" {
			meta.Title = fallback
		}
		return meta, nil, ""
	}

	coverData, contentType, _ := extractMOBICoverFromPalmDB(r, pdb, info)

	// Combo MOBI6+KF8 files can store updated metadata or images in the KF8 boundary record.
	if info.hasKF8Boundary && info.kf8Boundary > 0 && int64(info.kf8Boundary) < int64(len(pdb.recordOffsets)) &&
		(info.title == "" || len(info.authors) == 0 || len(coverData) == 0) {
		if kf8Info, kf8OK := readAndParseMOBIHeaderRecord(r, pdb, int(info.kf8Boundary)); kf8OK {
			if info.title == "" {
				info.title = kf8Info.title
			}
			if info.fullName == "" {
				info.fullName = kf8Info.fullName
			}
			if len(info.authors) == 0 {
				info.authors = kf8Info.authors
			}
			if len(coverData) == 0 {
				coverData, contentType, _ = extractMOBICoverFromPalmDB(r, pdb, kf8Info)
			}
		}
	}

	switch {
	case info.title != "":
		meta.Title = info.title
	case info.fullName != "":
		meta.Title = info.fullName
	default:
		meta.Title = sanitizeExtractedMetadataValue(mobiparse.DecodeWindows1252([]byte(pdb.name)), maxBookTitleRunes)
	}
	if len(info.authors) > 0 {
		meta.Author = sanitizeExtractedMetadataValue(strings.Join(info.authors, ", "), maxBookAuthorRunes)
	}

	return meta, coverData, contentType
}

func readPalmDBHeader(r io.ReaderAt, fileSize int64) (*palmDBHeader, bool) {
	if r == nil {
		return nil, false
	}
	header, err := mobiparse.ReadPalmDBHeader(r, fileSize)
	if err != nil {
		return nil, false
	}
	offsets, err := header.ReadRecordOffsets(r, fileSize)
	if err != nil {
		return nil, false
	}
	return &palmDBHeader{
		name:          header.Name,
		recordOffsets: offsets,
		fileSize:      fileSize,
	}, true
}

func (h *palmDBHeader) recordRange(index int) (int64, int64, bool) {
	if h == nil || index < 0 || index >= len(h.recordOffsets) {
		return 0, 0, false
	}
	tableEnd := int64(mobiparse.PalmDBHeaderSize + len(h.recordOffsets)*mobiparse.PalmDBRecordEntrySize)
	start := h.recordOffsets[index]
	if start < tableEnd || start >= h.fileSize {
		return 0, 0, false
	}
	end := h.fileSize
	if index+1 < len(h.recordOffsets) {
		nextStart := h.recordOffsets[index+1]
		if nextStart < start || nextStart > h.fileSize {
			return 0, 0, false
		}
		end = nextStart
	}
	size := end - start
	if size <= 0 {
		return 0, 0, false
	}
	return start, size, true
}

func readAndParseMOBIHeaderRecord(r io.ReaderAt, pdb *palmDBHeader, recordIndex int) (*mobiHeaderInfo, bool) {
	start, size, ok := pdb.recordRange(recordIndex)
	if !ok {
		return nil, false
	}
	readLen := min(size, int64(mobiMaxHeaderRecordBytes))
	rec0, err := readExactAt(r, start, int(readLen))
	if err != nil {
		return nil, false
	}
	return parseMOBIRecord0(rec0)
}

func parseMOBIRecord0(rec0 []byte) (*mobiHeaderInfo, bool) {
	if len(rec0) < mobiPalmDOCHeaderSize+8 || string(rec0[16:20]) != "MOBI" {
		return nil, false
	}
	headerLen := binary.BigEndian.Uint32(rec0[20:24])
	if headerLen < 16 {
		return nil, false
	}

	info := &mobiHeaderInfo{}
	encoding := uint32(mobiEncodingCP1252)
	if len(rec0) >= 32 && headerLen >= 16 {
		encoding = binary.BigEndian.Uint32(rec0[28:32])
	}

	if len(rec0) >= 92 && headerLen >= 76 {
		fullNameOff := uint64(binary.BigEndian.Uint32(rec0[84:88]))
		fullNameLen := uint64(binary.BigEndian.Uint32(rec0[88:92]))
		if fullNameLen > 0 && fullNameOff <= uint64(len(rec0)) && fullNameLen <= uint64(len(rec0))-fullNameOff {
			info.fullName = sanitizeExtractedMetadataValue(
				mobiparse.DecodeText(rec0[fullNameOff:fullNameOff+fullNameLen], encoding),
				maxBookTitleRunes,
			)
		}
	}

	if len(rec0) >= 112 && headerLen >= 96 {
		idx := binary.BigEndian.Uint32(rec0[108:112])
		if idx != mobiNoIndex {
			info.firstImageIndex = idx
			info.hasFirstImage = true
		}
	}

	if len(rec0) >= 132 && headerLen >= 116 {
		exthFlags := binary.BigEndian.Uint32(rec0[128:132])
		if exthFlags&mobiEXTHFlagPresent != 0 {
			parseMOBIEXTH(rec0, uint64(mobiPalmDOCHeaderSize)+uint64(headerLen), encoding, info)
		}
	}

	return info, true
}

func parseMOBIEXTH(rec0 []byte, exthStart uint64, encoding uint32, info *mobiHeaderInfo) {
	seenAuthors := make(map[string]struct{})
	for recType, data := range mobiparse.EXTHRecords(rec0, exthStart) {
		switch recType {
		case exthTypeUpdatedTitle:
			if title := sanitizeExtractedMetadataValue(mobiparse.DecodeText(data, encoding), maxBookTitleRunes); title != "" && info.title == "" {
				info.title = title
			}
		case exthTypeAuthor:
			if author := sanitizeExtractedMetadataValue(mobiparse.DecodeText(data, encoding), maxBookAuthorRunes); author != "" {
				if _, exists := seenAuthors[author]; !exists {
					seenAuthors[author] = struct{}{}
					info.authors = append(info.authors, author)
				}
			}
		case exthTypeCoverOffset:
			if len(data) == 4 {
				if off := binary.BigEndian.Uint32(data); off != mobiNoIndex {
					info.coverOffset = off
					info.hasCoverOffset = true
				}
			}
		case exthTypeThumbOffset:
			if len(data) == 4 {
				if off := binary.BigEndian.Uint32(data); off != mobiNoIndex {
					info.thumbOffset = off
					info.hasThumbOffset = true
				}
			}
		case exthTypeKF8Boundary:
			if len(data) == 4 {
				if boundary := binary.BigEndian.Uint32(data); boundary != mobiNoIndex {
					info.kf8Boundary = boundary
					info.hasKF8Boundary = true
				}
			}
		}
	}
}

func extractMOBICoverFromPalmDB(r io.ReaderAt, pdb *palmDBHeader, info *mobiHeaderInfo) ([]byte, string, bool) {
	if !info.hasFirstImage {
		return nil, "", false
	}

	var candidates []uint64
	if info.hasCoverOffset {
		candidates = append(candidates, uint64(info.firstImageIndex)+uint64(info.coverOffset))
	}
	if info.hasThumbOffset && (!info.hasCoverOffset || info.thumbOffset != info.coverOffset) {
		candidates = append(candidates, uint64(info.firstImageIndex)+uint64(info.thumbOffset))
	}

	for _, candidate := range candidates {
		if candidate >= uint64(len(pdb.recordOffsets)) {
			continue
		}
		start, size, ok := pdb.recordRange(int(candidate))
		if !ok || size <= 0 || size > mobiMaxCoverBytes {
			continue
		}
		sniffLen := min(int(size), 512)
		sniff, err := readExactAt(r, start, sniffLen)
		if err != nil {
			continue
		}
		contentType := detectSafeCoverImageType(sniff)
		if contentType == "" {
			continue
		}
		if int64(sniffLen) == size {
			return sniff, contentType, true
		}
		data, err := readExactAt(r, start, int(size))
		if err != nil {
			continue
		}
		return data, contentType, true
	}

	return nil, "", false
}

func readExactAt(r io.ReaderAt, offset int64, length int) ([]byte, error) {
	return mobiparse.ReadExactAt(r, offset, length)
}

func detectSafeCoverImageType(header []byte) string {
	switch {
	case len(header) >= 3 && header[0] == 0xFF && header[1] == 0xD8 && header[2] == 0xFF:
		return "image/jpeg"
	case len(header) >= 8 && bytes.Equal(header[:8], []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1A, '\n'}):
		return "image/png"
	case len(header) >= 6 && (bytes.HasPrefix(header, []byte("GIF87a")) || bytes.HasPrefix(header, []byte("GIF89a"))):
		return "image/gif"
	case len(header) >= 12 && bytes.Equal(header[:4], []byte("RIFF")) && bytes.Equal(header[8:12], []byte("WEBP")):
		return "image/webp"
	default:
		return ""
	}
}

func sanitizeExtractedMetadataValue(raw string, maxRunes int) string {
	if raw == "" {
		return ""
	}
	if !utf8.ValidString(raw) {
		raw = strings.ToValidUTF8(raw, "")
	}
	var b strings.Builder
	b.Grow(len(raw))
	runeCount := 0
	inSpace := false
	for _, r := range raw {
		if r == 0 || r == '\uFEFF' {
			continue
		}
		if unicode.IsSpace(r) || unicode.IsControl(r) {
			if b.Len() > 0 {
				inSpace = true
			}
			continue
		}
		if inSpace {
			if maxRunes > 0 && runeCount+1 >= maxRunes {
				break
			}
			b.WriteByte(' ')
			runeCount++
			inSpace = false
		}
		if maxRunes > 0 && runeCount >= maxRunes {
			break
		}
		b.WriteRune(r)
		runeCount++
	}
	return strings.TrimSpace(b.String())
}
