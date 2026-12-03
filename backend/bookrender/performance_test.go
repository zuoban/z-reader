package bookrender

import (
	"archive/zip"
	"bytes"
	"fmt"
	"math/rand/v2"
	"strings"
	"testing"
)

func BenchmarkReaderTextMatching(b *testing.B) {
	for _, workload := range []struct {
		name, text, query string
	}{
		{"ASCIIMiss", strings.Repeat("Z Reader lets you read books. ", 12), " ABSENT "},
		{"MixedHit", strings.Repeat("阅读 📖 Z Reader 的全文搜索。", 12), " z reader "},
		{"DenseHit", strings.Repeat("Aa", 180), "aa"},
		{"RepeatedPrefixMiss", strings.Repeat("a", 16*1024), strings.Repeat("A", 199) + "b"},
	} {
		b.Run(workload.name, func(b *testing.B) {
			matcher := newTextSearchMatcher(strings.TrimSpace(workload.query))
			b.ReportAllocs()
			for b.Loop() {
				for match := range matcher.matches(workload.text) {
					buildSearchExcerpt(workload.text, match.StartByte, match.EndByte)
				}
			}
		})
	}
}

func BenchmarkReaderEPUBResource(b *testing.B) {
	const resource = "OEBPS/Images/fig.png"
	var opf strings.Builder
	opf.WriteString(`<package><manifest>`)
	for index := range 500 {
		fmt.Fprintf(&opf, `<item id="c%d" href="ch%d.xhtml" media-type="application/xhtml+xml"/>`, index, index)
	}
	opf.WriteString(`</manifest><spine>`)
	for index := range 500 {
		fmt.Fprintf(&opf, `<itemref idref="c%d"/>`, index)
	}
	opf.WriteString(`</spine></package>`)
	data := make([]byte, 256*1024)
	copy(data, []byte("\x89PNG\r\n\x1a\n"))
	random := rand.New(rand.NewPCG(1, 2))
	for offset := 8; offset < len(data); offset++ {
		data[offset] = uint8(random.Uint32())
	}
	var archive bytes.Buffer
	writer := zip.NewWriter(&archive)
	for name, content := range map[string][]byte{"OEBPS/content.opf": []byte(opf.String()), resource: data} {
		entry, err := writer.Create(name)
		if err != nil {
			b.Fatal(err)
		}
		if _, err := entry.Write(content); err != nil {
			b.Fatal(err)
		}
	}
	if err := writer.Close(); err != nil {
		b.Fatal(err)
	}
	reader := bytes.NewReader(archive.Bytes())
	book, err := openEPUBBook(reader, reader.Size())
	if err != nil {
		b.Fatal(err)
	}
	b.Run("Open", func(b *testing.B) {
		b.ReportAllocs()
		for b.Loop() {
			if _, err := openEPUBBook(reader, reader.Size()); err != nil {
				b.Fatal(err)
			}
		}
	})
	b.Run("Read", func(b *testing.B) {
		b.ReportAllocs()
		for b.Loop() {
			if _, err := book.readResource(resource); err != nil {
				b.Fatal(err)
			}
		}
	})
}
