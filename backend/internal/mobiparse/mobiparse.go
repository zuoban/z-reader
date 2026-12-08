// Package mobiparse reads the binary structures shared by MOBI preview and rendering.
package mobiparse

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"io"
	"iter"
	"strings"
	"unicode/utf8"
)

const (
	PalmDBHeaderSize      = 78
	PalmDBRecordEntrySize = 8
)

type PalmDBHeader struct {
	Name        string
	Magic       string
	recordCount int
}

func ReadPalmDBHeader(r io.ReaderAt, size int64) (PalmDBHeader, error) {
	if size < PalmDBHeaderSize {
		return PalmDBHeader{}, fmt.Errorf("file too small for PalmDB header")
	}
	header, err := ReadExactAt(r, 0, PalmDBHeaderSize)
	if err != nil {
		return PalmDBHeader{}, err
	}
	name, _, _ := bytes.Cut(header[:32], []byte{0})
	return PalmDBHeader{
		Name:        string(name),
		Magic:       string(header[60:68]),
		recordCount: int(binary.BigEndian.Uint16(header[76:78])),
	}, nil
}

// ReadRecordOffsets returns the offsets in table order, including duplicates.
func (h PalmDBHeader) ReadRecordOffsets(r io.ReaderAt, size int64) ([]int64, error) {
	if h.recordCount == 0 {
		return nil, fmt.Errorf("PalmDB has no records")
	}
	tableBytes := h.recordCount * PalmDBRecordEntrySize
	if int64(PalmDBHeaderSize+tableBytes) > size {
		return nil, fmt.Errorf("PalmDB record table out of bounds")
	}
	table, err := ReadExactAt(r, PalmDBHeaderSize, tableBytes)
	if err != nil {
		return nil, err
	}
	offsets := make([]int64, h.recordCount)
	for i := range offsets {
		offsets[i] = int64(binary.BigEndian.Uint32(table[i*PalmDBRecordEntrySize:]))
	}
	return offsets, nil
}

func ReadExactAt(r io.ReaderAt, offset int64, length int) ([]byte, error) {
	if offset < 0 || length < 0 {
		return nil, io.ErrUnexpectedEOF
	}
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

// EXTHRecords yields record types and payloads in file order. If the declared
// EXTH block length is invalid, the enclosing MOBI record bounds the scan.
func EXTHRecords(record []byte, start uint64) iter.Seq2[uint32, []byte] {
	return func(yield func(uint32, []byte) bool) {
		if start > uint64(len(record)) {
			return
		}
		exth := record[start:]
		if len(exth) < 12 || string(exth[:4]) != "EXTH" {
			return
		}
		length := uint64(binary.BigEndian.Uint32(exth[4:8]))
		if length >= 12 && length <= uint64(len(exth)) {
			exth = exth[:length]
		}
		count := binary.BigEndian.Uint32(exth[8:12])
		exth = exth[12:]
		for i := uint32(0); i < count && len(exth) >= 8; i++ {
			recordLength := uint64(binary.BigEndian.Uint32(exth[4:8]))
			if recordLength < 8 || recordLength > uint64(len(exth)) {
				break
			}
			if !yield(binary.BigEndian.Uint32(exth[:4]), exth[8:recordLength]) {
				break
			}
			exth = exth[recordLength:]
		}
	}
}

func DecodeText(data []byte, encoding uint32) string {
	switch encoding {
	case 65001:
		if utf8.Valid(data) {
			return string(data)
		}
		return strings.ToValidUTF8(string(data), "")
	case 1252:
		return DecodeWindows1252(data)
	default:
		if utf8.Valid(data) {
			return string(data)
		}
		return DecodeWindows1252(data)
	}
}

var windows1252Table = [32]rune{
	0x20AC, 0x0081, 0x201A, 0x0192, 0x201E, 0x2026, 0x2020, 0x2021,
	0x02C6, 0x2030, 0x0160, 0x2039, 0x0152, 0x008D, 0x017D, 0x008F,
	0x0090, 0x2018, 0x2019, 0x201C, 0x201D, 0x2022, 0x2013, 0x2014,
	0x02DC, 0x2122, 0x0161, 0x203A, 0x0153, 0x009D, 0x017E, 0x0178,
}

func DecodeWindows1252(data []byte) string {
	var b strings.Builder
	b.Grow(len(data))
	for _, ch := range data {
		switch {
		case ch == 0:
			continue
		case ch < 0x80 || ch >= 0xA0:
			b.WriteRune(rune(ch))
		default:
			b.WriteRune(windows1252Table[ch-0x80])
		}
	}
	return b.String()
}
