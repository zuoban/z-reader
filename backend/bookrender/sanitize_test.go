package bookrender

import (
	"slices"
	"strings"
	"testing"
)

func TestSanitizeAndIndexChapterStripsScriptsColorsAndStampsBlocks(t *testing.T) {
	rawHTML := `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<head>
  <title>Chapter 1</title>
  <style>
    body { color: #000000; background: #ffffff; font-size: 12pt; font-family: SimSun; text-align: left; }
    .poem { text-align: center; text-indent: 0; border-left: 2px solid #333; color: red !important; }
    @font-face { font-family: BadFont; src: url("fonts/a.ttf"); }
  </style>
  <link rel="stylesheet" href="styles/book.css" />
</head>
<body>
  <script>alert('xss')</script>
  <a id="top-anchor"/>
  <h1 id="ch1" onclick="evil()">第一章 开篇</h1>
  <p style="color: blue; text-indent: 2em; background-color: yellow;">
    第一段正文包含 <a href="ch2.xhtml#sec2">内部链接</a> 和 <a href="https://example.com/ref">外链</a> 以及 <a href="javascript:alert(1)">危险链接</a>。
  </p>
  <p class="poem">静夜思<br/>床前明月光</p>
  <figure><img src="../Images/pic.png" alt="插图" onerror="bad()" /><figcaption>图注</figcaption></figure>
  <aside epub:type="footnote"><p>这是脚注</p></aside>
</body>
</html>`

	payload, err := SanitizeAndIndexChapter(0, rawHTML, SanitizeOptions{
		DocumentPath: "OEBPS/Text/ch1.xhtml",
		ResolveResource: func(basePath, rawRef string) string {
			if strings.HasSuffix(rawRef, "pic.png") {
				return "/api/books/b1/resources/OEBPS/Images/pic.png?v=abc"
			}
			return ""
		},
		ResolveHref: func(basePath, rawHref string) string {
			if rawHref == "ch2.xhtml#sec2" {
				return "zr:v1:sec=1#sec2"
			}
			return ""
		},
		LoadStylesheet: func(basePath, rawHref string) (string, string, bool) {
			if rawHref == "styles/book.css" {
				return `.caption { font-style: italic; color: #555; }`, "OEBPS/Text/styles/book.css", true
			}
			return "", "", false
		},
	})
	if err != nil {
		t.Fatalf("SanitizeAndIndexChapter returned error: %v", err)
	}

	sec := payload.Section
	if strings.Contains(sec.HTML, "<script") || strings.Contains(sec.HTML, "onclick") || strings.Contains(sec.HTML, "onerror") || strings.Contains(sec.HTML, "javascript:") {
		t.Fatalf("sanitized HTML still contains unsafe markup: %s", sec.HTML)
	}
	if strings.Contains(sec.HTML, "color: blue") || strings.Contains(sec.HTML, "background-color") {
		t.Fatalf("inline style did not strip colors: %s", sec.HTML)
	}
	if !strings.Contains(sec.HTML, `text-indent: 2em`) {
		t.Fatalf("inline style should keep text-indent: %s", sec.HTML)
	}
	if !strings.Contains(sec.HTML, `data-zr-href="zr:v1:sec=1#sec2"`) {
		t.Fatalf("internal link was not rewritten: %s", sec.HTML)
	}
	if !strings.Contains(sec.HTML, `href="https://example.com/ref"`) || !strings.Contains(sec.HTML, `target="_blank"`) {
		t.Fatalf("external link attributes missing: %s", sec.HTML)
	}
	if !strings.Contains(sec.HTML, `src="/api/books/b1/resources/OEBPS/Images/pic.png?v=abc"`) {
		t.Fatalf("image src was not rewritten: %s", sec.HTML)
	}
	if !strings.Contains(sec.HTML, `data-epub-type="footnote"`) {
		t.Fatalf("epub:type should be preserved as data-epub-type: %s", sec.HTML)
	}
	if !strings.Contains(sec.HTML, `data-zr-block="0"`) {
		t.Fatalf("deterministic data-zr-block missing: %s", sec.HTML)
	}
	if sec.Anchors["ch1"] != 1 && sec.Anchors["ch1"] != 0 {
		t.Fatalf("unexpected anchor block index for ch1: %#v", sec.Anchors)
	}
	if strings.Contains(sec.CSS, "@font-face") || strings.Contains(sec.CSS, "SimSun") || strings.Contains(sec.CSS, "#000000") || strings.Contains(sec.CSS, "color: red") {
		t.Fatalf("sanitized CSS still contains stripped rules: %s", sec.CSS)
	}
	if !strings.Contains(sec.CSS, ".zr-chapter-body") || !strings.Contains(sec.CSS, "text-align: center") || !strings.Contains(sec.CSS, "font-style: italic") || !strings.Contains(sec.CSS, "currentColor") {
		t.Fatalf("sanitized CSS lost expected structural styles: %s", sec.CSS)
	}
	if sec.BlockCount != len(payload.Blocks) || sec.BlockCount < 4 {
		t.Fatalf("expected >=4 blocks, got count=%d blocks=%#v", sec.BlockCount, payload.Blocks)
	}
}

func TestSanitizePreservesBlockOrderAcrossUnwrappedMarkup(t *testing.T) {
	raw := `<?xml version="1.0"?><body><custom><p id="start">甲<nested>` +
		`<em id="inline" onclick="bad()">乙</em><!-- comment --><script>drop</script></nested>` +
		"<a id=\"inside\" / \n\t>丙<br/>丁</p></custom><p>戊</p></body>"
	payload, err := SanitizeAndIndexChapter(0, raw, SanitizeOptions{})
	if err != nil {
		t.Fatal(err)
	}
	const wantHTML = `<p id="start" data-zr-block="0">甲<em id="inline">乙</em>` +
		`<a id="inside"></a>丙<br/>丁</p><p data-zr-block="1">戊</p>`
	if payload.Section.HTML != wantHTML {
		t.Fatalf("rendered chapter = %q, want %q", payload.Section.HTML, wantHTML)
	}
	wantBlocks := []PlainBlock{{Index: 0, Text: "甲乙丙\n丁"}, {Index: 1, Text: "戊"}}
	if !slices.Equal(payload.Blocks, wantBlocks) || payload.Section.CharCount != 6 {
		t.Fatalf("unexpected search text or character count: %+v", payload)
	}
	for _, id := range []string{"start", "inline", "inside"} {
		if index, ok := payload.Section.Anchors[id]; !ok || index != 0 {
			t.Fatalf("unexpected anchor %q: %v", id, payload.Section.Anchors)
		}
	}
}

func TestChapterTextIndexMatchesRenderedBlocks(t *testing.T) {
	raw := `<body>开头<custom>😀<em style="color: red">行内</em></custom>` +
		`<p><img src="image.png"/>混排<br/>换行<a href="#end">链接</a></p>` +
		"<pre>\n\tfirst\n\tsecond\n</pre>" +
		`<aside><p hidden>隐藏文本</p></aside><p id="end">结束</p><script>drop</script></body>`
	full, err := SanitizeAndIndexChapter(0, raw, SanitizeOptions{})
	if err != nil {
		t.Fatal(err)
	}
	blocks, err := indexChapterText(raw)
	if err != nil || !slices.Equal(blocks, full.Blocks) {
		t.Fatalf("text-only blocks = %+v, want %+v (%v)", blocks, full.Blocks, err)
	}

	const malformed = `<svg><wbr>unexpected children</wbr></svg>`
	_, renderErr := SanitizeAndIndexChapter(0, malformed, SanitizeOptions{})
	_, searchErr := indexChapterText(malformed)
	if renderErr == nil || searchErr == nil || renderErr.Error() != searchErr.Error() {
		t.Fatalf("expected the same error for malformed markup: render=%v, search=%v", renderErr, searchErr)
	}
}

func TestNormalizeXHTMLPreservesOtherClosingSuffixes(t *testing.T) {
	const raw = `<span title="a>b"/><br /><svg><path d="M0 0"/></svg><span id="next"/>end`
	const want = `<span title="a>b"/><br /><svg><path d="M0 0"/></svg><span id="next"></span>end`
	if got := normalizeXHTMLSelfClosingTags(raw); got != want {
		t.Fatalf("normalized XHTML = %q, want %q", got, want)
	}
}

func TestLinkedStylesheetMemoPreservesBookContextAndImportDepth(t *testing.T) {
	const linked = `<link rel="stylesheet" href="style.css"/><p>Chapter</p>`
	var memo stylesheetMemo
	for _, fixture := range []struct {
		name, css, wrappedHTML string
	}{
		{"resource", `.book { list-style: ur/**/l("icon.png"); }`, linked},
		{"import", `@im/**/port "theme.css"; .book { margin: 1em; }`,
			`<link rel="stylesheet" href="theme.css"/>` + linked},
		{"depth", `@media screen { .book { margin: 1em; } }`,
			`<link rel="stylesheet" href="wrapper.css"/><p>Chapter</p>`},
	} {
		t.Run(fixture.name, func(t *testing.T) {
			for index, chapter := range []string{linked, fixture.wrappedHTML} {
				bookID := []string{"first", "second"}[index]
				opts := SanitizeOptions{
					LoadStylesheet: func(_, href string) (string, string, bool) {
						switch href {
						case "style.css":
							return fixture.css, href, true
						case "theme.css":
							return "." + bookID + " { text-align: center; }", href, true
						case "wrapper.css":
							return `@import "style.css";`, href, true
						default:
							return "", "", false
						}
					},
					ResolveResource: func(_, href string) string {
						return "/api/books/" + bookID + "/resources/" + href
					},
				}
				want, err := SanitizeAndIndexChapter(index, chapter, opts)
				if err != nil {
					t.Fatal(err)
				}
				opts.stylesheetMemo = &memo
				got, err := SanitizeAndIndexChapter(index, chapter, opts)
				if err != nil {
					t.Fatal(err)
				}
				if got.Section.CSS != want.Section.CSS {
					t.Fatalf("cached CSS for %s = %q, want %q", bookID, got.Section.CSS, want.Section.CSS)
				}
			}
		})
	}
}

func TestTextSearchMatcherUTF16Offsets(t *testing.T) {
	// Include surrogate pair emoji (2 UTF-16 units) before target match.
	text := "Hello 😀 世界 World world"
	matches := slices.Collect(newTextSearchMatcher("WORLD").matches(text))
	if len(matches) != 2 {
		t.Fatalf("expected 2 matches, got %d: %#v", len(matches), matches)
	}
	// "Hello " (6) + "😀" (2) + " 世界 " (4) = 12 UTF-16 units
	if matches[0].StartUTF16 != 12 || matches[0].EndUTF16 != 17 {
		t.Fatalf("first match UTF-16 bounds = [%d,%d), want [12,17)", matches[0].StartUTF16, matches[0].EndUTF16)
	}
	if got := text[matches[0].StartByte:matches[0].EndByte]; got != "World" {
		t.Fatalf("first match text = %q, want %q", got, "World")
	}
	if matches[1].StartUTF16 != 18 || matches[1].EndUTF16 != 23 {
		t.Fatalf("second match UTF-16 bounds = [%d,%d), want [18,23)", matches[1].StartUTF16, matches[1].EndUTF16)
	}
}

func TestSearchTextMatchesUnicodeAndNonOverlapping(t *testing.T) {
	for _, test := range []struct {
		name, text, query string
		want              []textMatch
	}{
		{
			name:  "case mapping changes byte width",
			text:  "📖KkK",
			query: " Kk ",
			want:  []textMatch{{4, 8, 2, 4}},
		},
		{
			name:  "supplementary letter and invalid UTF-8",
			text:  "!\xff𐐀𐐨",
			query: "�𐐨𐐀",
			want:  []textMatch{{1, 10, 1, 6}},
		},
		{
			name:  "no synthetic replacement rune at end",
			text:  "好",
			query: "好�",
		},
		{
			name:  "preserves lowercase matching rules",
			text:  "Σςσ",
			query: "Σ",
			want:  []textMatch{{0, 2, 0, 1}, {4, 6, 2, 3}},
		},
		{
			name:  "resumes at the next rune after a partial match",
			text:  "aaaab aaab",
			query: "aaab",
			want:  []textMatch{{1, 5, 1, 5}, {6, 10, 6, 10}},
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			matcher := newTextSearchMatcher(strings.TrimSpace(test.query))
			got := slices.Collect(matcher.matches(test.text))
			if !slices.Equal(got, test.want) {
				t.Fatalf("matches = %+v, want %+v", got, test.want)
			}
		})
	}
}

func TestBuildSearchExcerptUsesRuneWindows(t *testing.T) {
	left := "删" + strings.Repeat("📖", 26) + "\t\n"
	match := "匹配　文本"
	right := strings.Repeat("界", 34) + "\n " + "删"
	got := buildSearchExcerpt(left+match+right, len(left), len(left)+len(match))
	want := SearchExcerpt{
		Pre:   "…" + strings.Repeat("📖", 26) + " ",
		Match: "匹配 文本",
		Post:  strings.Repeat("界", 34) + " …",
	}
	if got != want {
		t.Fatalf("excerpt = %+v, want %+v", got, want)
	}
}

func TestNormalizePreBlocksDedentsAndPreservesInlineMarkup(t *testing.T) {
	raw := `<html><body>
<pre id="8ILEK">
    <b id="8ILEL"># src/datagen -w 10 -d /mnt/data/dbt2-w10</b>
    warehouses = 10
      nested = true

    Finished!

</pre>
<pre id="p2"><p>    line one</p><p>      line two<br/>    line three</p></pre>
</body></html>`

	payload, err := SanitizeAndIndexChapter(0, raw, SanitizeOptions{})
	if err != nil {
		t.Fatalf("SanitizeAndIndexChapter failed: %v", err)
	}

	wantBlock0 := "# src/datagen -w 10 -d /mnt/data/dbt2-w10\nwarehouses = 10\n  nested = true\n\nFinished!"
	if len(payload.Blocks) != 2 {
		t.Fatalf("expected 2 blocks, got %d: %#v", len(payload.Blocks), payload.Blocks)
	}
	if payload.Blocks[0].Text != wantBlock0 {
		t.Fatalf("block 0 text =\n%q\nwant:\n%q", payload.Blocks[0].Text, wantBlock0)
	}
	if !strings.Contains(payload.Section.HTML, `<b id="8ILEL"># src/datagen -w 10 -d /mnt/data/dbt2-w10</b>`) {
		t.Fatalf("inline bold tag/id lost in normalized <pre>: %s", payload.Section.HTML)
	}
	if payload.Section.Anchors["8ILEL"] != 0 {
		t.Fatalf("anchor 8ILEL = %d, want 0", payload.Section.Anchors["8ILEL"])
	}

	wantBlock1 := "line one\n  line two\nline three"
	if payload.Blocks[1].Text != wantBlock1 {
		t.Fatalf("block 1 text =\n%q\nwant:\n%q", payload.Blocks[1].Text, wantBlock1)
	}
}

func TestSanitizeCSSBlocksQuoteDesyncAndScopesBookSelectors(t *testing.T) {
	css := `
		body { text-align: left; }
		.body, .body-text, #body { margin-top: 1em; }
		p { width: "a;b"; }
		" } .evil { background: url(https://evil.example/track.png); position: fixed; } .x { margin: 0; }
		.leak { list-style-image: url("https://evil.example/a)b.png"); }
		.esc { list-style: u\72l(https://evil.example/x.png); }
		:host([data-zr-reader]) { opacity: 0; }
		button { margin: 10px; }
	`
	out := SanitizeStylesheet(css, "OEBPS/style.css", SanitizeOptions{}, map[string]bool{}, 0)

	if strings.Contains(out, "evil.example") || strings.Contains(out, "position: fixed") || strings.Contains(out, ":host") {
		t.Fatalf("unsafe CSS bypassed sanitizer: %s", out)
	}
	if strings.Contains(out, "..zr-chapter-body") || strings.Contains(out, "#.zr-chapter-body") {
		t.Fatalf("class/id selector containing body was corrupted: %s", out)
	}
	if !strings.Contains(out, ":where(.zr-chapter-body) .body") || !strings.Contains(out, ":where(.zr-chapter-body) .body-text") {
		t.Fatalf("expected .body and .body-text to be preserved and scoped: %s", out)
	}
	if !strings.Contains(out, ":where(.zr-chapter-body) button") {
		t.Fatalf("expected bare tag selector to be scoped under :where(.zr-chapter-body): %s", out)
	}
}

func TestSanitizeIndexesMixedInlineAndBlockContainers(t *testing.T) {
	raw := `<html><body>
		<div class="chapter">Intro line<p>Paragraph body</p></div>
		<ul><li>Parent item<ul><li>Nested item</li></ul></li></ul>
		<table><tr><td>Plain cell</td><td><p>Wrapped cell</p></td></tr></table>
		<p aid="kf8_anchor">Kindle anchor</p>
		<div id="trailing-empty"></div>
	</body></html>`

	payload, err := SanitizeAndIndexChapter(0, raw, SanitizeOptions{})
	if err != nil {
		t.Fatalf("SanitizeAndIndexChapter failed: %v", err)
	}

	var texts []string
	for _, b := range payload.Blocks {
		texts = append(texts, strings.TrimSpace(b.Text))
	}
	joined := strings.Join(texts, " | ")
	for _, want := range []string{"Intro line", "Paragraph body", "Parent item", "Nested item", "Plain cell", "Wrapped cell", "Kindle anchor"} {
		if !strings.Contains(joined, want) {
			t.Fatalf("expected %q in indexed blocks, got: %s", want, joined)
		}
	}
	if _, ok := payload.Section.Anchors["kf8_anchor"]; !ok {
		t.Fatalf("expected aid attribute promoted to id anchor, got: %#v", payload.Section.Anchors)
	}
	if idx := payload.Section.Anchors["trailing-empty"]; idx >= len(payload.Blocks) {
		t.Fatalf("trailing empty anchor out of bounds: %d >= %d", idx, len(payload.Blocks))
	}
}

func TestSanitizeCSSBlocksQuoteBreakoutRootSiblingsAndRootDisplayNone(t *testing.T) {
	css := `
		p { list-style: url('data:image/png;x")} :host { background: red !important } .x { font-family: "'); }
		.bad-data { list-style: url('data:image/png;notbase64'); }
		.good-data { list-style: url('data:image/png;base64,iVBORw0KGgo='); }
		body ~ .zr-highlight-layer { display: none; }
		body.foo ~ .zr-highlight-layer { display: none; }
		body + * { opacity: 0; }
		html body { text-indent: 2em; display: none; }
		.zr-chapter-body-custom { margin-top: 1em; display: none; }
		@media screen and (min-width: 1px) { .ok { text-align: center; } }
		@media "{" { .evil-media { opacity: 0; } }
		@media screen and url(https://evil.example/x) { .evil-media2 { opacity: 0; } }
	`
	out := SanitizeStylesheet(css, "OEBPS/style.css", SanitizeOptions{}, map[string]bool{}, 0)

	for _, forbidden := range []string{":host", "evil.example", "notbase64", ".zr-highlight-layer", "body + *", "evil-media", "evil-media2"} {
		if strings.Contains(out, forbidden) {
			t.Fatalf("unsafe CSS %q survived sanitization:\n%s", forbidden, out)
		}
	}
	if !strings.Contains(out, `url("data:image/png;base64,iVBORw0KGgo=")`) {
		t.Fatalf("expected valid base64 data URI to be preserved:\n%s", out)
	}
	if !strings.Contains(out, ":where(.zr-chapter-body) { text-indent: 2em }") {
		t.Fatalf("expected collapsed html body rule without display:none:\n%s", out)
	}
	if !strings.Contains(out, ":where(.zr-chapter-body) .zr-chapter-body-custom { margin-top: 1em; display: none }") {
		t.Fatalf("expected non-root .zr-chapter-body-custom selector to stay scoped and keep display:none:\n%s", out)
	}
	if !strings.Contains(out, "@media screen and (min-width: 1px)") || !strings.Contains(out, ":where(.zr-chapter-body) .ok") {
		t.Fatalf("expected valid @media block to be preserved:\n%s", out)
	}

	inlinePayload, err := SanitizeAndIndexChapter(0, `<p style="list-style: url('data:image/png;x&quot;)} :host { color: red } .x { font-family: &quot;')">hi</p>`, SanitizeOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(inlinePayload.Section.HTML, ":host") || strings.Contains(inlinePayload.Section.HTML, "list-style") {
		t.Fatalf("unsafe inline CSS survived sanitization: %s", inlinePayload.Section.HTML)
	}
}

func TestSanitizeStylesheetStripsCommentsInLinkedCSS(t *testing.T) {
	css := `/* note: contains colon; and } */ p { text-align: center; /* inner */ margin-top: 1em; } .q { content: "keep /* not a comment */ \"quoted\""; }`
	out := SanitizeStylesheet(css, "style.css", SanitizeOptions{}, map[string]bool{}, 1)
	if !strings.Contains(out, "text-align: center") || !strings.Contains(out, "margin-top: 1em") {
		t.Fatalf("expected linked CSS rules to survive comments, got: %q", out)
	}
	if strings.Contains(out, "note:") || strings.Contains(out, "inner") {
		t.Fatalf("expected comments stripped from linked CSS, got: %q", out)
	}
	if stripped := stripCSSComments(`a { color: red; } /* unterminated`); !strings.Contains(stripped, "color: red") || strings.Contains(stripped, "unterminated") {
		t.Fatalf("unexpected unterminated comment strip: %q", stripped)
	}
	if preserved := stripCSSComments(`a { content: "/* keep */"; }`); !strings.Contains(preserved, `"/* keep */"`) {
		t.Fatalf("expected quoted comment marker preserved, got: %q", preserved)
	}
}
