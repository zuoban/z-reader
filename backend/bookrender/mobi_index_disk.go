package bookrender

import (
	"encoding/binary"
	"hash/crc32"
	"math"
	"unsafe"
)

const (
	mobiIndexFilename      = "mobi-index.bin"
	mobiIndexMagic         = "ZRMI"
	mobiIndexFormatVersion = uint16(1)
	mobiIndexHeaderSize    = 64
	mobiIndexCRCSize       = 4

	mobiIndexFlagHasHuff uint16 = 1 << 0
	mobiIndexAllFlags           = mobiIndexFlagHasHuff

	mobiIndexMaxFileBytes  = maxMemoizedMOBIBytes
	mobiIndexMaxHashBytes  = 512
	mobiIndexMaxPDBRecords = 65535

	mobiIndexHuffT1EntryBytes = 9 // found(1) + codeLen(4) + value(4)
	mobiIndexHuffT2Bytes      = 33 * 8
	mobiIndexHuffFixedBytes   = 256*mobiIndexHuffT1EntryBytes + mobiIndexHuffT2Bytes + 8
	mobiIndexHuffDictRefBytes = 9 // off(4) + length(4) + decompressed(1)
	mobiIndexFDSTEntryBytes   = 8
	mobiIndexFragEntryBytes   = 16
	mobiIndexSecEntryBytes    = 24
	mobiIndexFIDEntryBytes    = 8
)

func estimateMOBIPagedBackingBytes(
	pdbCount, textRecCount, fdstCount, fragCount, secCount, fidCount uint64,
	hasHuff bool, dictCount, arenaLen uint64,
) (int64, bool) {
	addMul := func(total *uint64, count, elemSize uint64) bool {
		if count > 0 && elemSize > (math.MaxUint64-*total)/count {
			return false
		}
		*total += count * elemSize
		return true
	}
	var total uint64
	if !addMul(&total, 1, uint64(unsafe.Sizeof(mobiPagedText{}))) ||
		!addMul(&total, pdbCount, uint64(unsafe.Sizeof(int64(0)))) ||
		!addMul(&total, textRecCount, uint64(unsafe.Sizeof(int(0)))) ||
		!addMul(&total, fdstCount, uint64(unsafe.Sizeof([2]int{}))) ||
		!addMul(&total, fragCount, uint64(unsafe.Sizeof(kf8FragEntry{}))) ||
		!addMul(&total, secCount, uint64(unsafe.Sizeof(kf8Section{}))) ||
		!addMul(&total, fidCount, uint64(unsafe.Sizeof(kf8FIDRef{}))) {
		return 0, false
	}
	if hasHuff {
		if !addMul(&total, 1, uint64(unsafe.Sizeof(mobiHuffCDICTable{}))) ||
			!addMul(&total, dictCount, uint64(unsafe.Sizeof(mobiHuffDictRef{}))) ||
			!addMul(&total, arenaLen, 1) {
			return 0, false
		}
	}
	if total > uint64(maxMemoizedMOBIBytes) {
		return 0, false
	}
	return int64(total), true
}

func isSupportedMOBIPagedCompression(compression uint16) bool {
	return compression == 1 || compression == 2 || compression == 17480
}

// encodeMOBIPagedIndex serializes a paged KF8/AZW3 index into the versioned
// mobi-index.bin binary format with a trailing CRC32-IEEE checksum.
func encodeMOBIPagedIndex(s *mobiSections, fileSize int64, contentHash string) ([]byte, bool) {
	if s == nil || !s.isKF8 || s.paged == nil || s.rawText != nil {
		return nil, false
	}
	if fileSize <= 0 || len(contentHash) > mobiIndexMaxHashBytes {
		return nil, false
	}
	p := s.paged
	if !isSupportedMOBIPagedCompression(p.compression) {
		return nil, false
	}
	hasHuff := p.compression == 17480
	if hasHuff != (p.huff != nil) {
		return nil, false
	}
	if p.totalTextBytes <= 0 || p.totalTextBytes > mobiMaxTextBytes {
		return nil, false
	}
	if len(p.pdbOffsets) == 0 || len(p.pdbOffsets) > mobiIndexMaxPDBRecords {
		return nil, false
	}
	if len(p.textRecordEnds) == 0 || len(p.textRecordEnds) > mobiIndexMaxPDBRecords {
		return nil, false
	}
	if p.pdbStart < 0 || p.pdbStart+len(p.textRecordEnds) >= len(p.pdbOffsets) {
		return nil, false
	}
	var prevPDB int64
	for i, off := range p.pdbOffsets {
		if off < 0 || off > fileSize || off > math.MaxUint32 || (i > 0 && off < prevPDB) {
			return nil, false
		}
		prevPDB = off
	}
	prevEnd := 0
	for i, end := range p.textRecordEnds {
		if end < 0 || end > p.totalTextBytes || (i > 0 && end < prevEnd) {
			return nil, false
		}
		prevEnd = end
	}
	if p.textRecordEnds[len(p.textRecordEnds)-1] != p.totalTextBytes {
		return nil, false
	}

	var (
		huffBytes uint64
		dictCount uint64
		arenaLen  uint64
	)
	if hasHuff {
		h := p.huff
		for _, entry := range h.table1 {
			if entry.codeLen > 32 {
				return nil, false
			}
		}
		if len(h.dict) == 0 || len(h.dict) > mobiMaxDictEntries {
			return nil, false
		}
		if len(h.arena) > mobiMaxDictExpandedBytes {
			return nil, false
		}
		arenaCap := uint64(len(h.arena))
		for _, ref := range h.dict {
			if uint64(ref.off)+uint64(ref.length) > arenaCap {
				return nil, false
			}
		}
		dictCount = uint64(len(h.dict))
		arenaLen = arenaCap
		huffBytes = mobiIndexHuffFixedBytes + dictCount*mobiIndexHuffDictRefBytes + arenaLen
	}

	if len(s.kf8FDST) > mobiMaxINDXEntries ||
		len(s.kf8Frags) > mobiMaxINDXEntries ||
		len(s.kf8Secs) == 0 || len(s.kf8Secs) > mobiMaxINDXEntries ||
		len(s.kf8FIDs) > mobiMaxINDXEntries {
		return nil, false
	}
	totalText := uint64(p.totalTextBytes)
	for _, span := range s.kf8FDST {
		if span[0] < 0 || span[1] < span[0] || uint64(span[1]) > totalText || span[1] > math.MaxInt32 {
			return nil, false
		}
	}
	prevEndFrag := 0
	for secIdx, sec := range s.kf8Secs {
		if sec.offset < 0 || sec.length < 0 || sec.offset > math.MaxInt32 || sec.length > math.MaxInt32 {
			return nil, false
		}
		secEnd := uint64(sec.offset) + uint64(sec.length)
		if secEnd > totalText {
			return nil, false
		}
		if sec.firstFrag != prevEndFrag || sec.endFrag < sec.firstFrag || sec.endFrag > len(s.kf8Frags) {
			return nil, false
		}
		if sec.size < sec.length || int64(sec.size) > int64(mobiMaxTextBytes) {
			return nil, false
		}
		for fIdx := sec.firstFrag; fIdx < sec.endFrag; fIdx++ {
			f := s.kf8Frags[fIdx]
			if f.section != secIdx ||
				f.insertOffset < 0 || uint64(f.insertOffset) > totalText || f.insertOffset > math.MaxInt32 ||
				f.offset < 0 || f.length < 0 || f.offset > math.MaxInt32 || f.length > math.MaxInt32 {
				return nil, false
			}
			if secEnd+uint64(f.offset)+uint64(f.length) > totalText {
				return nil, false
			}
		}
		prevEndFrag = sec.endFrag
	}
	if prevEndFrag != len(s.kf8Frags) {
		return nil, false
	}
	prevFID := 0
	for i, ref := range s.kf8FIDs {
		if ref.fid < 0 || ref.fid > math.MaxInt32 ||
			ref.ordinal < 0 || ref.ordinal >= len(s.kf8Frags) ||
			(i > 0 && ref.fid < prevFID) {
			return nil, false
		}
		prevFID = ref.fid
	}

	if _, ok := estimateMOBIPagedBackingBytes(
		uint64(len(p.pdbOffsets)),
		uint64(len(p.textRecordEnds)),
		uint64(len(s.kf8FDST)),
		uint64(len(s.kf8Frags)),
		uint64(len(s.kf8Secs)),
		uint64(len(s.kf8FIDs)),
		hasHuff,
		dictCount,
		arenaLen,
	); !ok {
		return nil, false
	}

	totalSize := uint64(mobiIndexHeaderSize) +
		uint64(len(contentHash)) +
		uint64(len(p.pdbOffsets))*4 +
		uint64(len(p.textRecordEnds))*4 +
		huffBytes +
		uint64(len(s.kf8FDST))*mobiIndexFDSTEntryBytes +
		uint64(len(s.kf8Frags))*mobiIndexFragEntryBytes +
		uint64(len(s.kf8Secs))*mobiIndexSecEntryBytes +
		uint64(len(s.kf8FIDs))*mobiIndexFIDEntryBytes +
		uint64(mobiIndexCRCSize)
	if totalSize > uint64(mobiIndexMaxFileBytes) {
		return nil, false
	}

	buf := make([]byte, int(totalSize))
	var flags uint16
	if hasHuff {
		flags |= mobiIndexFlagHasHuff
	}
	copy(buf[0:4], mobiIndexMagic)
	binary.LittleEndian.PutUint16(buf[4:6], mobiIndexFormatVersion)
	binary.LittleEndian.PutUint16(buf[6:8], flags)
	binary.LittleEndian.PutUint64(buf[8:16], uint64(fileSize))
	binary.LittleEndian.PutUint32(buf[16:20], s.encoding)
	binary.LittleEndian.PutUint32(buf[20:24], uint32(p.pdbStart))
	binary.LittleEndian.PutUint16(buf[24:26], p.compression)
	binary.LittleEndian.PutUint16(buf[26:28], uint16(len(contentHash)))
	binary.LittleEndian.PutUint32(buf[28:32], p.trailingFlags)
	binary.LittleEndian.PutUint64(buf[32:40], uint64(p.totalTextBytes))
	binary.LittleEndian.PutUint32(buf[40:44], uint32(len(p.pdbOffsets)))
	binary.LittleEndian.PutUint32(buf[44:48], uint32(len(p.textRecordEnds)))
	binary.LittleEndian.PutUint32(buf[48:52], uint32(len(s.kf8FDST)))
	binary.LittleEndian.PutUint32(buf[52:56], uint32(len(s.kf8Frags)))
	binary.LittleEndian.PutUint32(buf[56:60], uint32(len(s.kf8Secs)))
	binary.LittleEndian.PutUint32(buf[60:64], uint32(len(s.kf8FIDs)))

	off := mobiIndexHeaderSize
	off += copy(buf[off:], contentHash)

	for _, pdbOff := range p.pdbOffsets {
		binary.LittleEndian.PutUint32(buf[off:off+4], uint32(pdbOff))
		off += 4
	}
	for _, end := range p.textRecordEnds {
		binary.LittleEndian.PutUint32(buf[off:off+4], uint32(end))
		off += 4
	}
	if hasHuff {
		h := p.huff
		for _, entry := range h.table1 {
			if entry.found {
				buf[off] = 1
			}
			binary.LittleEndian.PutUint32(buf[off+1:off+5], entry.codeLen)
			binary.LittleEndian.PutUint32(buf[off+5:off+9], entry.value)
			off += mobiIndexHuffT1EntryBytes
		}
		for _, pair := range h.table2 {
			binary.LittleEndian.PutUint32(buf[off:off+4], pair[0])
			binary.LittleEndian.PutUint32(buf[off+4:off+8], pair[1])
			off += 8
		}
		binary.LittleEndian.PutUint32(buf[off:off+4], uint32(len(h.dict)))
		binary.LittleEndian.PutUint32(buf[off+4:off+8], uint32(len(h.arena)))
		off += 8
		for _, ref := range h.dict {
			binary.LittleEndian.PutUint32(buf[off:off+4], ref.off)
			binary.LittleEndian.PutUint32(buf[off+4:off+8], ref.length)
			if ref.decompressed {
				buf[off+8] = 1
			}
			off += mobiIndexHuffDictRefBytes
		}
		off += copy(buf[off:], h.arena)
	}
	for _, span := range s.kf8FDST {
		binary.LittleEndian.PutUint32(buf[off:off+4], uint32(int32(span[0])))
		binary.LittleEndian.PutUint32(buf[off+4:off+8], uint32(int32(span[1])))
		off += mobiIndexFDSTEntryBytes
	}
	for _, frag := range s.kf8Frags {
		binary.LittleEndian.PutUint32(buf[off:off+4], uint32(int32(frag.insertOffset)))
		binary.LittleEndian.PutUint32(buf[off+4:off+8], uint32(int32(frag.section)))
		binary.LittleEndian.PutUint32(buf[off+8:off+12], uint32(int32(frag.offset)))
		binary.LittleEndian.PutUint32(buf[off+12:off+16], uint32(int32(frag.length)))
		off += mobiIndexFragEntryBytes
	}
	for _, sec := range s.kf8Secs {
		binary.LittleEndian.PutUint32(buf[off:off+4], uint32(int32(sec.offset)))
		binary.LittleEndian.PutUint32(buf[off+4:off+8], uint32(int32(sec.length)))
		binary.LittleEndian.PutUint32(buf[off+8:off+12], uint32(int32(sec.firstFrag)))
		binary.LittleEndian.PutUint32(buf[off+12:off+16], uint32(int32(sec.endFrag)))
		binary.LittleEndian.PutUint64(buf[off+16:off+24], uint64(int64(sec.size)))
		off += mobiIndexSecEntryBytes
	}
	for _, ref := range s.kf8FIDs {
		binary.LittleEndian.PutUint32(buf[off:off+4], uint32(int32(ref.fid)))
		binary.LittleEndian.PutUint32(buf[off+4:off+8], uint32(int32(ref.ordinal)))
		off += mobiIndexFIDEntryBytes
	}

	if off != len(buf)-mobiIndexCRCSize {
		return nil, false
	}
	binary.LittleEndian.PutUint32(buf[off:], crc32.ChecksumIEEE(buf[:off]))
	return buf, true
}

// decodeMOBIPagedIndex validates and decodes a persisted mobi-index.bin payload.
// Any corruption, integrity mismatch, or bounds violation returns (nil, false).
func decodeMOBIPagedIndex(data []byte, expectedFileSize int64, expectedContentHash string) (*mobiSections, bool) {
	if expectedFileSize <= 0 || len(expectedContentHash) > mobiIndexMaxHashBytes {
		return nil, false
	}
	if len(data) < mobiIndexHeaderSize+mobiIndexCRCSize || len(data) > mobiIndexMaxFileBytes {
		return nil, false
	}
	if string(data[0:4]) != mobiIndexMagic {
		return nil, false
	}
	if binary.LittleEndian.Uint16(data[4:6]) != mobiIndexFormatVersion {
		return nil, false
	}
	flags := binary.LittleEndian.Uint16(data[6:8])
	if flags&^mobiIndexAllFlags != 0 {
		return nil, false
	}

	payload := data[:len(data)-mobiIndexCRCSize]
	wantCRC := binary.LittleEndian.Uint32(data[len(data)-mobiIndexCRCSize:])
	if crc32.ChecksumIEEE(payload) != wantCRC {
		return nil, false
	}

	fileSize := int64(binary.LittleEndian.Uint64(payload[8:16]))
	if fileSize != expectedFileSize {
		return nil, false
	}
	encoding := binary.LittleEndian.Uint32(payload[16:20])
	pdbStart := binary.LittleEndian.Uint32(payload[20:24])
	compression := binary.LittleEndian.Uint16(payload[24:26])
	hashLen := binary.LittleEndian.Uint16(payload[26:28])
	trailingFlags := binary.LittleEndian.Uint32(payload[28:32])
	totalTextBytes := binary.LittleEndian.Uint64(payload[32:40])
	pdbOffsetCount := binary.LittleEndian.Uint32(payload[40:44])
	textRecordCount := binary.LittleEndian.Uint32(payload[44:48])
	fdstCount := binary.LittleEndian.Uint32(payload[48:52])
	fragCount := binary.LittleEndian.Uint32(payload[52:56])
	secCount := binary.LittleEndian.Uint32(payload[56:60])
	fidCount := binary.LittleEndian.Uint32(payload[60:64])

	if !isSupportedMOBIPagedCompression(compression) {
		return nil, false
	}
	hasHuff := flags&mobiIndexFlagHasHuff != 0
	if hasHuff != (compression == 17480) {
		return nil, false
	}
	if int(hashLen) != len(expectedContentHash) {
		return nil, false
	}
	if totalTextBytes == 0 || totalTextBytes > mobiMaxTextBytes {
		return nil, false
	}
	if pdbOffsetCount == 0 || pdbOffsetCount > mobiIndexMaxPDBRecords {
		return nil, false
	}
	if textRecordCount == 0 || textRecordCount > mobiIndexMaxPDBRecords {
		return nil, false
	}
	if uint64(pdbStart)+uint64(textRecordCount) >= uint64(pdbOffsetCount) {
		return nil, false
	}
	if fdstCount > mobiMaxINDXEntries ||
		fragCount > mobiMaxINDXEntries ||
		secCount == 0 || secCount > mobiMaxINDXEntries ||
		fidCount > mobiMaxINDXEntries {
		return nil, false
	}

	off := mobiIndexHeaderSize
	if len(payload)-off < int(hashLen) {
		return nil, false
	}
	if string(payload[off:off+int(hashLen)]) != expectedContentHash {
		return nil, false
	}
	off += int(hashLen)

	pdbBytes := uint64(pdbOffsetCount) * 4
	textRecBytes := uint64(textRecordCount) * 4
	kf8TailBytes := uint64(fdstCount)*mobiIndexFDSTEntryBytes +
		uint64(fragCount)*mobiIndexFragEntryBytes +
		uint64(secCount)*mobiIndexSecEntryBytes +
		uint64(fidCount)*mobiIndexFIDEntryBytes

	var (
		dictCount uint64
		arenaLen  uint64
		huffBytes uint64
	)
	if hasHuff {
		huffStart := uint64(off) + pdbBytes + textRecBytes
		if huffStart > uint64(len(payload)) || uint64(len(payload))-huffStart < mobiIndexHuffFixedBytes {
			return nil, false
		}
		metaOff := int(huffStart) + 256*mobiIndexHuffT1EntryBytes + mobiIndexHuffT2Bytes
		dictCount = uint64(binary.LittleEndian.Uint32(payload[metaOff : metaOff+4]))
		arenaLen = uint64(binary.LittleEndian.Uint32(payload[metaOff+4 : metaOff+8]))
		if dictCount == 0 || dictCount > mobiMaxDictEntries || arenaLen > mobiMaxDictExpandedBytes {
			return nil, false
		}
		huffBytes = mobiIndexHuffFixedBytes + dictCount*mobiIndexHuffDictRefBytes + arenaLen
	}

	expectedPayloadLen := uint64(off) + pdbBytes + textRecBytes + huffBytes + kf8TailBytes
	if expectedPayloadLen != uint64(len(payload)) {
		return nil, false
	}
	if _, ok := estimateMOBIPagedBackingBytes(
		uint64(pdbOffsetCount),
		uint64(textRecordCount),
		uint64(fdstCount),
		uint64(fragCount),
		uint64(secCount),
		uint64(fidCount),
		hasHuff,
		dictCount,
		arenaLen,
	); !ok {
		return nil, false
	}

	pdbOffsets := make([]int64, pdbOffsetCount)
	var prevPDB int64
	for i := range pdbOffsets {
		v := int64(binary.LittleEndian.Uint32(payload[off : off+4]))
		off += 4
		if v > expectedFileSize || (i > 0 && v < prevPDB) {
			return nil, false
		}
		pdbOffsets[i] = v
		prevPDB = v
	}

	textRecordEnds := make([]int, textRecordCount)
	var prevEnd uint64
	for i := range textRecordEnds {
		v := uint64(binary.LittleEndian.Uint32(payload[off : off+4]))
		off += 4
		if v > totalTextBytes || (i > 0 && v < prevEnd) {
			return nil, false
		}
		textRecordEnds[i] = int(v)
		prevEnd = v
	}
	if uint64(textRecordEnds[len(textRecordEnds)-1]) != totalTextBytes {
		return nil, false
	}

	var huff *mobiHuffCDICTable
	if hasHuff {
		huff = &mobiHuffCDICTable{
			dict:  make([]mobiHuffDictRef, dictCount),
			arena: make([]byte, arenaLen),
		}
		for i := range huff.table1 {
			foundByte := payload[off]
			if foundByte > 1 {
				return nil, false
			}
			codeLen := binary.LittleEndian.Uint32(payload[off+1 : off+5])
			if codeLen > 32 {
				return nil, false
			}
			value := binary.LittleEndian.Uint32(payload[off+5 : off+9])
			huff.table1[i] = mobiHuffT1Entry{
				found:   foundByte == 1,
				codeLen: codeLen,
				value:   value,
			}
			off += mobiIndexHuffT1EntryBytes
		}
		for i := range huff.table2 {
			huff.table2[i][0] = binary.LittleEndian.Uint32(payload[off : off+4])
			huff.table2[i][1] = binary.LittleEndian.Uint32(payload[off+4 : off+8])
			off += 8
		}
		off += 8 // dictCount and arenaLen already validated above.
		for i := range huff.dict {
			dOff := binary.LittleEndian.Uint32(payload[off : off+4])
			dLen := binary.LittleEndian.Uint32(payload[off+4 : off+8])
			decByte := payload[off+8]
			off += mobiIndexHuffDictRefBytes
			if decByte > 1 || uint64(dOff)+uint64(dLen) > arenaLen {
				return nil, false
			}
			huff.dict[i] = mobiHuffDictRef{
				off:          dOff,
				length:       dLen,
				decompressed: decByte == 1,
			}
		}
		copy(huff.arena, payload[off:off+int(arenaLen)])
		off += int(arenaLen)
	}

	var kf8FDST [][2]int
	if fdstCount > 0 {
		kf8FDST = make([][2]int, fdstCount)
		for i := range kf8FDST {
			s := int32(binary.LittleEndian.Uint32(payload[off : off+4]))
			e := int32(binary.LittleEndian.Uint32(payload[off+4 : off+8]))
			off += mobiIndexFDSTEntryBytes
			if s < 0 || e < s || uint64(e) > totalTextBytes {
				return nil, false
			}
			kf8FDST[i] = [2]int{int(s), int(e)}
		}
	}

	var kf8Frags []kf8FragEntry
	if fragCount > 0 {
		kf8Frags = make([]kf8FragEntry, fragCount)
		for i := range kf8Frags {
			insertOff := int32(binary.LittleEndian.Uint32(payload[off : off+4]))
			section := int32(binary.LittleEndian.Uint32(payload[off+4 : off+8]))
			fragOff := int32(binary.LittleEndian.Uint32(payload[off+8 : off+12]))
			fragLen := int32(binary.LittleEndian.Uint32(payload[off+12 : off+16]))
			off += mobiIndexFragEntryBytes
			if insertOff < 0 || uint64(insertOff) > totalTextBytes ||
				section < 0 || uint64(section) >= uint64(secCount) ||
				fragOff < 0 || uint64(fragOff) > totalTextBytes ||
				fragLen < 0 || uint64(fragLen) > totalTextBytes {
				return nil, false
			}
			kf8Frags[i] = kf8FragEntry{
				insertOffset: int(insertOff),
				section:      int(section),
				offset:       int(fragOff),
				length:       int(fragLen),
			}
		}
	}

	kf8Secs := make([]kf8Section, secCount)
	prevEndFrag := 0
	for secIdx := range kf8Secs {
		secOff := int32(binary.LittleEndian.Uint32(payload[off : off+4]))
		secLen := int32(binary.LittleEndian.Uint32(payload[off+4 : off+8]))
		firstFrag := int32(binary.LittleEndian.Uint32(payload[off+8 : off+12]))
		endFrag := int32(binary.LittleEndian.Uint32(payload[off+12 : off+16]))
		size := int64(binary.LittleEndian.Uint64(payload[off+16 : off+24]))
		off += mobiIndexSecEntryBytes

		if secOff < 0 || secLen < 0 {
			return nil, false
		}
		secEnd := uint64(secOff) + uint64(secLen)
		if secEnd > totalTextBytes {
			return nil, false
		}
		if int(firstFrag) != prevEndFrag || endFrag < firstFrag || uint64(endFrag) > uint64(fragCount) {
			return nil, false
		}
		if size < int64(secLen) || size > int64(mobiMaxTextBytes) {
			return nil, false
		}
		for fIdx := int(firstFrag); fIdx < int(endFrag); fIdx++ {
			f := kf8Frags[fIdx]
			if f.section != secIdx || secEnd+uint64(f.offset)+uint64(f.length) > totalTextBytes {
				return nil, false
			}
		}
		prevEndFrag = int(endFrag)
		kf8Secs[secIdx] = kf8Section{
			offset:    int(secOff),
			length:    int(secLen),
			firstFrag: int(firstFrag),
			endFrag:   int(endFrag),
			size:      int(size),
		}
	}
	if prevEndFrag != int(fragCount) {
		return nil, false
	}

	// Preserve nil when empty so resolveKF8PosWithCursor uses the O(1) direct ordinal path.
	var kf8FIDs []kf8FIDRef
	if fidCount > 0 {
		kf8FIDs = make([]kf8FIDRef, fidCount)
		var prevFID int32
		for i := range kf8FIDs {
			fid := int32(binary.LittleEndian.Uint32(payload[off : off+4]))
			ordinal := int32(binary.LittleEndian.Uint32(payload[off+4 : off+8]))
			off += mobiIndexFIDEntryBytes
			if fid < 0 || ordinal < 0 || uint64(ordinal) >= uint64(fragCount) || (i > 0 && fid < prevFID) {
				return nil, false
			}
			kf8FIDs[i] = kf8FIDRef{fid: int(fid), ordinal: int(ordinal)}
			prevFID = fid
		}
	}

	if off != len(payload) {
		return nil, false
	}

	sections := &mobiSections{
		isKF8:    true,
		encoding: encoding,
		paged: &mobiPagedText{
			pdbOffsets:     pdbOffsets,
			pdbStart:       int(pdbStart),
			compression:    compression,
			trailingFlags:  trailingFlags,
			textRecordEnds: textRecordEnds,
			totalTextBytes: int(totalTextBytes),
			huff:           huff,
		},
		kf8FDST:    kf8FDST,
		kf8Frags:   kf8Frags,
		kf8Secs:    kf8Secs,
		kf8FIDs:    kf8FIDs,
		kf8CSSMemo: &mobiFlowCSSCache{},
	}
	if sections.backingBytes() > maxMemoizedMOBIBytes {
		return nil, false
	}
	return sections, true
}
