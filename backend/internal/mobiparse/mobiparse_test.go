package mobiparse

import (
	"encoding/binary"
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
