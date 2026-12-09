package bookrender

import (
	"encoding/binary"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"golang.org/x/net/html"

	"z-reader/backend/models"
)

// Return the text a reader sees and the byte position of each HTML fragment in it.
func mobiAnchorText(t *testing.T, section *RenderedSection) (string, map[string]int) {
	t.Helper()
	doc, err := html.Parse(strings.NewReader(section.HTML))
	if err != nil {
		t.Fatal(err)
	}
	var visible strings.Builder
	offsets := make(map[string]int)
	for node := range doc.Descendants() {
		if node.Type == html.TextNode {
			visible.WriteString(node.Data)
		} else if id := getAttr(node, "id"); id != "" {
			if _, duplicate := offsets[id]; duplicate {
				t.Fatalf("duplicate destination %s", id)
			}
			offsets[id] = visible.Len()
		}
	}
	return visible.String(), offsets
}

func TestMOBIIndexedPassages(t *testing.T) {
	const lead = `<p><a filepos="1111111111">目录</a></p>`
	const body = `<mbp:pagebreak/><p>引言</p>&nbsp;<h2 title="A>B">标题</h2>` +
		`<p><a href="https://example.org">编号&amp;条目</a></p>`
	raw := lead + body
	inline := strings.Index(raw, "引言")
	space := strings.Index(raw, "nbsp")
	heading := strings.Index(raw, "A>B") + 2
	entity := strings.Index(raw, "&amp;") + 2
	runeByte := strings.Index(raw, "条目") + 1
	raw = strings.Replace(raw, "1111111111", formatDec10(inline), 1)

	var rows []testINDXRow
	var labels []string
	labelOffset := 0
	add := func(label string, fp, parent int) {
		row := testINDXRow{label, []byte{1}, []int{labelOffset}}
		if fp >= 0 {
			row.ctrlBytes[0] |= 2
			row.varlens = append(row.varlens, fp)
		}
		if parent >= 0 {
			row.ctrlBytes[0] |= 4
			row.varlens = append(row.varlens, parent)
		}
		rows = append(rows, row)
		labels = append(labels, label)
		labelOffset += len(encodeTestVarLen(len(label))) + len(label)
	}
	add("Chapter", len(lead), -1)
	add("Inline", inline, 0)
	add("After inter-paragraph space", space, 0)
	add("Heading", heading, 0)
	add("Same heading", heading, 0)
	add("Entity", entity, 0)
	add("Unicode", runeByte, 0)
	add("Missing position", -1, -1)
	add("Past the text", len(raw), -1)

	ncx := buildTestINDX([][4]byte{{3, 1, 1, 0}, {1, 1, 2, 0}, {21, 1, 4, 0}, {0, 0, 0, 1}},
		1, rows, labels)
	header := testMOBI6Header(1)
	binary.BigEndian.PutUint32(header[4:8], uint32(len(raw)))
	binary.BigEndian.PutUint32(header[244:248], 2)
	data := assembleTestPDB("Passages", append([][]byte{header, []byte(raw)}, ncx...))
	path := filepath.Join(t.TempDir(), "notes.mobi")
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	file, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()

	book := &models.Book{ID: "notes", Format: "mobi"}
	engine := NewEngine("", 0)
	defer engine.Close()
	// A direct chapter request must work without having requested the manifest.
	section, err := engine.GetSection(book, file, 1)
	if err != nil {
		t.Fatal(err)
	}
	if section.BlockCount != 3 || section.CharCount != 9 {
		t.Fatalf("indexed targets changed paragraph or character counts: %+v", section)
	}
	manifest, err := engine.GetManifest(book, file)
	if err != nil {
		t.Fatal(err)
	}
	if len(manifest.TOC) != 1 || manifest.TOC[0].Href != "zr:v1:sec=1" {
		t.Fatalf("unexpected root or invalid offset in TOC: %+v", manifest.TOC)
	}
	children := manifest.TOC[0].Subitems
	want := []struct {
		fp, block int
		after     string
	}{
		{inline, 0, "引言"}, {space, 1, "标题"}, {heading, 1, "标题"}, {heading, 1, "标题"},
		{entity, 2, "&"}, {runeByte, 2, "条目"},
	}
	if len(children) != len(want) {
		t.Fatalf("unexpected indexed passages: %+v", children)
	}
	visible, offsets := mobiAnchorText(t, section)
	if visible != "引言\u00a0标题编号&条目" {
		t.Fatalf("indexed targets changed chapter text: %q", visible)
	}
	for i, w := range want {
		id := "filepos" + strconv.Itoa(w.fp)
		if got := children[i]; got.Section != 1 || got.Anchor != id || got.Href != "zr:v1:sec=1#"+id {
			t.Errorf("passage %d points to %+v", i, got)
		}
		if block, ok := section.Anchors[id]; !ok || block != w.block {
			t.Errorf("destination %s = (%d, %t), want block %d", id, block, ok, w.block)
		}
		if at, ok := offsets[id]; !ok || !strings.HasPrefix(visible[at:], w.after) {
			t.Errorf("wrong marker placement for %s: %s", id, section.HTML)
		}
	}
	// A manifest returned to one reader must not mutate the shared edition.
	manifest.TOC[0].Label = "changed"
	children[0].Href = "changed"
	next, err := engine.GetManifest(book, file)
	if err != nil {
		t.Fatal(err)
	}
	if next.TOC[0].Label != "Chapter" || next.TOC[0].Subitems[0].Href == "changed" {
		t.Fatalf("another reader received a mutated directory: %+v", next.TOC)
	}
}

func TestMOBIIndexedImageAndWindows1252Text(t *testing.T) {
	const raw = "<head><title>hidden</title></head><body><p><img recindex='1'/></p>" +
		"<p>\xe9\x80\r\nend</p><xmp>plain<b>text</b></xmp></body>"
	hidden, image := strings.Index(raw, "hidden"), strings.Index(raw, "recindex")
	euro, lf := strings.IndexByte(raw, 0x80), strings.IndexByte(raw, '\n')
	literal, tail := strings.Index(raw, "<b>"), strings.Index(raw, "</body>")
	book := mobiSections{
		encoding: 1252, rawText: []byte(raw), mobi6Sections: []mobi6Section{{0, len(raw)}},
		mobi6NCXTargets: []int{hidden, image, euro, lf, literal, tail},
	}
	payload, err := book.renderSection("photos", "v1", 0)
	if err != nil {
		t.Fatal(err)
	}
	section := &payload.Section
	if section.BlockCount != 3 || !strings.Contains(section.HTML, "/resources/mobi-res/0") {
		t.Fatalf("indexed targets changed image or paragraph layout: %+v", section)
	}
	text, offsets := mobiAnchorText(t, section)
	if text != "é€\nendplain<b>text</b>" {
		t.Fatalf("Windows-1252 text = %q", text)
	}
	for _, w := range []struct{ fp, block, at int }{
		{hidden, 0, 0}, {image, 0, 0}, {euro, 1, len("é")}, {lf, 1, len("é€")},
		{literal, 2, len("é€\nend")}, {tail, 2, len(text)},
	} {
		id := "filepos" + strconv.Itoa(w.fp)
		block, indexed := section.Anchors[id]
		at, present := offsets[id]
		if !indexed || !present || block != w.block || at != w.at {
			t.Errorf("%s: expected block %d at text byte %d; got %+v", id, w.block, w.at, section)
		}
	}
}
