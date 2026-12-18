package bookrender

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"os"
	"strings"
	"sync/atomic"

	"github.com/klippa-app/go-pdfium"
	"github.com/klippa-app/go-pdfium/responses"

	"z-reader/backend/internal/singleflight"
	"z-reader/backend/models"
)

const MaxSearchResults = 500

type epubPackageKey struct {
	path string
	hash [sha256.Size]byte
}

type Engine struct {
	resourcePackages [16]atomic.Pointer[epubPackageKey]
	epubStyles       stylesheetMemo
	mobiText         mobiSectionMemo
	cache            *diskCache
	pdf              *pdfRuntime
	manifestSF       singleflight.Group[*BookManifest]
	sectionSF        singleflight.Group[*RenderedSection]
	pdfImgSF         singleflight.Group[[]byte]
	pdfTextSF        singleflight.Group[*RenderedPDFPageText]
}

func NewEngine(cacheDir string, maxCacheBytes int64) *Engine {
	return &Engine{
		cache: newDiskCache(cacheDir, maxCacheBytes),
		pdf:   newPDFRuntime(),
	}
}

func (e *Engine) Close() error {
	if e == nil {
		return nil
	}
	e.mobiText.purge("")
	e.cache.Close()
	if e.pdf != nil {
		return e.pdf.Close()
	}
	return nil
}

func (e *Engine) PurgeBook(bookID string) error {
	if e == nil {
		return nil
	}
	e.mobiText.purge(bookID)
	if e.cache == nil {
		return nil
	}
	return e.cache.PurgeBook(bookID)
}

func (e *Engine) cacheKeyForBook(book *models.Book, file *os.File) (string, os.FileInfo, error) {
	info, err := file.Stat()
	if err != nil {
		return "", nil, err
	}
	return bookCacheKey(book.ID, book.ContentHash, info.Size(), info.ModTime()), info, nil
}

func cacheVersionTag(cacheKey string) string {
	return cacheKey[strings.LastIndexByte(cacheKey, '.')+1:]
}

func resourceETagForTag(versionTag, relPath string) string {
	sum := sha256.Sum256([]byte(cleanZipPath(relPath)))
	return fmt.Sprintf(`"%s-%s:res-%s"`, versionTag, cacheSchemaVersion, hex.EncodeToString(sum[:8]))
}

func pdfImageETagForTag(versionTag string, pageIndex, quantizedWidth int) string {
	return fmt.Sprintf(`"%s-%s:p%d-w%d"`, versionTag, cacheSchemaVersion, pageIndex, quantizedWidth)
}

func pdfTextETagForTag(versionTag string, pageIndex int) string {
	return fmt.Sprintf(`"%s-%s:p%d-text"`, versionTag, cacheSchemaVersion, pageIndex)
}

// ComputeEntityETags helpers let HTTP handlers short-circuit conditional 304 responses
// before decompressing archives or invoking PDFium WASM.
func ResourceETag(book *models.Book, info os.FileInfo, relPath string) string {
	return resourceETagForTag(BookVersionTag(book.ContentHash, info.Size(), info.ModTime()), relPath)
}

func PDFImageETag(book *models.Book, info os.FileInfo, pageIndex, requestedWidth int) string {
	tag := BookVersionTag(book.ContentHash, info.Size(), info.ModTime())
	return pdfImageETagForTag(tag, pageIndex, quantizePDFWidth(requestedWidth))
}

func PDFTextETag(book *models.Book, info os.FileInfo, pageIndex int) string {
	return pdfTextETagForTag(BookVersionTag(book.ContentHash, info.Size(), info.ModTime()), pageIndex)
}

func (e *Engine) GetManifest(book *models.Book, file *os.File) (*BookManifest, error) {
	return e.GetManifestContext(context.Background(), book, file)
}

func (e *Engine) GetManifestContext(ctx context.Context, book *models.Book, file *os.File) (*BookManifest, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	cacheKey, info, err := e.cacheKeyForBook(book, file)
	if err != nil {
		return nil, err
	}
	format := strings.ToLower(strings.TrimSpace(book.Format))
	readManifest := func() *BookManifest {
		var cached BookManifest
		if !e.cache.readJSON(cacheKey, "manifest.json", &cached, true, func() bool {
			return cached.BookID == book.ID && cached.ContentHash == book.ContentHash &&
				cached.Format == format && len(cached.Sections) > 0
		}) {
			return nil
		}
		return &cached
	}
	if cached := readManifest(); cached != nil {
		return cached, nil
	}

	manifest, _, _, err := e.manifestSF.DoContext(ctx, cacheKey, 0, func(workCtx context.Context) (*BookManifest, error) {
		if err := workCtx.Err(); err != nil {
			return nil, err
		}
		if cached := readManifest(); cached != nil {
			return cached, nil
		}

		var manifest *BookManifest
		switch format {
		case "epub":
			eb, err := openEPUBBook(file, info.Size())
			if err != nil {
				return nil, err
			}
			manifest = eb.buildManifest(book.ID, book.ContentHash, book.Title, book.Author)
		case "mobi", "azw3":
			mb, err := openMOBIContainer(file, info.Size())
			if err != nil {
				return nil, err
			}
			mb.mobiSections, err = e.mobiText.load(book, info, mb.decodeSections)
			if err != nil {
				return nil, err
			}
			manifest = mb.buildManifest(book.ID, book.ContentHash, format, book.Title, book.Author)
		case "pdf":
			manifest, err = e.pdf.buildManifest(workCtx, file, info.Size(), book.ID, book.ContentHash, book.Title, book.Author)
			if err != nil {
				return nil, err
			}
		default:
			return nil, ErrUnsupportedFormat
		}

		_ = e.cache.WriteJSON(cacheKey, "manifest.json", manifest)
		return manifest, nil
	})
	return manifest, err
}

func (e *Engine) GetSection(book *models.Book, file *os.File, sectionIndex int) (*RenderedSection, error) {
	if sectionIndex < 0 {
		return nil, ErrSectionNotFound
	}
	cacheKey, info, err := e.cacheKeyForBook(book, file)
	if err != nil {
		return nil, err
	}
	cacheFile := fmt.Sprintf("sec-%d.json", sectionIndex)
	readSection := func() *RenderedSection {
		var cached struct {
			Section RenderedSection `json:"section"`
		}
		cached.Section.Index = -1
		cached.Section.BlockCount = -1
		if !e.cache.readJSON(cacheKey, cacheFile, &cached, true, func() bool {
			section := &cached.Section
			return section.Index == sectionIndex && section.BlockCount >= 0 &&
				(section.HTML != "" || section.BlockCount == 0 && section.CharCount == 0)
		}) {
			return nil
		}
		return &cached.Section
	}
	if section := readSection(); section != nil {
		return section, nil
	}

	sfKey := fmt.Sprintf("%s:%d", cacheKey, sectionIndex)
	section, err := e.sectionSF.Do(sfKey, func() (*RenderedSection, error) {
		if section := readSection(); section != nil {
			return section, nil
		}

		format := strings.ToLower(strings.TrimSpace(book.Format))
		versionTag := cacheVersionTag(cacheKey)
		var payload *SectionCachePayload
		switch format {
		case "epub":
			eb, err := openEPUBBook(file, info.Size())
			if err != nil {
				return nil, err
			}
			payload, err = eb.renderSection(book.ID, versionTag, sectionIndex, &e.epubStyles)
			if err != nil {
				return nil, err
			}
		case "mobi", "azw3":
			sections, err := e.mobiText.read(book, file, info)
			if err != nil {
				return nil, err
			}
			payload, err = sections.renderSection(book.ID, versionTag, sectionIndex)
			if err != nil {
				return nil, err
			}
		default:
			return nil, ErrUnsupportedFormat
		}

		_ = e.cache.WriteJSON(cacheKey, cacheFile, payload)
		return &payload.Section, nil
	})
	if err != nil {
		return nil, err
	}
	result := *section
	return &result, nil
}

func (e *Engine) GetResource(book *models.Book, file *os.File, relPath string) (*ResourceData, error) {
	cacheKey, info, err := e.cacheKeyForBook(book, file)
	if err != nil {
		return nil, err
	}
	format := strings.ToLower(strings.TrimSpace(book.Format))
	var res *ResourceData
	switch format {
	case "epub":
		archive, err := openEPUBArchive(file, info.Size())
		if err != nil {
			return nil, err
		}
		if err := e.validateResourcePackage(archive); err != nil {
			return nil, err
		}
		res, err = archive.readResource(relPath)
		if err != nil {
			return nil, err
		}
	case "mobi", "azw3":
		res, err = readMOBIResource(file, info.Size(), relPath)
		if err != nil {
			return nil, err
		}
	default:
		return nil, ErrResourceNotFound
	}
	res.ETag = resourceETagForTag(cacheVersionTag(cacheKey), relPath)
	return res, nil
}

// Cache successful OPF validation by path and contents. ZIP validation and
// resource reads always use the current request's file.
func (e *Engine) validateResourcePackage(archive epubArchive) error {
	key := epubPackageKey{path: archive.opfPath, hash: sha256.Sum256(archive.opf)}
	slot := &e.resourcePackages[int(key.hash[0])%len(e.resourcePackages)]
	if cached := slot.Load(); cached != nil && *cached == key {
		return nil
	}
	if _, err := archive.parsePackage(); err != nil {
		return err
	}
	slot.Store(&key)
	return nil
}

// PDFPageSource identifies the PDF version observed by a request. Open must be
// safe to call after that request returns and must give the shared work its own file.
type PDFPageSource struct {
	Info os.FileInfo
	Open func() (*os.File, error)
}

func (s PDFPageSource) openVerified(ctx context.Context) (*os.File, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	file, err := s.Open()
	if err != nil {
		return nil, err
	}
	info, err := file.Stat()
	if err == nil && (!os.SameFile(s.Info, info) || s.Info.Size() != info.Size() ||
		!s.Info.ModTime().Equal(info.ModTime())) {
		err = fmt.Errorf("PDF source changed before rendering")
	}
	if err != nil {
		_ = file.Close()
		return nil, err
	}
	return file, nil
}

func (e *Engine) GetPDFPageImage(
	ctx context.Context, book *models.Book, source PDFPageSource, pageIndex, requestedWidth int,
) ([]byte, string, error) {
	if err := ctx.Err(); err != nil {
		return nil, "", err
	}
	if strings.ToLower(strings.TrimSpace(book.Format)) != "pdf" {
		return nil, "", ErrUnsupportedFormat
	}
	if pageIndex < 0 {
		return nil, "", ErrPageNotFound
	}
	cacheKey := bookCacheKey(book.ID, book.ContentHash, source.Info.Size(), source.Info.ModTime())
	w := quantizePDFWidth(requestedWidth)
	cacheFile := fmt.Sprintf("pdf-p%d-w%d.png", pageIndex, w)
	etag := pdfImageETagForTag(cacheVersionTag(cacheKey), pageIndex, w)

	readImage := func() ([]byte, bool) {
		return e.cache.readEntry(cacheKey, cacheFile, true, validCachedPageImage)
	}
	cached, ok := readImage()
	if err := ctx.Err(); err != nil {
		return nil, "", err
	}
	if ok {
		return cached, etag, nil
	}

	sfKey := fmt.Sprintf("%s:img:%d:%d", cacheKey, pageIndex, w)
	data, _, _, err := e.pdfImgSF.DoContext(ctx, sfKey, 0, func(workCtx context.Context) ([]byte, error) {
		if err := workCtx.Err(); err != nil {
			return nil, err
		}
		if data, ok := readImage(); ok {
			return data, nil
		}
		file, err := source.openVerified(workCtx)
		if err != nil {
			return nil, err
		}
		defer file.Close()
		imgBytes, err := e.pdf.renderPageImage(workCtx, file, source.Info.Size(), pageIndex, w)
		if err != nil {
			return nil, err
		}
		if err := workCtx.Err(); err != nil {
			return nil, err
		}
		_ = e.cache.WriteBytes(cacheKey, cacheFile, imgBytes)
		return imgBytes, nil
	})
	if err := ctx.Err(); err != nil {
		return nil, "", err
	}
	if err != nil {
		return nil, "", err
	}
	return data, etag, nil
}

// RenderPDFCover renders the first page of a PDF at cover resolution without persisting to render cache.
func (e *Engine) RenderPDFCover(ctx context.Context, r io.ReaderAt, size int64) ([]byte, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if r == nil || size <= 0 {
		return nil, fmt.Errorf("empty PDF source")
	}
	return e.pdf.renderCover(ctx, r, size)
}

func (e *Engine) GetPDFPageText(
	ctx context.Context, book *models.Book, source PDFPageSource, pageIndex int,
) (*RenderedPDFPageText, string, error) {
	if err := ctx.Err(); err != nil {
		return nil, "", err
	}
	if strings.ToLower(strings.TrimSpace(book.Format)) != "pdf" {
		return nil, "", ErrUnsupportedFormat
	}
	if pageIndex < 0 {
		return nil, "", ErrPageNotFound
	}
	cacheKey := bookCacheKey(book.ID, book.ContentHash, source.Info.Size(), source.Info.ModTime())
	cacheFile := fmt.Sprintf("pdf-p%d-text.json", pageIndex)
	etag := pdfTextETagForTag(cacheVersionTag(cacheKey), pageIndex)

	readText := func() *RenderedPDFPageText {
		cached := RenderedPDFPageText{Page: -1}
		if !e.cache.readJSON(cacheKey, cacheFile, &cached, true, func() bool {
			return cached.Page == pageIndex && cached.Spans != nil &&
				isValidPDFDim(cached.Width) && isValidPDFDim(cached.Height)
		}) {
			return nil
		}
		return &cached
	}
	cached := readText()
	if err := ctx.Err(); err != nil {
		return nil, "", err
	}
	if cached != nil {
		return cached, etag, nil
	}

	sfKey := fmt.Sprintf("%s:text:%d", cacheKey, pageIndex)
	textLayer, _, _, err := e.pdfTextSF.DoContext(ctx, sfKey, 0, func(workCtx context.Context) (*RenderedPDFPageText, error) {
		if err := workCtx.Err(); err != nil {
			return nil, err
		}
		if rechecked := readText(); rechecked != nil {
			return rechecked, nil
		}
		file, err := source.openVerified(workCtx)
		if err != nil {
			return nil, err
		}
		defer file.Close()
		extracted, err := e.pdf.extractPageText(workCtx, file, source.Info.Size(), pageIndex)
		if err != nil {
			return nil, err
		}
		if err := workCtx.Err(); err != nil {
			return nil, err
		}
		_ = e.cache.WriteJSON(cacheKey, cacheFile, extracted)
		return extracted, nil
	})
	if err := ctx.Err(); err != nil {
		return nil, "", err
	}
	if err != nil {
		return nil, "", err
	}
	return textLayer, etag, nil
}

type pdfSearchPage struct {
	cachedSpans []PlainBlock
	extracted   *RenderedPDFPageText
	cacheMiss   bool
	skipped     bool
}

func (p pdfSearchPage) visitSpans(yield func(PlainBlock) bool) {
	if p.extracted != nil {
		for _, span := range p.extracted.Spans {
			if !yield(PlainBlock{Index: span.Index, Text: span.Text}) {
				return
			}
		}
		return
	}
	for _, span := range p.cachedSpans {
		if !yield(span) {
			return
		}
	}
}

func (e *Engine) loadPDFSearchBatch(
	ctx context.Context,
	file *os.File,
	size int64,
	cacheKey string,
	start int,
	pages []pdfSearchPage,
	matcher textSearchMatcher,
) error {
	needsExtraction := false
	for offset := range pages {
		if err := ctx.Err(); err != nil {
			return err
		}
		var cached struct {
			Page  int          `json:"page"`
			Spans []PlainBlock `json:"spans"`
		}
		cached.Page = -1
		pageIndex := start + offset
		if e.cache.ReadSearchJSON(cacheKey, fmt.Sprintf("pdf-p%d-text.json", pageIndex), &cached) &&
			cached.Page == pageIndex && cached.Spans != nil {
			pages[offset] = pdfSearchPage{cachedSpans: cached.Spans}
		} else {
			pages[offset] = pdfSearchPage{cacheMiss: true}
			needsExtraction = true
		}
	}
	if !needsExtraction {
		return nil
	}

	return e.pdf.withSearchDocument(ctx, file, size, func(instance pdfium.Pdfium, doc *responses.OpenDocument) error {
		for offset, page := range pages {
			if err := ctx.Err(); err != nil {
				return err
			}
			if page.cacheMiss {
				pageIndex := start + offset
				plain, plainErr := extractPagePlainTextFromDoc(instance, doc, pageIndex)
				if ctx.Err() != nil {
					return ctx.Err()
				}
				if plainErr == nil {
					hasHit := false
					for range matcher.matches(plain) {
						hasHit = true
						break
					}
					if !hasHit {
						continue
					}
				}
				text, err := extractPageTextFromDoc(ctx, instance, doc, pageIndex)
				if ctx.Err() != nil {
					return ctx.Err()
				}
				pages[offset].extracted = text
				pages[offset].skipped = err != nil
			}
		}
		return nil
	})
}

// SearchContent scans every chapter (or PDF page text layer) and emits progress and match events.
func (e *Engine) SearchContent(
	ctx context.Context,
	book *models.Book,
	file *os.File,
	query string,
	emit func(ContentSearchEvent) error,
) error {
	trimmed := strings.TrimSpace(query)
	if trimmed == "" {
		total := 0
		truncated := false
		return emit(ContentSearchEvent{Type: "done", Total: &total, Truncated: &truncated})
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	manifest, err := e.GetManifestContext(ctx, book, file)
	if err != nil {
		return err
	}
	return e.SearchContentWithManifest(ctx, book, file, manifest, query, emit)
}

// SearchContentWithManifest searches using a caller-supplied manifest so HTTP handlers
// avoid loading or validating manifest metadata twice.
func (e *Engine) SearchContentWithManifest(
	ctx context.Context,
	book *models.Book,
	file *os.File,
	manifest *BookManifest,
	query string,
	emit func(ContentSearchEvent) error,
) error {
	if manifest == nil {
		return e.SearchContent(ctx, book, file, query, emit)
	}
	trimmed := strings.TrimSpace(query)
	if trimmed == "" {
		total := 0
		truncated := false
		return emit(ContentSearchEvent{Type: "done", Total: &total, Truncated: &truncated})
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	matcher := newTextSearchMatcher(trimmed)

	totalSections := len(manifest.Sections)
	if totalSections == 0 {
		total := 0
		truncated := false
		return emit(ContentSearchEvent{Type: "done", Total: &total, Truncated: &truncated})
	}

	cacheKey, info, err := e.cacheKeyForBook(book, file)
	if err != nil {
		return err
	}
	format := strings.ToLower(strings.TrimSpace(book.Format))

	totalMatches := 0
	truncated := false
	skipped := 0

	emitSection := func(i int, secMeta ManifestSection, items []SearchMatchItem) error {
		progress := float64(i+1) / float64(totalSections)
		if err := emit(ContentSearchEvent{
			Type:     "progress",
			Progress: &progress,
		}); err != nil {
			return err
		}

		if len(items) > 0 {
			totalMatches += len(items)
			secIdx := i
			if err := emit(ContentSearchEvent{
				Type:         "results",
				Section:      &secIdx,
				SectionLabel: secMeta.Label,
				Items:        items,
			}); err != nil {
				return err
			}
		}
		return nil
	}

	if manifest.Mode == ModePaged {
		searchPDFPage := func(i int, secMeta ManifestSection, page pdfSearchPage) error {
			var items []SearchMatchItem
			for span := range page.visitSpans {
				for m := range matcher.matches(span.Text) {
					items = append(items, SearchMatchItem{
						CFI:     fmt.Sprintf("zr:v1:page=%d&blk=%d&off=%d&eoff=%d", i, span.Index, m.StartUTF16, m.EndUTF16),
						Excerpt: buildSearchExcerpt(span.Text, m.StartByte, m.EndByte),
					})
					if totalMatches+len(items) >= MaxSearchResults {
						truncated = true
						break
					}
				}
				if truncated {
					break
				}
			}
			return emitSection(i, secMeta, items)
		}

		var batch [pdfSearchBatchSize]pdfSearchPage
		for start := 0; start < totalSections && !truncated; start += pdfSearchBatchSize {
			pages := batch[:min(pdfSearchBatchSize, totalSections-start)]
			if err := e.loadPDFSearchBatch(ctx, file, info.Size(), cacheKey, start, pages, matcher); err != nil {
				return err
			}
			for offset, page := range pages {
				if err := ctx.Err(); err != nil {
					return err
				}
				i := start + offset
				if page.skipped {
					skipped++
				} else if page.extracted != nil {
					_ = e.cache.WriteJSON(cacheKey, fmt.Sprintf("pdf-p%d-text.json", i), page.extracted)
				}
				if err := searchPDFPage(i, manifest.Sections[i], page); err != nil {
					return err
				}
				if truncated {
					break
				}
			}
		}

		return emit(ContentSearchEvent{
			Type:      "done",
			Total:     &totalMatches,
			Truncated: &truncated,
			Skipped:   skipped,
		})
	}

	// Reflow formats (EPUB / MOBI / AZW3): lazily open the archive/container at most once on cache miss.
	var (
		openedEPUB *epubBook
		openedMOBI *mobiSections
	)

	for i, secMeta := range manifest.Sections {
		if err := ctx.Err(); err != nil {
			return err
		}

		textCacheFile := fmt.Sprintf("sec-%d-search.json", i)
		cacheFile := fmt.Sprintf("sec-%d.json", i)
		var cached struct {
			Section struct {
				Index      int `json:"index"`
				BlockCount int `json:"block_count"`
			} `json:"section"`
			Blocks []PlainBlock `json:"blocks"`
		}
		cached.Section.Index = -1
		cached.Section.BlockCount = -1
		var blocks []PlainBlock
		if e.cache.ReadSearchJSON(cacheKey, textCacheFile, &blocks) {
			// Hit search-only text index before loading rendered HTML JSON.
		} else if e.cache.ReadSearchJSON(cacheKey, cacheFile, &cached) &&
			cached.Section.Index == i && cached.Blocks != nil && len(cached.Blocks) == cached.Section.BlockCount {
			blocks = cached.Blocks
		} else {
			var secErr error
			switch format {
			case "epub":
				if openedEPUB == nil {
					openedEPUB, secErr = openEPUBBook(file, info.Size())
					if secErr != nil {
						return secErr
					}
				}
				raw, err := openedEPUB.readSectionHTML(i)
				if err != nil {
					secErr = err
					break
				}
				blocks, secErr = indexChapterText(raw)
				if secErr == nil {
					_ = e.cache.WriteJSON(cacheKey, textCacheFile, blocks)
				}
			case "mobi", "azw3":
				if openedMOBI == nil {
					openedMOBI, secErr = e.mobiText.read(book, file, info)
					if secErr != nil {
						return secErr
					}
				}
				rawHTML, err := openedMOBI.sectionPlainHTML(i)
				if err != nil {
					secErr = err
					break
				}
				blocks, secErr = indexChapterText(rawHTML)
				if secErr == nil {
					_ = e.cache.WriteJSON(cacheKey, textCacheFile, blocks)
				}
			default:
				return ErrUnsupportedFormat
			}
			if secErr != nil {
				skipped++
				blocks = nil
			}
		}

		var items []SearchMatchItem
		for _, blk := range blocks {
			for m := range matcher.matches(blk.Text) {
				items = append(items, SearchMatchItem{
					CFI:     fmt.Sprintf("zr:v1:sec=%d&blk=%d&off=%d&src=1&eblk=%d&eoff=%d", i, blk.Index, m.StartUTF16, blk.Index, m.EndUTF16),
					Excerpt: buildSearchExcerpt(blk.Text, m.StartByte, m.EndByte),
				})
				if totalMatches+len(items) >= MaxSearchResults {
					truncated = true
					break
				}
			}
			if truncated {
				break
			}
		}

		if err := emitSection(i, secMeta, items); err != nil {
			return err
		}

		if truncated {
			break
		}
	}

	return emit(ContentSearchEvent{
		Type:      "done",
		Total:     &totalMatches,
		Truncated: &truncated,
		Skipped:   skipped,
	})
}
