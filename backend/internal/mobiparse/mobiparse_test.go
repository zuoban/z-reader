package mobiparse

import (
	"bytes"
	"encoding/binary"
	"errors"
	"io"
	"slices"
	"testing"
)

func TestEXTHRecordsBounds(t *testing.T) {
	for _, tc := range []struct {
		name         string
		blockLength  uint32
		count        uint32
		secondLength uint32
		want         []string
	}{
		{"declared length bounds scan", 21, 2, 9, []string{"A"}},
		{"declared count bounds scan", 30, 1, 9, []string{"A"}},
		{"short block length falls back", 11, 2, 9, []string{"A", "B"}},
		{"oversized block length falls back", 40, 3, 9, []string{"A", "B", "C"}},
		{"invalid record stops scan", 39, 3, 0, []string{"A"}},
		{"truncated payload stops scan", 29, 2, 9, []string{"A"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			exth := make([]byte, 39)
			copy(exth, "EXTH")
			binary.BigEndian.PutUint32(exth[4:8], tc.blockLength)
			binary.BigEndian.PutUint32(exth[8:12], tc.count)
			for i, size := range []uint32{9, tc.secondLength, 9} {
				record := exth[12+i*9:]
				binary.BigEndian.PutUint32(record[:4], 100)
				binary.BigEndian.PutUint32(record[4:8], size)
				record[8] = byte('A' + i)
			}
			var got []string
			for kind, payload := range EXTHRecords(append([]byte{0}, exth...), 1) {
				if kind != 100 {
					t.Fatalf("record type = %d, want 100", kind)
				}
				got = append(got, string(payload))
			}
			if !slices.Equal(got, tc.want) {
				t.Fatalf("payloads = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestReadPalmDBHeaderAndRecordOffsets(t *testing.T) {
	if _, err := ReadPalmDBHeader(bytes.NewReader(make([]byte, 10)), 10); err == nil {
		t.Fatal("expected error for short PalmDB header")
	}

	buf := make([]byte, PalmDBHeaderSize+2*PalmDBRecordEntrySize)
	copy(buf[:32], "Sample\x00Ignored")
	copy(buf[60:68], "BOOKMOBI")
	binary.BigEndian.PutUint16(buf[76:78], 2)
	binary.BigEndian.PutUint32(buf[PalmDBHeaderSize:PalmDBHeaderSize+4], 128)
	binary.BigEndian.PutUint32(buf[PalmDBHeaderSize+8:PalmDBHeaderSize+12], 256)

	hdr, err := ReadPalmDBHeader(bytes.NewReader(buf), int64(len(buf)))
	if err != nil {
		t.Fatalf("ReadPalmDBHeader failed: %v", err)
	}
	if hdr.Name != "Sample" || hdr.Magic != "BOOKMOBI" {
		t.Fatalf("unexpected header: %+v", hdr)
	}

	offsets, err := hdr.ReadRecordOffsets(bytes.NewReader(buf), int64(len(buf)))
	if err != nil {
		t.Fatalf("ReadRecordOffsets failed: %v", err)
	}
	if !slices.Equal(offsets, []int64{128, 256}) {
		t.Fatalf("offsets = %v, want [128 256]", offsets)
	}

	if _, err := hdr.ReadRecordOffsets(bytes.NewReader(buf), PalmDBHeaderSize+4); err == nil {
		t.Fatal("expected bounds error for truncated record table")
	}
	var empty PalmDBHeader
	if _, err := empty.ReadRecordOffsets(bytes.NewReader(buf), int64(len(buf))); err == nil {
		t.Fatal("expected error for zero records")
	}
}

func TestReadExactAt(t *testing.T) {
	reader := bytes.NewReader([]byte("abcdef"))
	got, err := ReadExactAt(reader, 2, 4)
	if err != nil || string(got) != "cdef" {
		t.Fatalf("ReadExactAt = %q, %v; want cdef, nil", got, err)
	}
	if _, err := ReadExactAt(reader, -1, 2); !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Fatalf("negative offset error = %v, want ErrUnexpectedEOF", err)
	}
	if _, err := ReadExactAt(reader, 4, 4); !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Fatalf("truncated read error = %v", err)
	}
}

func TestDecodeTextAndWindows1252(t *testing.T) {
	if got := DecodeText([]byte("hello\xffworld"), 65001); got != "helloworld" {
		t.Fatalf("DecodeText invalid UTF-8 = %q, want helloworld", got)
	}
	if got := DecodeText([]byte{0x80, 0x00, 0x93, 'A', 0x94}, 1252); got != "\u20ac\u201cA\u201d" {
		t.Fatalf("DecodeText cp1252 = %q", got)
	}
	if got := DecodeText([]byte("utf8-中文"), 999); got != "utf8-中文" {
		t.Fatalf("DecodeText default valid UTF-8 = %q", got)
	}
	if got := DecodeText([]byte{0x80, 'x'}, 999); got != "\u20acx" {
		t.Fatalf("DecodeText default fallback cp1252 = %q", got)
	}
}
