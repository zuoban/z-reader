package bookrender

import (
	"archive/zip"
	"bytes"
	"encoding/xml"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path"
	"slices"
	"strings"

	"golang.org/x/net/html"

	"z-reader/backend/internal/epubzip"
)

const (
	maxEPUBArchiveEntries       = 10000
	maxEPUBExpandedBytes  int64 = 512 * 1024 * 1024
	maxEPUBTextEntryBytes int64 = 16 * 1024 * 1024
	maxResourceBytes      int64 = 32 * 1024 * 1024
)

type epubOPF struct {
	Metadata struct {
		Titles    []string `xml:"title"`
		Creators  []string `xml:"creator"`
		Languages []string `xml:"language"`
	} `xml:"metadata"`
	Manifest struct {
		Items []epubManifestItem `xml:"item"`
	} `xml:"manifest"`
	Spine struct {
		TOC       string          `xml:"toc,attr"`
		Direction string          `xml:"page-progression-direction,attr"`
		Itemrefs  []epubSpineItem `xml:"itemref"`
	} `xml:"spine"`
}

type epubManifestItem struct {
	ID         string `xml:"id,attr"`
	Href       string `xml:"href,attr"`
	MediaType  string `xml:"media-type,attr"`
	Properties string `xml:"properties,attr"`
}

type epubSpineItem struct {
	IDRef  string `xml:"idref,attr"`
	Linear string `xml:"linear,attr"`
}

type epubNCX struct {
	NavMap struct {
		NavPoints []epubNavPoint `xml:"navPoint"`
	} `xml:"navMap"`
}

type epubNavPoint struct {
	Label struct {
		Text string `xml:"text"`
	} `xml:"navLabel"`
	Content struct {
		Src string `xml:"src,attr"`
	} `xml:"content"`
	Children []epubNavPoint `xml:"navPoint"`
}

type epubArchive struct {
	lookup  func(string) *zip.File
	opfPath string
	opf     []byte
}

type epubBook struct {
	lookup         func(string) *zip.File
	file           *os.File
	fileSize       int64
	resIndex       *epubResourceIndex
	pkgCache       *epubPackageCache
	opfDir         string
	pkg            *epubOPF
	itemsByID      map[string]epubManifestItem
	spinePaths     []string
	spineLinear    []bool
	spineByPath    map[string]int
	spineByPathLow map[string]int
}

func openEPUBBook(r io.ReaderAt, size int64) (*epubBook, error) {
	archive, err := openEPUBArchive(r, size)
	if err != nil {
		return nil, err
	}
	return archive.parsePackage()
}

func openEPUBBookWithCache(file *os.File, size int64, cacheKey, bookID string, info os.FileInfo) (*epubBook, *epubPackageCache, error) {
	bound := &epubBoundReaderAt{r: file}
	defer func() { bound.r = nil }()
	archive, zr, err := openEPUBArchiveWithZip(bound, size)
	if err != nil {
		return nil, nil, err
	}
	book, err := archive.parsePackage()
	if err != nil {
		return nil, nil, err
	}
	resIndex := buildEPUBResourceIndexWithBound(cacheKey, bookID, info, zr, bound, epubEagerDataOffsetLimit)
	pkgCache := &epubPackageCache{
		key:         cacheKey,
		bookID:      bookID,
		info:        info,
		opfDir:      book.opfDir,
		pkg:         book.pkg,
		itemsByID:   book.itemsByID,
		spinePaths:  book.spinePaths,
		spineLinear: book.spineLinear,
		spineByPath: book.spineByPath,
		index:       resIndex,
	}
	book.lookup = nil
	book.file = file
	book.fileSize = size
	book.resIndex = resIndex
	book.pkgCache = pkgCache
	return book, pkgCache, nil
}

func openEPUBArchive(r io.ReaderAt, size int64) (epubArchive, error) {
	archive, _, err := openEPUBArchiveWithZip(r, size)
	return archive, err
}

func openEPUBArchiveWithZip(r io.ReaderAt, size int64) (epubArchive, *zip.Reader, error) {
	zr, err := zip.NewReader(r, size)
	if err != nil {
		return epubArchive{}, nil, fmt.Errorf("invalid epub zip: %w", err)
	}
	if err := validateEPUBZip(zr); err != nil {
		return epubArchive{}, nil, err
	}

	archive := epubzip.New(zr)
	opfFile := archive.FindPackage(maxEPUBTextEntryBytes, readZipLimited)
	if opfFile == nil {
		return epubArchive{}, nil, fmt.Errorf("epub missing package opf document")
	}

	opfBytes, err := readZipLimited(opfFile, maxEPUBTextEntryBytes)
	if err != nil {
		return epubArchive{}, nil, fmt.Errorf("read epub opf: %w", err)
	}
	return epubArchive{lookup: archive.Lookup, opfPath: epubzip.CleanPath(opfFile.Name), opf: opfBytes}, zr, nil
}

func (a epubArchive) parsePackage() (*epubBook, error) {
	var pkg epubOPF
	if err := xml.Unmarshal(a.opf, &pkg); err != nil {
		return nil, fmt.Errorf("parse epub opf: %w", err)
	}

	opfDir := epubzip.Dir(a.opfPath)

	itemsByID := make(map[string]epubManifestItem, len(pkg.Manifest.Items))
	for _, item := range pkg.Manifest.Items {
		itemsByID[item.ID] = item
	}

	spineCap := min(len(pkg.Spine.Itemrefs), maxEPUBArchiveEntries)
	book := &epubBook{
		lookup:      a.lookup,
		opfDir:      opfDir,
		pkg:         &pkg,
		itemsByID:   itemsByID,
		spinePaths:  make([]string, 0, spineCap),
		spineLinear: make([]bool, 0, spineCap),
		spineByPath: make(map[string]int, spineCap),
	}

	for _, ref := range pkg.Spine.Itemrefs {
		item, ok := itemsByID[ref.IDRef]
		if !ok {
			continue
		}
		resolved, ok := epubzip.ResolvePath(opfDir, item.Href)
		if !ok {
			continue
		}
		idx := len(book.spinePaths)
		book.spinePaths = append(book.spinePaths, resolved)
		book.spineLinear = append(book.spineLinear, !strings.EqualFold(strings.TrimSpace(ref.Linear), "no"))
		book.spineByPath[resolved] = idx
	}

	if len(book.spinePaths) == 0 {
		// Fallback: include HTML/XHTML manifest items in order if spine was empty.
		for _, item := range pkg.Manifest.Items {
			mt := strings.ToLower(strings.TrimSpace(item.MediaType))
			if mt != "application/xhtml+xml" && mt != "text/html" {
				continue
			}
			resolved, ok := epubzip.ResolvePath(opfDir, item.Href)
			if !ok {
				continue
			}
			idx := len(book.spinePaths)
			book.spinePaths = append(book.spinePaths, resolved)
			book.spineLinear = append(book.spineLinear, true)
			book.spineByPath[resolved] = idx
		}
	}

	if len(book.spinePaths) == 0 {
		return nil, fmt.Errorf("epub has no readable sections")
	}

	return book, nil
}

func validateEPUBZip(reader *zip.Reader) error {
	if len(reader.File) > maxEPUBArchiveEntries {
		return fmt.Errorf("epub contains too many files")
	}
	var total uint64
	limit := uint64(maxEPUBExpandedBytes)
	for _, entry := range reader.File {
		if strings.HasSuffix(entry.Name, "/") {
			continue
		}
		if entry.UncompressedSize64 > limit || total > limit-entry.UncompressedSize64 {
			return fmt.Errorf("epub expanded size exceeds limit")
		}
		total += entry.UncompressedSize64
	}
	return nil
}

func (b *epubBook) buildManifest(bookID, contentHash, fallbackTitle, fallbackAuthor string) *BookManifest {
	title := firstNonEmpty(b.pkg.Metadata.Titles)
	if title == "" {
		title = fallbackTitle
	}
	var authors []string
	for _, a := range b.pkg.Metadata.Creators {
		if trimmed := strings.TrimSpace(a); trimmed != "" {
			authors = append(authors, trimmed)
		}
	}
	author := strings.Join(authors, ", ")
	if author == "" {
		author = fallbackAuthor
	}
	language := firstNonEmpty(b.pkg.Metadata.Languages)
	dir := strings.ToLower(strings.TrimSpace(b.pkg.Spine.Direction))
	if dir != "rtl" {
		dir = "ltr"
	}

	sections := make([]ManifestSection, len(b.spinePaths))
	var totalWeight int64
	for i, sp := range b.spinePaths {
		var w int64 = 1024
		if b.resIndex != nil {
			if entry, ok := b.resIndex.lookup(sp); ok && entry.uncompressedSize > 0 {
				w = int64(entry.uncompressedSize)
			}
		} else if b.lookup != nil {
			if f := b.lookup(sp); f != nil && f.UncompressedSize64 > 0 {
				w = int64(f.UncompressedSize64)
			}
		}
		if w < 1 {
			w = 1
		}
		sections[i] = ManifestSection{
			Index:  i,
			ID:     sp,
			Weight: w,
			Linear: b.spineLinear[i],
		}
		totalWeight += w
	}
	assignSectionFractions(sections, totalWeight)

	toc := b.extractTOC()
	applyTOCLabelsToSections(sections, toc)

	return &BookManifest{
		BookID:      bookID,
		ContentHash: contentHash,
		Format:      "epub",
		Mode:        ModeReflow,
		Title:       title,
		Author:      author,
		Dir:         dir,
		Language:    language,
		TotalWeight: totalWeight,
		TOC:         toc,
		Sections:    sections,
	}
}

func (b *epubBook) readTextEntry(relPath string) ([]byte, bool) {
	if b.resIndex != nil && b.file != nil {
		if raw, found, ok := b.resIndex.readRawByPath(b.file, relPath, maxEPUBTextEntryBytes); ok {
			return raw, true
		} else if !found {
			return nil, false
		}
		if fb, err := openEPUBArchive(b.file, b.fileSize); err == nil {
			if f := fb.lookup(relPath); f != nil {
				if data, readErr := readZipLimited(f, maxEPUBTextEntryBytes); readErr == nil {
					return data, true
				}
			}
		}
		return nil, false
	}
	if b.lookup == nil {
		return nil, false
	}
	f := b.lookup(relPath)
	if f == nil {
		return nil, false
	}
	data, err := readZipLimited(f, maxEPUBTextEntryBytes)
	if err != nil {
		return nil, false
	}
	return data, true
}

func (b *epubBook) extractTOC() []ManifestTOCItem {
	// 1. EPUB 3 Nav document.
	for _, item := range b.pkg.Manifest.Items {
		if !slices.Contains(strings.Fields(item.Properties), "nav") {
			continue
		}
		navPath, ok := epubzip.ResolvePath(b.opfDir, item.Href)
		if !ok {
			continue
		}
		data, ok := b.readTextEntry(navPath)
		if !ok {
			continue
		}
		if items := b.parseEPUB3Nav(navPath, data); len(items) > 0 {
			return items
		}
	}

	// 2. EPUB 2 NCX document.
	var ncxPath string
	if b.pkg.Spine.TOC != "" {
		if item, ok := b.itemsByID[b.pkg.Spine.TOC]; ok {
			ncxPath, _ = epubzip.ResolvePath(b.opfDir, item.Href)
		}
	}
	if ncxPath == "" {
		for _, item := range b.pkg.Manifest.Items {
			if strings.EqualFold(strings.TrimSpace(item.MediaType), "application/x-dtbncx+xml") ||
				strings.HasSuffix(strings.ToLower(item.Href), ".ncx") {
				if p, ok := epubzip.ResolvePath(b.opfDir, item.Href); ok {
					ncxPath = p
					break
				}
			}
		}
	}
	if ncxPath != "" {
		if data, ok := b.readTextEntry(ncxPath); ok {
			if items := b.parseEPUB2NCX(ncxPath, data); len(items) > 0 {
				return items
			}
		}
	}

	return []ManifestTOCItem{}
}

func (b *epubBook) parseEPUB3Nav(navPath string, data []byte) []ManifestTOCItem {
	doc, err := html.Parse(bytes.NewReader(data))
	if err != nil {
		return nil
	}
	navDir := epubzip.Dir(navPath)

	var tocNav *html.Node
	var firstNav *html.Node
	var findNav func(*html.Node)
	findNav = func(n *html.Node) {
		if n == nil || tocNav != nil {
			return
		}
		if n.Type == html.ElementNode && strings.EqualFold(n.Data, "nav") {
			if firstNav == nil {
				firstNav = n
			}
			epubType := strings.ToLower(getAttr(n, "epub:type") + " " + getAttr(n, "role"))
			if strings.Contains(epubType, "toc") {
				tocNav = n
				return
			}
		}
		for c := n.FirstChild; c != nil; c = c.NextSibling {
			findNav(c)
		}
	}
	findNav(doc)
	if tocNav == nil {
		tocNav = firstNav
	}
	if tocNav == nil {
		return nil
	}
	ol := findDirectOrNestedList(tocNav)
	if ol == nil {
		return nil
	}
	return b.parseNavList(ol, navDir)
}

func findDirectOrNestedList(n *html.Node) *html.Node {
	for c := n.FirstChild; c != nil; c = c.NextSibling {
		if c.Type == html.ElementNode && (c.Data == "ol" || c.Data == "ul") {
			return c
		}
		if found := findDirectOrNestedList(c); found != nil {
			return found
		}
	}
	return nil
}

func (b *epubBook) parseNavList(list *html.Node, baseDir string) []ManifestTOCItem {
	var items []ManifestTOCItem
	for li := list.FirstChild; li != nil; li = li.NextSibling {
		if li.Type != html.ElementNode || li.Data != "li" {
			continue
		}
		var label string
		var rawHref string
		var nestedList *html.Node
		for c := li.FirstChild; c != nil; c = c.NextSibling {
			if c.Type != html.ElementNode {
				continue
			}
			switch c.Data {
			case "a":
				if label == "" {
					label = strings.TrimSpace(collapseInlineWhitespace(extractNodeText(c)))
					rawHref = strings.TrimSpace(getAttr(c, "href"))
				}
			case "span":
				if label == "" {
					label = strings.TrimSpace(collapseInlineWhitespace(extractNodeText(c)))
				}
			case "ol", "ul":
				nestedList = c
			}
		}
		var subitems []ManifestTOCItem
		if nestedList != nil {
			subitems = b.parseNavList(nestedList, baseDir)
		}
		secIdx, anchor, ok := b.resolveInternalTarget(baseDir, rawHref)
		if !ok && len(subitems) > 0 {
			secIdx = subitems[0].Section
			anchor = subitems[0].Anchor
			ok = true
		}
		if label == "" || !ok {
			if len(subitems) > 0 {
				items = append(items, subitems...)
			}
			continue
		}
		items = append(items, ManifestTOCItem{
			Label:    label,
			Href:     formatSectionTarget(secIdx, anchor),
			Section:  secIdx,
			Anchor:   anchor,
			Subitems: subitems,
		})
	}
	return items
}

func (b *epubBook) parseEPUB2NCX(ncxPath string, data []byte) []ManifestTOCItem {
	var ncx epubNCX
	if err := xml.Unmarshal(data, &ncx); err != nil {
		return nil
	}
	ncxDir := epubzip.Dir(ncxPath)
	var convert func([]epubNavPoint) []ManifestTOCItem
	convert = func(points []epubNavPoint) []ManifestTOCItem {
		var out []ManifestTOCItem
		for _, pt := range points {
			sub := convert(pt.Children)
			label := strings.TrimSpace(collapseInlineWhitespace(pt.Label.Text))
			secIdx, anchor, ok := b.resolveInternalTarget(ncxDir, pt.Content.Src)
			if !ok && len(sub) > 0 {
				secIdx = sub[0].Section
				anchor = sub[0].Anchor
				ok = true
			}
			if label == "" || !ok {
				if len(sub) > 0 {
					out = append(out, sub...)
				}
				continue
			}
			out = append(out, ManifestTOCItem{
				Label:    label,
				Href:     formatSectionTarget(secIdx, anchor),
				Section:  secIdx,
				Anchor:   anchor,
				Subitems: sub,
			})
		}
		return out
	}
	return convert(ncx.NavMap.NavPoints)
}

func (b *epubBook) resolveInternalTarget(baseDir, rawHref string) (int, string, bool) {
	trimmed := strings.TrimSpace(rawHref)
	if trimmed == "" {
		return 0, "", false
	}
	pathPart := trimmed
	anchor := ""
	if idx := strings.IndexByte(trimmed, '#'); idx >= 0 {
		pathPart = trimmed[:idx]
		anchor = strings.TrimSpace(trimmed[idx+1:])
		if unescaped, err := url.PathUnescape(anchor); err == nil {
			anchor = unescaped
		}
	}
	if qIdx := strings.IndexByte(pathPart, '?'); qIdx >= 0 {
		pathPart = pathPart[:qIdx]
	}
	if pathPart == "" {
		return 0, anchor, false
	}
	resolved, ok := epubzip.ResolvePath(baseDir, pathPart)
	if !ok {
		return 0, "", false
	}
	if idx, exists := b.spineByPath[resolved]; exists {
		return idx, anchor, true
	}
	if b.pkgCache != nil {
		if idx, exists := b.pkgCache.lookupSpineLow(resolved); exists {
			return idx, anchor, true
		}
		return 0, "", false
	}
	if b.spineByPathLow == nil {
		b.spineByPathLow = make(map[string]int, len(b.spinePaths))
		for idx, sp := range b.spinePaths {
			b.spineByPathLow[epubzip.FoldName(sp)] = idx
		}
	}
	if idx, exists := b.spineByPathLow[epubzip.FoldName(resolved)]; exists {
		return idx, anchor, true
	}
	return 0, "", false
}

func (b *epubBook) readSectionHTML(sectionIndex int) (string, error) {
	if sectionIndex < 0 || sectionIndex >= len(b.spinePaths) {
		return "", ErrSectionNotFound
	}
	sectionPath := b.spinePaths[sectionIndex]
	if b.resIndex != nil && b.file != nil {
		raw, found, ok := b.resIndex.readRawByPath(b.file, sectionPath, maxEPUBTextEntryBytes)
		if !found {
			return "", ErrSectionNotFound
		}
		if ok {
			return string(raw), nil
		}
		fallback, err := openEPUBBook(b.file, b.fileSize)
		if err != nil {
			return "", fmt.Errorf("read epub section %d: %w", sectionIndex, err)
		}
		return fallback.readSectionHTML(sectionIndex)
	}
	entry := b.lookup(sectionPath)
	if entry == nil {
		return "", ErrSectionNotFound
	}
	raw, err := readZipLimited(entry, maxEPUBTextEntryBytes)
	if err != nil {
		return "", fmt.Errorf("read epub section %d: %w", sectionIndex, err)
	}
	return string(raw), nil
}

func (b *epubBook) renderSection(bookID, versionTag string, sectionIndex int, styles *stylesheetMemo) (*SectionCachePayload, error) {
	rawHTML, err := b.readSectionHTML(sectionIndex)
	if err != nil {
		return nil, err
	}
	var fallbackLookup func(string) *zip.File
	lookupEntry := func(p string) *zip.File {
		if b.lookup != nil {
			return b.lookup(p)
		}
		if fallbackLookup == nil && b.file != nil {
			if fb, fbErr := openEPUBBook(b.file, b.fileSize); fbErr == nil {
				fallbackLookup = fb.lookup
			}
		}
		if fallbackLookup != nil {
			return fallbackLookup(p)
		}
		return nil
	}
	sectionPath := b.spinePaths[sectionIndex]
	opts := SanitizeOptions{
		DocumentPath:   sectionPath,
		stylesheetMemo: styles,
		epubCSSCache:   b.pkgCache,
		epubVersionTag: versionTag,
		ResolveResource: func(basePath, rawRef string) string {
			resolved, ok := epubzip.ResolvePath(epubzip.Dir(basePath), rawRef)
			if !ok {
				return ""
			}
			if b.resIndex != nil {
				if _, exists := b.resIndex.lookup(resolved); !exists {
					return ""
				}
			} else if lookupEntry(resolved) == nil {
				return ""
			}
			return buildResourceURL(bookID, resolved, versionTag)
		},
		ResolveHref: func(basePath, rawHref string) string {
			trimmed := strings.TrimSpace(rawHref)
			if strings.HasPrefix(trimmed, "#") {
				anchor := strings.TrimPrefix(trimmed, "#")
				if unescaped, err := url.PathUnescape(anchor); err == nil {
					anchor = unescaped
				}
				return formatSectionTarget(sectionIndex, anchor)
			}
			secIdx, anchor, ok := b.resolveInternalTarget(epubzip.Dir(basePath), trimmed)
			if !ok {
				return ""
			}
			return formatSectionTarget(secIdx, anchor)
		},
		ResolveStylesheetPath: func(basePath, rawHref string) (string, bool) {
			return epubzip.ResolvePath(epubzip.Dir(basePath), rawHref)
		},
		LoadStylesheet: func(basePath, rawHref string) (string, string, bool) {
			resolved, ok := epubzip.ResolvePath(epubzip.Dir(basePath), rawHref)
			if !ok {
				return "", "", false
			}
			if b.resIndex != nil && b.file != nil {
				data, found, readOK := b.resIndex.readRawByPath(b.file, resolved, maxEPUBTextEntryBytes)
				if !found {
					return "", "", false
				}
				if readOK {
					return string(data), resolved, true
				}
			}
			cssEntry := lookupEntry(resolved)
			if cssEntry == nil {
				return "", "", false
			}
			data, err := readZipLimited(cssEntry, maxEPUBTextEntryBytes)
			if err != nil {
				return "", "", false
			}
			return string(data), resolved, true
		},
	}

	return SanitizeAndIndexChapter(sectionIndex, rawHTML, opts)
}

func (a epubArchive) readResource(relPath string) (*ResourceData, error) {
	cleaned := cleanZipPath(relPath)
	if cleaned == "." || cleaned == ".." || strings.HasPrefix(cleaned, "../") {
		return nil, ErrResourceNotFound
	}
	entry := a.lookup(cleaned)
	if entry == nil {
		return nil, ErrResourceNotFound
	}
	data, err := readZipLimited(entry, maxResourceBytes)
	if err != nil {
		return nil, err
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

func buildResourceURL(bookID, relPath, versionTag string) string {
	segments := strings.Split(cleanZipPath(relPath), "/")
	for i, seg := range segments {
		segments[i] = url.PathEscape(seg)
	}
	base := "/api/books/" + url.PathEscape(bookID) + "/resources/" + strings.Join(segments, "/")
	if versionTag != "" {
		return base + "?v=" + url.QueryEscape(versionTag)
	}
	return base
}

func formatSectionTarget(sectionIndex int, anchor string) string {
	base := fmt.Sprintf("zr:v1:sec=%d", sectionIndex)
	if anchor != "" {
		return base + "#" + url.QueryEscape(anchor)
	}
	return base
}

func assignSectionFractions(sections []ManifestSection, totalWeight int64) {
	if len(sections) == 0 {
		return
	}
	if totalWeight <= 0 {
		step := 1.0 / float64(len(sections))
		for i := range sections {
			sections[i].StartFrac = float64(i) * step
			sections[i].EndFrac = float64(i+1) * step
		}
		sections[len(sections)-1].EndFrac = 1.0
		return
	}
	var acc int64
	for i := range sections {
		sections[i].StartFrac = float64(acc) / float64(totalWeight)
		acc += sections[i].Weight
		sections[i].EndFrac = float64(acc) / float64(totalWeight)
	}
	sections[len(sections)-1].EndFrac = 1.0
}

func applyTOCLabelsToSections(sections []ManifestSection, toc []ManifestTOCItem) {
	var walk func([]ManifestTOCItem)
	walk = func(items []ManifestTOCItem) {
		for _, item := range items {
			if item.Section >= 0 && item.Section < len(sections) && sections[item.Section].Label == "" {
				sections[item.Section].Label = item.Label
			}
			if len(item.Subitems) > 0 {
				walk(item.Subitems)
			}
		}
	}
	walk(toc)
}

func cleanZipPath(name string) string {
	return epubzip.CleanPath(name)
}

func readZipLimited(file *zip.File, maxBytes int64) ([]byte, error) {
	if maxBytes < 0 || file.UncompressedSize64 > uint64(maxBytes) {
		return nil, fmt.Errorf("zip entry exceeds limit")
	}
	rc, err := file.Open()
	if err != nil {
		return nil, err
	}
	defer rc.Close()

	if file.UncompressedSize64 <= 1<<20 {
		data := make([]byte, int(file.UncompressedSize64)+1)
		used := 0
		for used < len(data) {
			count, err := rc.Read(data[used:])
			used += count
			if err == io.EOF {
				return data[:used], nil
			}
			if err != nil {
				return nil, err
			}
		}
		return nil, zip.ErrFormat
	}

	data, err := io.ReadAll(io.LimitReader(rc, min(maxBytes, int64(file.UncompressedSize64))+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > maxBytes || uint64(len(data)) > file.UncompressedSize64 {
		return nil, fmt.Errorf("zip entry exceeds limit")
	}
	return data, nil
}

func detectSafeResourceType(name string, data []byte) string {
	if len(data) == 0 {
		return ""
	}
	switch {
	case len(data) >= 3 && data[0] == 0xFF && data[1] == 0xD8 && data[2] == 0xFF:
		return "image/jpeg"
	case len(data) >= 8 && bytes.Equal(data[:8], []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1A, '\n'}):
		return "image/png"
	case len(data) >= 6 && (bytes.HasPrefix(data, []byte("GIF87a")) || bytes.HasPrefix(data, []byte("GIF89a"))):
		return "image/gif"
	case len(data) >= 12 && bytes.Equal(data[:4], []byte("RIFF")) && bytes.Equal(data[8:12], []byte("WEBP")):
		return "image/webp"
	case len(data) >= 12 && bytes.Equal(data[4:8], []byte("ftyp")) &&
		(bytes.Equal(data[8:12], []byte("avif")) || bytes.Equal(data[8:12], []byte("avis"))):
		return "image/avif"
	}

	ext := strings.ToLower(path.Ext(name))
	if ext == ".svg" || isSVGDocumentRoot(data) {
		return "image/svg+xml"
	}
	if ext == ".bmp" && len(data) >= 2 && data[0] == 'B' && data[1] == 'M' {
		return "image/bmp"
	}

	sniffed := http.DetectContentType(data)
	if strings.HasPrefix(sniffed, "image/") {
		return sniffed
	}
	if mt := mime.TypeByExtension(ext); strings.HasPrefix(mt, "image/") {
		return mt
	}
	return ""
}

func isSVGDocumentRoot(data []byte) bool {
	head := bytes.TrimSpace(data[:min(len(data), 512)])
	// Skip optional UTF-8 BOM.
	head = bytes.TrimPrefix(head, []byte{0xEF, 0xBB, 0xBF})
	head = bytes.TrimSpace(head)
	if bytes.HasPrefix(head, []byte("<?xml")) {
		end := bytes.Index(head, []byte("?>"))
		if end < 0 {
			return false
		}
		head = bytes.TrimSpace(head[end+2:])
	}
	if len(head) < 4 || !bytes.EqualFold(head[:4], []byte("<svg")) {
		return false
	}
	if len(head) == 4 {
		return true
	}
	next := head[4]
	return next == ' ' || next == '\t' || next == '\r' || next == '\n' || next == '>' || next == '/'
}

func firstNonEmpty(values []string) string {
	for _, v := range values {
		if trimmed := strings.TrimSpace(v); trimmed != "" {
			return trimmed
		}
	}
	return ""
}
