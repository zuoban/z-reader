package bookrender

import (
	"fmt"
	"iter"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf16"
	"unicode/utf8"

	"golang.org/x/net/html"
	"golang.org/x/net/html/atom"
)

type SanitizeOptions struct {
	DocumentPath          string
	ExtraCSS              []string
	PreCleanedExtraCSS    []string
	ResolveResource       func(basePath, rawRef string) string
	ResolveHref           func(basePath, rawHref string) string
	ResolveStylesheetPath func(basePath, rawHref string) (resolvedBase string, ok bool)
	LoadStylesheet        func(basePath, rawHref string) (cssText string, resolvedBase string, ok bool)
	stylesheetMemo        *stylesheetMemo
	epubCSSCache          *epubPackageCache
	epubVersionTag        string
}

var (
	droppedTags = map[string]bool{
		"script": true, "noscript": true, "iframe": true, "frame": true,
		"frameset": true, "object": true, "embed": true, "applet": true,
		"form": true, "input": true, "button": true, "select": true,
		"textarea": true, "meta": true, "base": true, "link": true,
		"title": true, "head": true, "style": true, "audio": true,
		"video": true, "source": true, "track": true, "canvas": true,
	}

	allowedHTMLTags = map[string]bool{
		"div": true, "section": true, "article": true, "aside": true,
		"header": true, "footer": true, "main": true, "nav": true,
		"h1": true, "h2": true, "h3": true, "h4": true, "h5": true, "h6": true,
		"hgroup": true, "p": true, "blockquote": true, "pre": true, "code": true,
		"kbd": true, "samp": true, "ul": true, "ol": true, "li": true,
		"dl": true, "dt": true, "dd": true, "figure": true, "figcaption": true,
		"table": true, "thead": true, "tbody": true, "tfoot": true,
		"tr": true, "th": true, "td": true, "caption": true,
		"colgroup": true, "col": true, "hr": true, "br": true, "wbr": true,
		"span": true, "a": true, "em": true, "strong": true, "b": true,
		"i": true, "u": true, "s": true, "del": true, "ins": true,
		"mark": true, "small": true, "sub": true, "sup": true, "q": true,
		"cite": true, "abbr": true, "dfn": true, "time": true,
		"ruby": true, "rt": true, "rp": true, "bdi": true, "bdo": true,
		"details": true, "summary": true, "img": true, "center": true,
	}

	allowedSVGTags = map[string]bool{
		"svg": true, "g": true, "path": true, "rect": true, "circle": true,
		"ellipse": true, "line": true, "polyline": true, "polygon": true,
		"text": true, "tspan": true, "defs": true, "clippath": true,
		"use": true, "image": true, "desc": true,
	}

	leafBlockTags = map[string]bool{
		"p": true, "h1": true, "h2": true, "h3": true, "h4": true, "h5": true, "h6": true,
		"li": true, "blockquote": true, "pre": true, "figcaption": true,
		"dt": true, "dd": true, "tr": true, "hr": true, "figure": true,
	}

	containerBlockTags = map[string]bool{
		"div": true, "section": true, "article": true, "aside": true,
		"header": true, "footer": true, "main": true, "nav": true,
		"center": true, "details": true, "summary": true,
		"td": true, "th": true,
	}

	voidHTMLTags = map[string]bool{
		"area": true, "base": true, "br": true, "col": true, "embed": true,
		"hr": true, "img": true, "input": true, "link": true, "meta": true,
		"param": true, "source": true, "track": true, "wbr": true,
	}

	allowedGlobalAttrs = map[string]bool{
		"id": true, "class": true, "lang": true, "dir": true,
		"role": true, "title": true, "align": true, "hidden": true,
		"aria-hidden": true, "aria-label": true,
	}

	allowedTagAttrs = map[string]map[string]bool{
		"img":      {"alt": true, "width": true, "height": true, "loading": true},
		"td":       {"colspan": true, "rowspan": true, "valign": true},
		"th":       {"colspan": true, "rowspan": true, "scope": true, "valign": true},
		"col":      {"span": true},
		"colgroup": {"span": true},
		"ol":       {"start": true, "type": true, "reversed": true},
		"li":       {"value": true},
		"details":  {"open": true},
		"time":     {"datetime": true},
	}

	allowedSVGAttrs = map[string]bool{
		"viewbox": true, "preserveaspectratio": true, "width": true, "height": true,
		"d": true, "fill": true, "stroke": true, "stroke-width": true,
		"stroke-linecap": true, "stroke-linejoin": true, "opacity": true,
		"transform": true, "points": true, "x": true, "y": true,
		"x1": true, "y1": true, "x2": true, "y2": true,
		"cx": true, "cy": true, "r": true, "rx": true, "ry": true,
		"text-anchor": true, "dominant-baseline": true,
	}

	allowedCSSProperties = map[string]bool{
		"text-align": true, "text-indent": true, "text-decoration": true,
		"text-decoration-line": true, "text-decoration-style": true,
		"text-transform": true, "letter-spacing": true, "word-spacing": true,
		"font-weight": true, "font-style": true, "font-variant": true,
		"font-variant-caps": true, "vertical-align": true, "white-space": true,
		"margin": true, "margin-top": true, "margin-bottom": true,
		"margin-left": true, "margin-right": true,
		"margin-block": true, "margin-block-start": true, "margin-block-end": true,
		"margin-inline": true, "margin-inline-start": true, "margin-inline-end": true,
		"padding": true, "padding-top": true, "padding-bottom": true,
		"padding-left": true, "padding-right": true,
		"padding-block": true, "padding-block-start": true, "padding-block-end": true,
		"padding-inline": true, "padding-inline-start": true, "padding-inline-end": true,
		"border": true, "border-top": true, "border-bottom": true,
		"border-left": true, "border-right": true, "border-width": true,
		"border-style": true, "border-radius": true, "border-collapse": true,
		"border-spacing": true, "width": true, "max-width": true,
		"min-width": true, "height": true, "max-height": true,
		"display": true, "float": true, "clear": true,
		"list-style": true, "list-style-type": true, "list-style-position": true,
		"break-inside": true, "page-break-inside": true,
		"break-after": true, "page-break-after": true,
		"break-before": true, "page-break-before": true,
		"writing-mode": true, "text-orientation": true,
		"table-layout": true, "caption-side": true, "empty-cells": true,
		"column-span": true, "box-sizing": true, "overflow-wrap": true,
		"word-break": true, "hyphens": true, "opacity": true,
		"justify-content": true, "align-items": true, "gap": true,
	}

	cssCommentRe         = regexp.MustCompile(`/\*[\s\S]*?\*/`)
	cssImportRe          = regexp.MustCompile(`(?i)@import\s+(?:url\(\s*)?['"]?([^'"\)\s;]+)['"]?\s*\)?[^;]*;`)
	cssURLRe             = regexp.MustCompile(`(?i)url\(\s*(?:"([^"\\]*)"|'([^'\\]*)'|([^'"\)\s\\]*))\s*\)`)
	cssImportantSuffixRe = regexp.MustCompile(`(?i)!\s*important\s*$`)
	cssUnsafeValueRe     = regexp.MustCompile(`(?i)(expression\s*\(|javascript:|vbscript:|@import|behavior\s*:|-moz-binding|image-set\s*\()`)
	safeDataImageRe      = regexp.MustCompile(`(?i:^data:image/(?:png|jpe?g|gif|webp);base64,)[A-Za-z0-9+/]+={0,2}$`)
	cssColorTokenRe      = regexp.MustCompile(`(?i)(#[0-9a-f]{3,8}\b|(?:rgb|hsl)a?\([^)]*\)|\b(?:black|white|red|blue|green|gray|grey|silver|maroon|navy|teal|olive|purple|fuchsia|lime|aqua|yellow|orange|brown|ivory|beige|linen|wheat|cornsilk)\b)`)
)

func isHTMLSpace(b byte) bool {
	return b == ' ' || b == '\t' || b == '\n' || b == '\f' || b == '\r'
}

func hasASCIIPrefixFoldStr(s, lowerPrefix string) bool {
	if len(s) < len(lowerPrefix) {
		return false
	}
	for i := 0; i < len(lowerPrefix); i++ {
		c := s[i]
		if 'A' <= c && c <= 'Z' {
			c += 'a' - 'A'
		}
		if c != lowerPrefix[i] {
			return false
		}
	}
	return true
}

func containsASCIIFold(s, lowerSub string) bool {
	n := len(lowerSub)
	if n == 0 {
		return true
	}
	if len(s) < n {
		return false
	}
	first := lowerSub[0]
	limit := len(s) - n
	for i := 0; i <= limit; i++ {
		c := s[i]
		if 'A' <= c && c <= 'Z' {
			c += 'a' - 'A'
		}
		if c == first && (n == 1 || hasASCIIPrefixFoldStr(s[i+1:], lowerSub[1:])) {
			return true
		}
	}
	return false
}

func countASCIIFold(s, lowerSub string) int {
	n := len(lowerSub)
	if n == 0 || len(s) < n {
		return 0
	}
	first := lowerSub[0]
	count := 0
	limit := len(s) - n
	for i := 0; i <= limit; {
		c := s[i]
		if 'A' <= c && c <= 'Z' {
			c += 'a' - 'A'
		}
		if c == first && (n == 1 || hasASCIIPrefixFoldStr(s[i+1:], lowerSub[1:])) {
			count++
			i += n
			continue
		}
		i++
	}
	return count
}

func mayContainCSSColorToken(s string) bool {
	alphaRun := 0
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c == '#' || c == '(' {
			return true
		}
		if ('a' <= c && c <= 'z') || ('A' <= c && c <= 'Z') {
			alphaRun++
			if alphaRun >= 3 {
				return true
			}
		} else {
			alphaRun = 0
		}
	}
	return false
}

func stripLeadingXMLDecl(raw string) string {
	i := 0
	for i < len(raw) && isHTMLSpace(raw[i]) {
		i++
	}
	if !hasASCIIPrefixFoldStr(raw[i:], "<?xml") {
		return raw
	}
	end := strings.IndexByte(raw[i+5:], '>')
	if end < 0 {
		return raw
	}
	closeIdx := i + 5 + end
	if closeIdx > i+5 && raw[closeIdx-1] == '?' {
		return raw[closeIdx+1:]
	}
	return raw
}

func selfClosingTagName(span string) (string, bool) {
	if len(span) < 3 || span[0] != '<' {
		return "", false
	}
	c := span[1]
	if !(('a' <= c && c <= 'z') || ('A' <= c && c <= 'Z')) {
		return "", false
	}
	i := 2
	for i < len(span) {
		b := span[i]
		if ('a' <= b && b <= 'z') || ('A' <= b && b <= 'Z') || ('0' <= b && b <= '9') || b == ':' || b == '-' {
			i++
			continue
		}
		break
	}
	if i >= len(span) {
		return "", false
	}
	if span[i] != '/' && !isHTMLSpace(span[i]) {
		return "", false
	}
	return span[1:i], true
}

func normalizeXHTMLSelfClosingTags(raw string) string {
	raw = stripLeadingXMLDecl(raw)
	var out strings.Builder
	written := 0
	for start := 0; start < len(raw); {
		closingOffset := strings.IndexByte(raw[start:], '>')
		if closingOffset < 0 {
			break
		}
		closing := start + closingOffset
		slash := closing - 1
		for slash >= start && isHTMLSpace(raw[slash]) {
			slash--
		}
		// The pattern cannot cross '>'. Only inspect spans with a self-closing suffix.
		if slash >= start && raw[slash] == '/' {
			if tagStart := strings.LastIndexByte(raw[start:slash], '<'); tagStart >= 0 {
				if name, ok := selfClosingTagName(raw[start+tagStart : slash+1]); ok {
					tag := trimLowerASCII(name)
					if !voidHTMLTags[tag] && !allowedSVGTags[tag] {
						out.WriteString(raw[written:slash])
						out.WriteString("></")
						out.WriteString(name)
						out.WriteByte('>')
						written = closing + 1
					}
				}
			}
		}
		start = closing + 1
	}
	if written == 0 {
		return raw
	}
	out.WriteString(raw[written:])
	return out.String()
}

// SanitizeAndIndexChapter cleans raw book HTML + stylesheets, rewrites resource/internal links,
// stamps deterministic data-zr-block markers, and extracts plain text blocks for search.
func SanitizeAndIndexChapter(
	sectionIndex int,
	rawHTML string,
	opts SanitizeOptions,
) (*SectionCachePayload, error) {
	doc, err := parseChapter(rawHTML)
	if err != nil {
		return nil, err
	}

	var cssChunks []string
	visitedCSS := make(map[string]bool)
	collectDocumentStyles(doc, opts, visitedCSS, &cssChunks)
	for _, preCleaned := range opts.PreCleanedExtraCSS {
		if preCleaned != "" {
			cssChunks = append(cssChunks, preCleaned)
		}
	}
	for _, extra := range opts.ExtraCSS {
		if cleaned := SanitizeStylesheet(extra, opts.DocumentPath, opts, visitedCSS, 0); cleaned != "" {
			cssChunks = append(cssChunks, cleaned)
		}
	}

	container, cached := normalizeChapterBodyMemo(doc, &opts)
	anchors := make(map[string]int)
	blocks := []PlainBlock{}
	stampBlocksAndCollectMemo(container, anchors, &blocks, cached)
	if len(blocks) > 0 {
		lastIdx := len(blocks) - 1
		for id, blkIdx := range anchors {
			if blkIdx > lastIdx {
				anchors[id] = lastIdx
			}
		}
	}

	// Reserve for text and block markers that survived sanitization, not for
	// discarded source markup (which can be much larger than the result).
	outputBytes := len(blocks) * len(` data-zr-block="0"`)
	charCount := 0
	for _, blk := range blocks {
		outputBytes += len(blk.Text)
		charCount += UTF16Len(blk.Text)
	}
	var out strings.Builder
	out.Grow(outputBytes)
	for child := container.FirstChild; child != nil; child = child.NextSibling {
		if err := html.Render(&out, child); err != nil {
			return nil, err
		}
	}

	return &SectionCachePayload{
		Section: RenderedSection{
			Index:      sectionIndex,
			HTML:       strings.TrimSpace(out.String()),
			CSS:        strings.Join(cssChunks, "\n"),
			BlockCount: len(blocks),
			CharCount:  charCount,
			Anchors:    anchors,
		},
		Blocks: blocks,
	}, nil
}

func parseChapter(rawHTML string) (*html.Node, error) {
	return html.Parse(strings.NewReader(normalizeXHTMLSelfClosingTags(rawHTML)))
}

func normalizeChapterBody(doc *html.Node, opts *SanitizeOptions) *html.Node {
	container, _ := normalizeChapterBodyMemo(doc, opts)
	return container
}

func normalizeChapterBodyMemo(doc *html.Node, opts *SanitizeOptions) (*html.Node, map[*html.Node]bool) {
	body := findElement(doc, "body")
	if body == nil {
		body = doc
	}

	sanitizeChildren(body, false, opts)
	container := &html.Node{Type: html.ElementNode, DataAtom: atom.Div, Data: "div"}
	for child := body.FirstChild; child != nil; child = body.FirstChild {
		body.RemoveChild(child)
		container.AppendChild(child)
	}
	memo := make(map[*html.Node]bool)
	var preNodes []*html.Node
	computeDescendantBlocks(container, memo, &preNodes, false)
	wrapMixedInlineRunsMemo(container, true, memo)
	for _, pre := range preNodes {
		normalizeSinglePre(pre)
		if memo[pre] && !hasDescendantBlock(pre) {
			delete(memo, pre)
		}
	}
	return container, memo
}

func indexChapterText(rawHTML string) ([]PlainBlock, error) {
	doc, err := parseChapter(rawHTML)
	if err != nil {
		return nil, err
	}
	container, memo := normalizeChapterBodyMemo(doc, nil)
	// Like the renderer, reject malformed trees such as void HTML tags with
	// children inside foreign markup.
	for node := range container.Descendants() {
		if node.FirstChild != nil && voidHTMLTags[node.Data] {
			return nil, fmt.Errorf("html: void element <%s> has child nodes", node.Data)
		}
	}
	blocks := []PlainBlock{}
	stampBlocksAndCollectMemo(container, nil, &blocks, memo)
	return blocks, nil
}

func collectDocumentStyles(
	node *html.Node,
	opts SanitizeOptions,
	visited map[string]bool,
	out *[]string,
) {
	if node == nil {
		return
	}
	if node.Type == html.ElementNode {
		tag := strings.ToLower(node.Data)
		switch tag {
		case "style":
			var b strings.Builder
			for c := node.FirstChild; c != nil; c = c.NextSibling {
				if c.Type == html.TextNode {
					b.WriteString(c.Data)
				}
			}
			if cleaned := SanitizeStylesheet(b.String(), opts.DocumentPath, opts, visited, 0); cleaned != "" {
				*out = append(*out, cleaned)
			}
			return
		case "link":
			rel := strings.ToLower(getAttr(node, "rel"))
			href := strings.TrimSpace(getAttr(node, "href"))
			relTokens := strings.Fields(rel)
			isStylesheet := false
			isAlternate := false
			for _, tok := range relTokens {
				if tok == "stylesheet" {
					isStylesheet = true
				} else if tok == "alternate" {
					isAlternate = true
				}
			}
			if isStylesheet && !isAlternate && href != "" && opts.LoadStylesheet != nil {
				if opts.ResolveStylesheetPath != nil && opts.epubCSSCache != nil && opts.epubVersionTag != "" {
					if resolvedBase, ok := opts.ResolveStylesheetPath(opts.DocumentPath, href); ok {
						if visited[resolvedBase] {
							return
						}
						if cached, hit := opts.epubCSSCache.getCleanCSS(opts.epubVersionTag, resolvedBase, 1, visited); hit {
							visited[resolvedBase] = true
							if cached != "" {
								*out = append(*out, cached)
							}
							return
						}
					}
				}
				if cssText, resolvedBase, ok := opts.LoadStylesheet(opts.DocumentPath, href); ok {
					if !visited[resolvedBase] {
						visited[resolvedBase] = true
						if cleaned := opts.stylesheetMemo.sanitizeLinked(cssText, resolvedBase, opts, visited, 1); cleaned != "" {
							*out = append(*out, cleaned)
						}
					}
				}
			}
			return
		case "noscript":
			return
		}
	}
	for c := node.FirstChild; c != nil; c = c.NextSibling {
		collectDocumentStyles(c, opts, visited, out)
	}
}

func findElement(node *html.Node, name string) *html.Node {
	if node == nil {
		return nil
	}
	if node.Type == html.ElementNode && strings.EqualFold(node.Data, name) {
		return node
	}
	for c := node.FirstChild; c != nil; c = c.NextSibling {
		if found := findElement(c, name); found != nil {
			return found
		}
	}
	return nil
}

func getAttr(node *html.Node, name string) string {
	for _, a := range node.Attr {
		if strings.EqualFold(a.Key, name) {
			return a.Val
		}
	}
	return ""
}

func isDroppedAtom(a atom.Atom) bool {
	switch a {
	case atom.Script, atom.Noscript, atom.Iframe, atom.Frame, atom.Frameset,
		atom.Object, atom.Embed, atom.Applet, atom.Form, atom.Input, atom.Button,
		atom.Select, atom.Textarea, atom.Meta, atom.Base, atom.Link, atom.Title,
		atom.Head, atom.Style, atom.Audio, atom.Video, atom.Source, atom.Track,
		atom.Canvas:
		return true
	}
	return false
}

func isAllowedHTMLAtom(a atom.Atom) bool {
	switch a {
	case atom.Div, atom.Section, atom.Article, atom.Aside, atom.Header, atom.Footer,
		atom.Main, atom.Nav, atom.H1, atom.H2, atom.H3, atom.H4, atom.H5, atom.H6,
		atom.Hgroup, atom.P, atom.Blockquote, atom.Pre, atom.Code, atom.Kbd, atom.Samp,
		atom.Ul, atom.Ol, atom.Li, atom.Dl, atom.Dt, atom.Dd, atom.Figure, atom.Figcaption,
		atom.Table, atom.Thead, atom.Tbody, atom.Tfoot, atom.Tr, atom.Th, atom.Td,
		atom.Caption, atom.Colgroup, atom.Col, atom.Hr, atom.Br, atom.Wbr, atom.Span,
		atom.A, atom.Em, atom.Strong, atom.B, atom.I, atom.U, atom.S, atom.Del, atom.Ins,
		atom.Mark, atom.Small, atom.Sub, atom.Sup, atom.Q, atom.Cite, atom.Abbr, atom.Dfn,
		atom.Time, atom.Ruby, atom.Rt, atom.Rp, atom.Bdi, atom.Bdo, atom.Details,
		atom.Summary, atom.Img, atom.Center:
		return true
	}
	return false
}

// sanitizeChildren edits the parser's private tree, keeping the original node order.
func sanitizeChildren(parent *html.Node, inSVG bool, opts *SanitizeOptions) {
	for node := parent.FirstChild; node != nil; {
		next := node.NextSibling
		switch node.Type {
		case html.TextNode:
			// Parsed text contains no attributes or child nodes.
		case html.ElementNode:
			a := node.DataAtom
			if a != 0 {
				if isDroppedAtom(a) {
					parent.RemoveChild(node)
					break
				}
				childInSVG := inSVG || a == atom.Svg
				if isAllowedHTMLAtom(a) || (childInSVG && allowedSVGTags[node.Data]) {
					if opts == nil {
						node.Attr = nil
					} else {
						node.Attr = sanitizeAttributes(node.Data, node.Attr, childInSVG, *opts)
					}
					sanitizeChildren(node, childInSVG, opts)
					break
				}
				// Unwrap unknown tags only after sanitizing their descendants.
				sanitizeChildren(node, childInSVG, opts)
				for child := node.FirstChild; child != nil; child = node.FirstChild {
					node.RemoveChild(child)
					parent.InsertBefore(child, node)
				}
				parent.RemoveChild(node)
				break
			}
			tag := trimLowerASCII(node.Data)
			if droppedTags[tag] {
				parent.RemoveChild(node)
				break
			}
			childInSVG := inSVG || tag == "svg"
			if allowedHTMLTags[tag] || (childInSVG && allowedSVGTags[tag]) {
				node.Data = tag
				node.DataAtom = atom.Lookup([]byte(tag))
				if opts == nil {
					node.Attr = nil
				} else {
					node.Attr = sanitizeAttributes(tag, node.Attr, childInSVG, *opts)
				}
				sanitizeChildren(node, childInSVG, opts)
				break
			}
			// Unwrap unknown tags only after sanitizing their descendants.
			sanitizeChildren(node, childInSVG, opts)
			for child := node.FirstChild; child != nil; child = node.FirstChild {
				node.RemoveChild(child)
				parent.InsertBefore(child, node)
			}
			parent.RemoveChild(node)
		default:
			parent.RemoveChild(node)
		}
		node = next
	}
}

func trimASCII(s string) string {
	if len(s) == 0 || (s[0] > ' ' && s[len(s)-1] > ' ') {
		return s
	}
	return strings.TrimSpace(s)
}

func trimLowerASCII(s string) string {
	s = trimASCII(s)
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c >= 'A' && c <= 'Z' || c >= 0x80 {
			return strings.ToLower(s)
		}
	}
	return s
}

func sanitizeAttributes(
	tag string,
	attrs []html.Attribute,
	inSVG bool,
	opts SanitizeOptions,
) []html.Attribute {
	if len(attrs) == 0 && tag != "img" {
		return nil
	}
	var out []html.Attribute
	if tag == "a" {
		// <a href> can expand one attribute into up to three attributes.
		out = make([]html.Attribute, 0, len(attrs)+2)
	} else {
		// Reuse the freshly parsed private slice in-place (1:<=1 mapping).
		out = attrs[:0]
	}
	hasID := false
	nameFallback := ""
	aidFallback := ""

	for _, attr := range attrs {
		key := trimLowerASCII(attr.Key)
		val := trimASCII(attr.Val)
		if key == "" || strings.HasPrefix(key, "on") {
			continue
		}

		switch {
		case key == "id":
			if val != "" {
				hasID = true
				out = append(out, html.Attribute{Key: "id", Val: val})
			}
		case key == "name":
			if val != "" {
				nameFallback = val
			}
		case key == "aid":
			if val != "" {
				aidFallback = val
			}
		case key == "xml:lang":
			if val != "" {
				out = append(out, html.Attribute{Key: "lang", Val: val})
			}
		case key == "epub:type" || (attr.Namespace == "http://www.idpf.org/2007/ops" && key == "type"):
			if val != "" {
				out = append(out, html.Attribute{Key: "data-epub-type", Val: val})
			}
		case key == "ssml:ph" || (attr.Namespace == "http://www.w3.org/2001/10/synthesis" && key == "ph"):
			if val != "" {
				out = append(out, html.Attribute{Key: "data-ssml-ph", Val: val})
			}
		case key == "ssml:alphabet" || (attr.Namespace == "http://www.w3.org/2001/10/synthesis" && key == "alphabet"):
			if val != "" {
				out = append(out, html.Attribute{Key: "data-ssml-alphabet", Val: val})
			}
		case key == "style":
			if cleaned := sanitizeInlineStyle(val, opts.DocumentPath, opts); cleaned != "" {
				out = append(out, html.Attribute{Key: "style", Val: cleaned})
			}
		case tag == "a" && key == "href":
			out = appendLinkAttrs(out, val, opts)
		case tag == "img" && key == "src":
			if resolved := resolveSafeResource(val, opts.DocumentPath, opts); resolved != "" {
				out = append(out, html.Attribute{Key: "src", Val: resolved})
			}
		case tag == "img" && key == "srcset":
			if rewritten := rewriteSrcset(val, opts.DocumentPath, opts); rewritten != "" {
				out = append(out, html.Attribute{Key: "srcset", Val: rewritten})
			}
		case inSVG && tag == "image" && (key == "href" || key == "xlink:href"):
			if resolved := resolveSafeResource(val, opts.DocumentPath, opts); resolved != "" {
				out = append(out, html.Attribute{Key: "href", Val: resolved})
			}
		case inSVG && tag == "use" && (key == "href" || key == "xlink:href"):
			if strings.HasPrefix(val, "#") {
				out = append(out, html.Attribute{Key: "href", Val: val})
			}
		case allowedGlobalAttrs[key]:
			out = append(out, html.Attribute{Key: key, Val: val})
		case allowedTagAttrs[tag][key]:
			out = append(out, html.Attribute{Key: key, Val: val})
		case inSVG && allowedSVGAttrs[key]:
			out = append(out, html.Attribute{Key: attr.Key, Val: val})
		}
	}

	if !hasID {
		if nameFallback != "" {
			out = append(out, html.Attribute{Key: "id", Val: nameFallback})
		} else if aidFallback != "" {
			out = append(out, html.Attribute{Key: "id", Val: aidFallback})
		}
	}
	if tag == "img" {
		hasLoading := false
		for _, a := range out {
			if a.Key == "loading" {
				hasLoading = true
				break
			}
		}
		if !hasLoading {
			out = append(out, html.Attribute{Key: "loading", Val: "lazy"})
		}
	}
	return out
}

func appendLinkAttrs(out []html.Attribute, rawHref string, opts SanitizeOptions) []html.Attribute {
	href := trimASCII(rawHref)
	if href == "" {
		return out
	}
	if href[0] != '#' && strings.IndexByte(href, ':') >= 0 {
		if hasASCIIPrefixFoldStr(href, "javascript:") || hasASCIIPrefixFoldStr(href, "vbscript:") || hasASCIIPrefixFoldStr(href, "data:") {
			return out
		}
		if isExternalHTTPOrMailto(href) {
			return append(
				out,
				html.Attribute{Key: "href", Val: href},
				html.Attribute{Key: "target", Val: "_blank"},
				html.Attribute{Key: "rel", Val: "noopener noreferrer"},
			)
		}
	}
	if opts.ResolveHref != nil {
		if resolved := trimASCII(opts.ResolveHref(opts.DocumentPath, href)); resolved != "" {
			return append(
				out,
				html.Attribute{Key: "href", Val: "#zr-link"},
				html.Attribute{Key: "data-zr-href", Val: resolved},
			)
		}
	}
	return out
}

func isExternalHTTPOrMailto(raw string) bool {
	colon := strings.IndexByte(raw, ':')
	if colon <= 0 {
		return false
	}
	u, err := url.Parse(raw)
	if err != nil {
		return false
	}
	switch strings.ToLower(u.Scheme) {
	case "http", "https", "mailto":
		return true
	default:
		return false
	}
}

func resolveSafeResource(rawRef, basePath string, opts SanitizeOptions) string {
	ref := trimASCII(rawRef)
	if ref == "" {
		return ""
	}
	if strings.IndexByte(ref, ':') >= 0 {
		lower := strings.ToLower(ref)
		if strings.HasPrefix(lower, "javascript:") || strings.HasPrefix(lower, "vbscript:") {
			return ""
		}
		if strings.HasPrefix(lower, "data:") {
			if safeDataImageRe.MatchString(ref) {
				return ref
			}
			return ""
		}
		if strings.HasPrefix(lower, "http://") || strings.HasPrefix(lower, "https://") {
			return ""
		}
	}
	if opts.ResolveResource != nil {
		return opts.ResolveResource(basePath, ref)
	}
	return ""
}

func rewriteSrcset(raw, basePath string, opts SanitizeOptions) string {
	parts := strings.Split(raw, ",")
	var kept []string
	for _, part := range parts {
		fields := strings.Fields(strings.TrimSpace(part))
		if len(fields) == 0 {
			continue
		}
		resolved := resolveSafeResource(fields[0], basePath, opts)
		if resolved == "" {
			continue
		}
		if len(fields) > 1 {
			kept = append(kept, resolved+" "+strings.Join(fields[1:], " "))
		} else {
			kept = append(kept, resolved)
		}
	}
	return strings.Join(kept, ", ")
}

// stripCSSComments removes /* ... */ comments while leaving quoted strings intact.
func stripCSSComments(css string) string {
	if !strings.Contains(css, "/*") {
		return css
	}
	var out strings.Builder
	out.Grow(len(css))
	var quote byte
	for i := 0; i < len(css); i++ {
		ch := css[i]
		if quote != 0 {
			out.WriteByte(ch)
			if ch == '\\' && i+1 < len(css) {
				i++
				out.WriteByte(css[i])
			} else if ch == quote {
				quote = 0
			}
			continue
		}
		if ch == '"' || ch == '\'' {
			quote = ch
			out.WriteByte(ch)
			continue
		}
		if ch == '/' && i+1 < len(css) && css[i+1] == '*' {
			end := strings.Index(css[i+2:], "*/")
			if end < 0 {
				break
			}
			i += 2 + end + 1
			out.WriteByte(' ')
			continue
		}
		out.WriteByte(ch)
	}
	return out.String()
}

// SanitizeStylesheet strips unsafe/theme-breaking CSS while keeping structural book formatting.
func SanitizeStylesheet(
	rawCSS string,
	basePath string,
	opts SanitizeOptions,
	visited map[string]bool,
	depth int,
) string {
	if strings.TrimSpace(rawCSS) == "" || depth > 2 {
		return ""
	}
	css := stripCSSComments(rawCSS)

	var imported []string
	if containsASCIIFold(css, "@import") {
		if idxs := cssImportRe.FindAllStringSubmatchIndex(css, -1); len(idxs) > 0 {
			var rebuilt strings.Builder
			rebuilt.Grow(len(css))
			cursor := 0
			for _, m := range idxs {
				rebuilt.WriteString(css[cursor:m[0]])
				cursor = m[1]
				if opts.LoadStylesheet == nil || depth >= 2 || m[2] < 0 {
					continue
				}
				if nextCSS, nextBase, ok := opts.LoadStylesheet(basePath, css[m[2]:m[3]]); ok && !visited[nextBase] {
					visited[nextBase] = true
					if cleaned := opts.stylesheetMemo.sanitizeLinked(nextCSS, nextBase, opts, visited, depth+1); cleaned != "" {
						imported = append(imported, cleaned)
					}
				}
			}
			rebuilt.WriteString(css[cursor:])
			css = rebuilt.String()
		}
	}

	var rules []string
	rules = append(rules, imported...)
	pos := 0
	n := len(css)
	for pos < n {
		for pos < n && unicode.IsSpace(rune(css[pos])) {
			pos++
		}
		if pos >= n {
			break
		}
		if css[pos] == '@' {
			atEnd := findCSSAtRuleEnd(css, pos)
			atRule := strings.TrimSpace(css[pos:atEnd])
			pos = atEnd
			lower := strings.ToLower(atRule)
			if strings.HasPrefix(lower, "@media") {
				braceIdx := indexUnquotedByte(atRule, '{', 0)
				if braceIdx > 0 && strings.HasSuffix(atRule, "}") {
					header := strings.TrimSpace(atRule[:braceIdx])
					inner := atRule[braceIdx+1 : len(atRule)-1]
					if isSafeMediaHeader(header) {
						cleanedInner := SanitizeStylesheet(inner, basePath, opts, visited, depth+1)
						if cleanedInner != "" {
							rules = append(rules, header+" {\n"+cleanedInner+"\n}")
						}
					}
				}
			}
			// Drop @font-face, @keyframes, @page, @charset, @namespace, etc.
			continue
		}

		braceAbs := indexUnquotedByte(css, '{', pos)
		if braceAbs < 0 {
			break
		}
		selectorRaw := strings.TrimSpace(css[pos:braceAbs])
		blockStart := braceAbs + 1
		blockEnd := findMatchingBrace(css, blockStart)
		if blockEnd < 0 {
			break
		}
		declsRaw := css[blockStart:blockEnd]
		pos = blockEnd + 1

		selector, isRoot := sanitizeCSSSelector(selectorRaw)
		if selector == "" {
			continue
		}
		decls := sanitizeCSSDeclarations(declsRaw, basePath, opts, isRoot)
		if decls == "" {
			continue
		}
		rules = append(rules, selector+" { "+decls+" }")
	}

	return strings.Join(rules, "\n")
}

func indexUnquotedByte(s string, target byte, start int) int {
	inQuote := byte(0)
	for i := start; i < len(s); i++ {
		ch := s[i]
		if inQuote != 0 {
			if ch == '\\' && i+1 < len(s) {
				i++
				continue
			}
			if ch == inQuote || ch == '\n' || ch == '\r' {
				inQuote = 0
			}
			continue
		}
		if ch == '"' || ch == '\'' {
			inQuote = ch
			continue
		}
		if ch == target {
			return i
		}
	}
	return -1
}

func splitUnquotedCSS(s string, sep byte) ([]string, bool) {
	var parts []string
	inQuote := byte(0)
	start := 0
	for i := 0; i < len(s); i++ {
		ch := s[i]
		if inQuote != 0 {
			if ch == '\\' && i+1 < len(s) {
				i++
				continue
			}
			if ch == inQuote {
				inQuote = 0
			}
			continue
		}
		if ch == '"' || ch == '\'' {
			inQuote = ch
			continue
		}
		if ch == sep {
			parts = append(parts, s[start:i])
			start = i + 1
		}
	}
	if inQuote != 0 {
		return nil, false
	}
	parts = append(parts, s[start:])
	return parts, true
}

func findCSSAtRuleEnd(css string, start int) int {
	n := len(css)
	inQuote := byte(0)
	for i := start; i < n; i++ {
		ch := css[i]
		if inQuote != 0 {
			if ch == '\\' && i+1 < n {
				i++
				continue
			}
			if ch == inQuote || ch == '\n' || ch == '\r' {
				inQuote = 0
			}
			continue
		}
		switch ch {
		case '"', '\'':
			inQuote = ch
		case ';':
			return i + 1
		case '{':
			end := findMatchingBrace(css, i+1)
			if end < 0 {
				return n
			}
			return end + 1
		}
	}
	return n
}

func findMatchingBrace(css string, start int) int {
	depth := 1
	inQuote := byte(0)
	for i := start; i < len(css); i++ {
		ch := css[i]
		if inQuote != 0 {
			if ch == '\\' && i+1 < len(css) {
				i++
				continue
			}
			if ch == inQuote || ch == '\n' || ch == '\r' {
				inQuote = 0
			}
			continue
		}
		switch ch {
		case '"', '\'':
			inQuote = ch
		case '{':
			depth++
		case '}':
			depth--
			if depth == 0 {
				return i
			}
		}
	}
	return -1
}

func isCSSIdentByte(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') ||
		(b >= '0' && b <= '9') || b == '-' || b == '_'
}

const (
	rootSelectorWhere = ":where(.zr-chapter-body)"
	rootSelectorClass = ".zr-chapter-body"
)

func isSafeMediaHeader(header string) bool {
	if !strings.HasPrefix(strings.ToLower(header), "@media") {
		return false
	}
	if strings.ContainsAny(header, "\"'\\;{}") || strings.Contains(strings.ToLower(header), "url(") {
		return false
	}
	depth := 0
	for i := 0; i < len(header); i++ {
		ch := header[i]
		if (ch < 0x20 && ch != '\t' && ch != '\n' && ch != '\r') || ch == 0x7f {
			return false
		}
		switch ch {
		case '(':
			depth++
		case ')':
			depth--
			if depth < 0 {
				return false
			}
		}
	}
	return depth == 0
}

func hasSafeCSSURL(resolved string) bool {
	if resolved == "" {
		return false
	}
	for i := 0; i < len(resolved); i++ {
		ch := resolved[i]
		if ch <= 0x20 || ch == 0x7f {
			return false
		}
		switch ch {
		case '"', '\'', '(', ')', '\\':
			return false
		}
	}
	return true
}

func collapseRootSelectorChain(sel string) string {
	for {
		idx := strings.Index(sel, rootSelectorWhere)
		if idx < 0 {
			return sel
		}
		after := idx + len(rootSelectorWhere)
		rest := sel[after:]
		j := 0
		for j < len(rest) && (rest[j] == ' ' || rest[j] == '\t' || rest[j] == '\n' || rest[j] == '\r') {
			j++
		}
		hasSpace := j > 0
		hasChild := false
		if j < len(rest) && rest[j] == '>' {
			hasChild = true
			j++
			for j < len(rest) && (rest[j] == ' ' || rest[j] == '\t' || rest[j] == '\n' || rest[j] == '\r') {
				j++
			}
		}
		if (hasSpace || hasChild) && strings.HasPrefix(rest[j:], rootSelectorWhere) {
			sel = sel[:idx] + rootSelectorWhere + rest[j+len(rootSelectorWhere):]
			continue
		}
		return sel[:after] + collapseRootSelectorChain(rest)
	}
}

func rewriteStandaloneRootTags(sel string) string {
	if !containsASCIIFold(sel, "html") && !containsASCIIFold(sel, "body") {
		return collapseRootSelectorChain(sel)
	}
	var b strings.Builder
	b.Grow(len(sel) + 24)
	n := len(sel)
	for i := 0; i < n; {
		matched := 0
		if i+4 <= n && (strings.EqualFold(sel[i:i+4], "html") || strings.EqualFold(sel[i:i+4], "body")) {
			prevOK := i == 0 || (!isCSSIdentByte(sel[i-1]) && sel[i-1] != '.' && sel[i-1] != '#')
			nextOK := i+4 == n || !isCSSIdentByte(sel[i+4])
			if prevOK && nextOK {
				matched = 4
			}
		}
		if matched > 0 {
			b.WriteString(rootSelectorWhere)
			i += matched
			continue
		}
		b.WriteByte(sel[i])
		i++
	}
	return collapseRootSelectorChain(b.String())
}

func inspectRootSelectorTail(rest string) (isIdentContinuation, isSibling, targetsRoot bool) {
	if len(rest) > 0 && isCSSIdentByte(rest[0]) {
		return true, false, false
	}
	parenDepth := 0
	bracketDepth := 0
	for i := 0; i < len(rest); i++ {
		ch := rest[i]
		if parenDepth > 0 || bracketDepth > 0 {
			switch ch {
			case '(':
				parenDepth++
			case ')':
				parenDepth--
			case '[':
				bracketDepth++
			case ']':
				bracketDepth--
			}
			continue
		}
		switch ch {
		case '(':
			parenDepth++
		case '[':
			bracketDepth++
		case '+', '~':
			return false, true, false
		case '>':
			return false, false, false
		case ' ', '\t', '\n', '\r':
			trimmed := strings.TrimSpace(rest[i:])
			if trimmed == "" {
				return false, false, true
			}
			if trimmed[0] == '+' || trimmed[0] == '~' {
				return false, true, false
			}
			return false, false, false
		}
	}
	return false, false, true
}

func sanitizeCSSSelector(raw string) (string, bool) {
	parts, ok := splitUnquotedCSS(raw, ',')
	if !ok {
		return "", false
	}
	var kept []string
	targetsRoot := false
	for _, part := range parts {
		sel := strings.TrimSpace(part)
		lower := strings.ToLower(sel)
		if sel == "" ||
			strings.ContainsAny(sel, "@{};\\\"'") ||
			strings.Contains(lower, "url(") ||
			strings.Contains(lower, ":host") {
			continue
		}
		sel = rewriteStandaloneRootTags(sel)
		matchedPrefix := ""
		switch {
		case strings.HasPrefix(sel, rootSelectorWhere):
			matchedPrefix = rootSelectorWhere
		case strings.HasPrefix(sel, rootSelectorClass):
			matchedPrefix = rootSelectorClass
		}
		if matchedPrefix != "" {
			isIdentCont, isSibling, partTargetsRoot := inspectRootSelectorTail(sel[len(matchedPrefix):])
			if isSibling {
				continue
			}
			if isIdentCont {
				sel = rootSelectorWhere + " " + sel
			} else if partTargetsRoot {
				targetsRoot = true
			}
		} else {
			sel = rootSelectorWhere + " " + sel
		}
		kept = append(kept, sel)
	}
	return strings.Join(kept, ", "), targetsRoot
}

func sanitizeInlineStyle(raw, basePath string, opts SanitizeOptions) string {
	return sanitizeCSSDeclarations(stripCSSComments(raw), basePath, opts, false)
}

func sanitizeCSSDeclarations(raw, basePath string, opts SanitizeOptions, isRoot bool) string {
	var out strings.Builder
	inQuote := byte(0)
	start := 0
	emitDecl := func(decl string) {
		decl = trimASCII(decl)
		if decl == "" || strings.IndexByte(decl, '\\') >= 0 {
			return
		}
		colon := strings.IndexByte(decl, ':')
		if colon <= 0 {
			return
		}
		prop := trimLowerASCII(decl[:colon])
		val := trimASCII(decl[colon+1:])
		if !allowedCSSProperties[prop] || val == "" ||
			(strings.ContainsAny(val, "(:@-") && cssUnsafeValueRe.MatchString(val)) {
			return
		}

		// Drop !important so reader theme preferences always win cleanly.
		if strings.IndexByte(val, '!') >= 0 {
			val = trimASCII(cssImportantSuffixRe.ReplaceAllString(val, ""))
			if val == "" {
				return
			}
		}

		// Rewrite url(...) inside safe properties or reject any unresolved/malformed URL token.
		if containsASCIIFold(val, "url(") {
			expectedCount := countASCIIFold(val, "url(")
			idxs := cssURLRe.FindAllStringSubmatchIndex(val, -1)
			if len(idxs) != expectedCount {
				return
			}
			var rebuilt strings.Builder
			rebuilt.Grow(len(val))
			cursor := 0
			valid := true
			for _, m := range idxs {
				rebuilt.WriteString(val[cursor:m[0]])
				cursor = m[1]
				rawRef := ""
				for g := 2; g+1 < len(m); g += 2 {
					if m[g] >= 0 {
						rawRef = val[m[g]:m[g+1]]
						break
					}
				}
				resolved := resolveSafeResource(rawRef, basePath, opts)
				if !hasSafeCSSURL(resolved) {
					valid = false
					break
				}
				rebuilt.WriteString(`url("`)
				rebuilt.WriteString(resolved)
				rebuilt.WriteString(`")`)
			}
			if !valid {
				return
			}
			rebuilt.WriteString(val[cursor:])
			val = rebuilt.String()
		}

		// Replace hardcoded border colors with currentColor so dark/sepia themes stay readable.
		if strings.HasPrefix(prop, "border") && mayContainCSSColorToken(val) {
			val = cssColorTokenRe.ReplaceAllString(val, "currentColor")
		}

		// Prevent display:none from accidentally hiding structural roots, keep safe display values.
		if prop == "display" {
			lv := trimLowerASCII(val)
			switch lv {
			case "block", "inline", "inline-block", "flex", "inline-flex", "grid",
				"table", "table-row", "table-cell", "table-caption", "list-item":
			case "none":
				if isRoot {
					return
				}
			default:
				return
			}
		}

		if out.Len() > 0 {
			out.WriteString("; ")
		}
		out.WriteString(prop)
		out.WriteString(": ")
		out.WriteString(val)
	}

	for i := 0; i < len(raw); i++ {
		ch := raw[i]
		if inQuote != 0 {
			if ch == '\\' && i+1 < len(raw) {
				i++
				continue
			}
			if ch == inQuote {
				inQuote = 0
			}
			continue
		}
		if ch == '"' || ch == '\'' {
			inQuote = ch
			continue
		}
		if ch == ';' {
			emitDecl(raw[start:i])
			start = i + 1
		}
	}
	if inQuote != 0 {
		return ""
	}
	if start < len(raw) {
		emitDecl(raw[start:])
	}
	return out.String()
}

func normalizePreStructure(parent *html.Node) {
	for c := parent.FirstChild; c != nil; {
		next := c.NextSibling
		if c.Type == html.ElementNode {
			switch c.Data {
			case "br":
				parent.InsertBefore(&html.Node{Type: html.TextNode, Data: "\n"}, c)
				parent.RemoveChild(c)
				c = next
				continue
			case "p":
				normalizePreStructure(c)
				for inner := c.FirstChild; inner != nil; {
					innerNext := inner.NextSibling
					c.RemoveChild(inner)
					parent.InsertBefore(inner, c)
					inner = innerNext
				}
				if next != nil {
					parent.InsertBefore(&html.Node{Type: html.TextNode, Data: "\n"}, c)
				}
				parent.RemoveChild(c)
				c = next
				continue
			}
			normalizePreStructure(c)
		}
		c = next
	}
}

func collectPreTextNodes(node *html.Node, out *[]*html.Node) {
	if node == nil {
		return
	}
	if node.Type == html.TextNode {
		*out = append(*out, node)
		return
	}
	for c := node.FirstChild; c != nil; c = c.NextSibling {
		collectPreTextNodes(c, out)
	}
}

func normalizeSinglePre(pre *html.Node) {
	normalizePreStructure(pre)

	var textNodes []*html.Node
	collectPreTextNodes(pre, &textNodes)
	if len(textNodes) == 0 {
		return
	}

	var fullBuilder strings.Builder
	for _, tn := range textNodes {
		s := strings.ReplaceAll(tn.Data, "\r\n", "\n")
		s = strings.ReplaceAll(s, "\r", "\n")
		s = strings.ReplaceAll(s, "\t", "    ")
		tn.Data = s
		fullBuilder.WriteString(s)
	}

	full := fullBuilder.String()
	if strings.TrimSpace(full) == "" {
		return
	}

	n := len(full)
	keep := make([]bool, n)
	for i := range keep {
		keep[i] = true
	}

	// Trim leading blank lines (spaces followed by '\n') while preserving indentation of the first content line.
	start := 0
	for start < n {
		lineEnd := strings.IndexByte(full[start:], '\n')
		if lineEnd < 0 {
			break
		}
		line := full[start : start+lineEnd]
		if strings.Trim(line, " \u00a0") == "" {
			for i := start; i <= start+lineEnd; i++ {
				keep[i] = false
			}
			start += lineEnd + 1
			continue
		}
		break
	}

	// Trim trailing spaces and blank lines at the end of the <pre> block.
	end := n
	for end > start {
		b := full[end-1]
		if b == ' ' || b == '\n' {
			keep[end-1] = false
			end--
			continue
		}
		break
	}

	// Compute common leading ASCII space indentation across all non-empty lines in [start, end).
	minIndent := -1
	pos := start
	for pos < end {
		relNL := strings.IndexByte(full[pos:end], '\n')
		lineEnd := end
		if relNL >= 0 {
			lineEnd = pos + relNL
		}
		line := full[pos:lineEnd]
		if strings.TrimSpace(line) != "" {
			indent := 0
			for indent < len(line) && line[indent] == ' ' {
				indent++
			}
			if minIndent < 0 || indent < minIndent {
				minIndent = indent
			}
		}
		if relNL < 0 {
			break
		}
		pos = lineEnd + 1
	}

	if minIndent > 0 {
		pos = start
		for pos < end {
			relNL := strings.IndexByte(full[pos:end], '\n')
			lineEnd := end
			if relNL >= 0 {
				lineEnd = pos + relNL
			}
			strip := 0
			for strip < minIndent && pos+strip < lineEnd && full[pos+strip] == ' ' {
				keep[pos+strip] = false
				strip++
			}
			if relNL < 0 {
				break
			}
			pos = lineEnd + 1
		}
	}

	// Apply byte keep mask back onto original TextNodes without disturbing inline tags or IDs.
	cursor := 0
	for _, tn := range textNodes {
		orig := tn.Data
		var rebuilt strings.Builder
		rebuilt.Grow(len(orig))
		for i := 0; i < len(orig); i++ {
			if keep[cursor+i] {
				rebuilt.WriteByte(orig[i])
			}
		}
		cursor += len(orig)
		tn.Data = rebuilt.String()
	}
}

func hasDirectContent(node *html.Node) bool {
	for c := node.FirstChild; c != nil; c = c.NextSibling {
		if c.Type == html.TextNode && strings.TrimSpace(c.Data) != "" {
			return true
		}
		if c.Type == html.ElementNode && !isBlockTagName(c.Data) {
			return true
		}
	}
	return false
}

func isBlockTagName(tag string) bool {
	return leafBlockTags[tag] || containerBlockTags[tag] ||
		tag == "ul" || tag == "ol" || tag == "dl" || tag == "table"
}

func computeDescendantBlocks(node *html.Node, memo map[*html.Node]bool, preNodes *[]*html.Node, inPre bool) bool {
	has := false
	for c := node.FirstChild; c != nil; c = c.NextSibling {
		if c.Type != html.ElementNode {
			continue
		}
		childInPre := inPre
		if !inPre && c.Data == "pre" {
			*preNodes = append(*preNodes, c)
			childInPre = true
		}
		childHas := computeDescendantBlocks(c, memo, preNodes, childInPre)
		if isBlockTagName(c.Data) || childHas {
			has = true
		}
	}
	if has {
		memo[node] = true
	}
	return has
}

func hasDescendantBlock(node *html.Node) bool {
	for c := node.FirstChild; c != nil; c = c.NextSibling {
		if c.Type != html.ElementNode {
			continue
		}
		if isBlockTagName(c.Data) || hasDescendantBlock(c) {
			return true
		}
	}
	return false
}

func wrapMixedInlineRuns(node *html.Node, isRoot bool) {
	wrapMixedInlineRunsMemo(node, isRoot, nil)
}

func wrapMixedInlineRunsMemo(node *html.Node, isRoot bool, memo map[*html.Node]bool) {
	if node == nil || (node.Type == html.ElementNode && (node.Data == "pre" || node.Data == "svg" || node.Data == "figure")) {
		return
	}

	hasDesc := false
	if !isRoot && node.Type == html.ElementNode &&
		(containerBlockTags[node.Data] || node.Data == "li" || node.Data == "blockquote" || node.Data == "dd") {
		if memo != nil {
			hasDesc = memo[node]
		} else {
			hasDesc = hasDescendantBlock(node)
		}
	}
	shouldWrapHere := isRoot || hasDesc

	if shouldWrapHere {
		var run []*html.Node
		flushRun := func(before *html.Node) {
			if len(run) == 0 {
				return
			}
			hasMeaningful := false
			for _, n := range run {
				if n.Type == html.ElementNode || strings.TrimSpace(n.Data) != "" {
					hasMeaningful = true
					break
				}
			}
			if hasMeaningful {
				p := &html.Node{Type: html.ElementNode, DataAtom: atom.P, Data: "p"}
				node.InsertBefore(p, before)
				for _, n := range run {
					node.RemoveChild(n)
					p.AppendChild(n)
				}
			}
			run = nil
		}

		for c := node.FirstChild; c != nil; {
			next := c.NextSibling
			isBlock := c.Type == html.ElementNode && (isBlockTagName(c.Data) || c.Data == "svg")
			if isBlock {
				flushRun(c)
			} else {
				run = append(run, c)
			}
			c = next
		}
		flushRun(nil)
	}

	for c := node.FirstChild; c != nil; c = c.NextSibling {
		if c.Type == html.ElementNode {
			wrapMixedInlineRunsMemo(c, false, memo)
		}
	}
}

func stampBlocksAndCollect(
	node *html.Node,
	anchors map[string]int,
	blocks *[]PlainBlock,
) {
	stampBlocksAndCollectMemo(node, anchors, blocks, nil)
}

func stampBlocksAndCollectMemo(
	node *html.Node,
	anchors map[string]int,
	blocks *[]PlainBlock,
	memo map[*html.Node]bool,
) {
	if node == nil {
		return
	}

	if node.Type == html.ElementNode {
		tag := node.Data
		isLeaf := leafBlockTags[tag]
		isCont := containerBlockTags[tag] || tag == "svg"
		if isLeaf || isCont {
			hasDesc := false
			if memo != nil {
				hasDesc = memo[node]
			} else {
				hasDesc = hasDescendantBlock(node)
			}
			isLeafCandidate := isLeaf && !hasDesc
			isContainerLeaf := isCont && !hasDesc && (hasDirectContent(node) || tag == "svg")
			if isLeafCandidate || isContainerLeaf {
				blockIdx := len(*blocks)
				if anchors != nil {
					node.Attr = append(node.Attr, html.Attribute{
						Key: "data-zr-block",
						Val: strconv.Itoa(blockIdx),
					})
					collectIDs(node, blockIdx, anchors)
				}
				*blocks = append(*blocks, PlainBlock{
					Index: blockIdx,
					Text:  extractNodeText(node),
				})
				return
			}
		}

		// Record anchor on wrapper container pointing to the upcoming block index.
		if id := getAttr(node, "id"); anchors != nil && id != "" {
			if _, exists := anchors[id]; !exists {
				anchors[id] = len(*blocks)
			}
		}
	}

	for c := node.FirstChild; c != nil; c = c.NextSibling {
		stampBlocksAndCollectMemo(c, anchors, blocks, memo)
	}
}

func collectIDs(node *html.Node, blockIdx int, anchors map[string]int) {
	if node == nil {
		return
	}
	if node.Type == html.ElementNode {
		if id := getAttr(node, "id"); id != "" {
			if _, exists := anchors[id]; !exists {
				anchors[id] = blockIdx
			}
		}
	}
	for c := node.FirstChild; c != nil; c = c.NextSibling {
		collectIDs(c, blockIdx, anchors)
	}
}

func writeNodeText(b *strings.Builder, n *html.Node) {
	if n == nil {
		return
	}
	if n.Type == html.TextNode {
		b.WriteString(n.Data)
		return
	}
	if n.Type == html.ElementNode && n.Data == "br" {
		b.WriteByte('\n')
		return
	}
	for c := n.FirstChild; c != nil; c = c.NextSibling {
		writeNodeText(b, c)
	}
}

func extractNodeText(node *html.Node) string {
	if node == nil {
		return ""
	}
	if child := node.FirstChild; child != nil && child == node.LastChild && child.Type == html.TextNode {
		return child.Data
	}
	var b strings.Builder
	writeNodeText(&b, node)
	return b.String()
}

// UTF16Len returns the length of s in UTF-16 code units, matching JavaScript String.length.
func UTF16Len(s string) int {
	total := 0
	for i := 0; i < len(s); {
		if s[i] < utf8.RuneSelf {
			total++
			i++
			continue
		}
		r, size := utf8.DecodeRuneInString(s[i:])
		if r >= 0x10000 {
			total += 2
		} else {
			total++
		}
		i += size
	}
	return total
}

type textMatch struct {
	StartByte  int
	EndByte    int
	StartUTF16 int
	EndUTF16   int
}

type textSearchMatcher struct {
	query        []rune
	prefixLength []int
	exact        string
	asciiNoK     bool
}

func isCaselessRuneForSearch(r rune) bool {
	if r < utf8.RuneSelf {
		return (r < 'a' || r > 'z') && (r < 'A' || r > 'Z')
	}
	return (r >= 0x3000 && r <= 0x9FFF) || (r >= 0xAC00 && r <= 0xD7AF) || r >= 0x20000
}

func newTextSearchMatcher(trimmedQuery string) textSearchMatcher {
	query := []rune(strings.ToLower(trimmedQuery))
	prefixLength := make([]int, len(query))
	allCaseless := len(query) > 0
	allASCIINoK := len(query) > 0
	for index, r := range query {
		if allCaseless && !isCaselessRuneForSearch(r) {
			allCaseless = false
		}
		if allASCIINoK && (r >= utf8.RuneSelf || r == 'k') {
			allASCIINoK = false
		}
		if index == 0 {
			continue
		}
		matched := prefixLength[index-1]
		for matched > 0 && r != query[matched] {
			matched = prefixLength[matched-1]
		}
		if r == query[matched] {
			matched++
		}
		prefixLength[index] = matched
	}
	exact := ""
	if allCaseless {
		exact = trimmedQuery
	}
	return textSearchMatcher{
		query:        query,
		prefixLength: prefixLength,
		exact:        exact,
		asciiNoK:     allASCIINoK,
	}
}

func (matcher textSearchMatcher) matches(text string) iter.Seq[textMatch] {
	return func(yield func(textMatch) bool) {
		if matcher.exact != "" {
			exact := matcher.exact
			if len(exact) > len(text) {
				return
			}
			exactUTF16 := UTF16Len(exact)
			lastByte := 0
			lastUTF16 := 0
			for lastByte <= len(text)-len(exact) {
				rel := strings.Index(text[lastByte:], exact)
				if rel < 0 {
					return
				}
				startByte := lastByte + rel
				endByte := startByte + len(exact)
				startUTF16 := lastUTF16 + UTF16Len(text[lastByte:startByte])
				endUTF16 := startUTF16 + exactUTF16
				lastByte = endByte
				lastUTF16 = endUTF16
				if !yield(textMatch{
					StartByte:  startByte,
					EndByte:    endByte,
					StartUTF16: startUTF16,
					EndUTF16:   endUTF16,
				}) {
					return
				}
			}
			return
		}

		query := matcher.query
		if len(query) == 0 || len(query) > len(text) {
			return
		}
		first := query[0]
		lastUTF16Byte := 0
		lastUTF16Pos := 0
		for endByte, matched := 0, 0; endByte < len(text); {
			var lower rune
			b := text[endByte]
			if b < utf8.RuneSelf {
				if 'A' <= b && b <= 'Z' {
					b += 'a' - 'A'
				}
				lower = rune(b)
				if matched == 0 && lower != first {
					endByte++
					continue
				}
				endByte++
			} else if matcher.asciiNoK {
				// No non-ASCII rune lowercases to ASCII except U+212A ('k').
				matched = 0
				endByte++
				continue
			} else {
				char, size := utf8.DecodeRuneInString(text[endByte:])
				endByte += size
				if (char >= 0x3000 && char <= 0x9FFF) || (char >= 0xAC00 && char <= 0xD7AF) || char >= 0x20000 {
					lower = char
				} else {
					lower = unicode.ToLower(char)
				}
				if matched == 0 && lower != first {
					continue
				}
			}
			for matched > 0 && lower != query[matched] {
				matched = matcher.prefixLength[matched-1]
			}
			if lower == query[matched] {
				matched++
			}
			if matched != len(query) {
				continue
			}

			startByte := endByte
			matchUTF16Len := 0
			for range matched {
				char, size := utf8.DecodeLastRuneInString(text[:startByte])
				startByte -= size
				matchUTF16Len += utf16.RuneLen(char)
			}
			startUTF16 := lastUTF16Pos + UTF16Len(text[lastUTF16Byte:startByte])
			endUTF16 := startUTF16 + matchUTF16Len
			lastUTF16Byte = endByte
			lastUTF16Pos = endUTF16
			if !yield(textMatch{
				StartByte:  startByte,
				EndByte:    endByte,
				StartUTF16: startUTF16,
				EndUTF16:   endUTF16,
			}) {
				return
			}
			matched = 0
		}
	}
}

func buildSearchExcerpt(text string, startByte, endByte int) SearchExcerpt {
	const preRunesMax = 28
	const postRunesMax = 36

	preStart := startByte
	for range preRunesMax {
		if preStart == 0 {
			break
		}
		_, size := utf8.DecodeLastRuneInString(text[:preStart])
		preStart -= size
	}
	postEnd := endByte
	for range postRunesMax {
		if postEnd == len(text) {
			break
		}
		_, size := utf8.DecodeRuneInString(text[postEnd:])
		postEnd += size
	}

	excerpt := SearchExcerpt{
		Pre:   collapseInlineWhitespace(text[preStart:startByte]),
		Match: collapseInlineWhitespace(text[startByte:endByte]),
		Post:  collapseInlineWhitespace(text[endByte:postEnd]),
	}
	if preStart > 0 {
		excerpt.Pre = "…" + excerpt.Pre
	}
	if postEnd < len(text) {
		excerpt.Post += "…"
	}
	return excerpt
}

func collapseInlineWhitespace(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	inSpace := false
	for _, r := range s {
		if unicode.IsSpace(r) {
			if !inSpace {
				b.WriteByte(' ')
				inSpace = true
			}
			continue
		}
		inSpace = false
		b.WriteRune(r)
	}
	return b.String()
}
