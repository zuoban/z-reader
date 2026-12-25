package bookrender

import (
	"bytes"
	"context"
	"fmt"
	"image/png"
	"io"
	"math"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/klippa-app/go-pdfium"
	"github.com/klippa-app/go-pdfium/enums"
	"github.com/klippa-app/go-pdfium/requests"
	"github.com/klippa-app/go-pdfium/responses"
	"github.com/klippa-app/go-pdfium/webassembly"
	"github.com/tetratelabs/wazero"
	wazeroapi "github.com/tetratelabs/wazero/api"
	"github.com/tetratelabs/wazero/experimental"

	"z-reader/backend/telemetry"
)

const (
	pdfDefaultWidthPx        = 1200
	pdfHighDPIWidthPx        = 2000
	pdfCoverWidthPx          = 600
	pdfMaxImageDimension     = 2400
	pdfMaxPages              = 20000
	pdfDefaultPageWidth      = 612.0
	pdfDefaultPageHeight     = 792.0
	pdfInstanceTimeout       = 30 * time.Second
	pdfOperationTimeout      = 60 * time.Second
	pdfCoverOperationTimeout = 15 * time.Second
	pdfMaxMemoryPages        = 8192
	pdfPoolSize              = 4
	pdfSearchBatchSize       = 16
)

func isValidPDFDim(v float64) bool {
	return !math.IsNaN(v) && !math.IsInf(v, 0) && v > 0
}

type pdfRuntime struct {
	mu          sync.Mutex
	active      sync.WaitGroup
	pool        pdfium.Pool
	closed      bool
	searchSlots chan struct{}
}

var pdfCompilationCache = wazero.NewCompilationCache()

func newPDFRuntime() *pdfRuntime {
	return &pdfRuntime{searchSlots: make(chan struct{}, pdfPoolSize-1)}
}

// borrowPool reserves the pool until release, even if the request has returned.
func (p *pdfRuntime) borrowPool() (pdfium.Pool, func(), error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return nil, nil, fmt.Errorf("pdf renderer is closed")
	}
	if p.pool == nil {
		pool, err := webassembly.Init(webassembly.Config{
			Context:      context.Background(),
			MinIdle:      0,
			MaxIdle:      2,
			MaxTotal:     pdfPoolSize,
			ReuseWorkers: true,
			FSConfig:     wazero.NewFSConfig(),
			RuntimeConfig: wazero.NewRuntimeConfig().
				WithCoreFeatures(wazeroapi.CoreFeaturesV2 | experimental.CoreFeaturesExceptionHandling).
				WithCloseOnContextDone(true).
				WithMemoryLimitPages(pdfMaxMemoryPages).
				WithCompilationCache(pdfCompilationCache),
			Stdout: io.Discard,
			Stderr: io.Discard,
		})
		if err != nil {
			return nil, nil, fmt.Errorf("init pdfium webassembly pool: %w", err)
		}
		p.pool = pool
	}
	p.active.Add(1)
	return p.pool, p.active.Done, nil
}

func (p *pdfRuntime) Close() error {
	p.mu.Lock()
	pool := p.pool
	p.pool = nil
	p.closed = true
	p.mu.Unlock()
	p.active.Wait()
	if pool != nil {
		return pool.Close()
	}
	return nil
}

func contextCancellationErr(parentCtx, opCtx context.Context) error {
	if err := parentCtx.Err(); err != nil {
		return err
	}
	return opCtx.Err()
}

func (p *pdfRuntime) withDocument(
	ctx context.Context,
	r io.ReaderAt,
	size int64,
	fn func(instance pdfium.Pdfium, doc *responses.OpenDocument) error,
) error {
	return p.withDocumentTimeout(ctx, pdfOperationTimeout, r, size, fn)
}

func (p *pdfRuntime) withDocumentTimeout(
	ctx context.Context,
	timeout time.Duration,
	r io.ReaderAt,
	size int64,
	fn func(instance pdfium.Pdfium, doc *responses.OpenDocument) error,
) error {
	return p.withDocumentTimeoutKill(ctx, timeout, r, size, func(instance pdfium.Pdfium, doc *responses.OpenDocument, _ func()) error {
		return fn(instance, doc)
	})
}

func (p *pdfRuntime) withDocumentTimeoutKill(
	ctx context.Context,
	timeout time.Duration,
	r io.ReaderAt,
	size int64,
	fn func(instance pdfium.Pdfium, doc *responses.OpenDocument, kill func()) error,
) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	pool, release, err := p.borrowPool()
	if err != nil {
		return err
	}
	defer release()

	opCtx, cancelOp := context.WithTimeout(ctx, timeout)
	defer cancelOp()
	if err := contextCancellationErr(ctx, opCtx); err != nil {
		return err
	}
	acquireCtx, cancel := context.WithTimeout(opCtx, pdfInstanceTimeout)
	startedAt := time.Now()
	instance, err := pool.GetInstanceWithContext(acquireCtx)
	telemetry.Observe("pdfium_wait", time.Since(startedAt), 1)
	cancel()
	if err != nil {
		if ctxErr := contextCancellationErr(ctx, opCtx); ctxErr != nil {
			return ctxErr
		}
		return fmt.Errorf("acquire pdfium instance: %w", err)
	}

	done := make(chan struct{})
	watchDone := make(chan struct{})
	var killed atomic.Bool
	var killOnce sync.Once
	killInstance := func() {
		killOnce.Do(func() {
			killed.Store(true)
			_ = instance.Kill()
		})
	}
	go func() {
		defer close(watchDone)
		select {
		case <-opCtx.Done():
			killInstance()
		case <-done:
		}
	}()
	defer func() {
		close(done)
		<-watchDone
		if !killed.Load() {
			_ = instance.Close()
		}
	}()

	if err := contextCancellationErr(ctx, opCtx); err != nil {
		return err
	}
	sr := io.NewSectionReader(newPDFBufferedReaderAt(r, size), 0, size)
	doc, err := instance.OpenDocument(&requests.OpenDocument{
		FileReader:     sr,
		FileReaderSize: size,
	})
	if err != nil {
		if ctxErr := contextCancellationErr(ctx, opCtx); ctxErr != nil {
			return ctxErr
		}
		return fmt.Errorf("open pdf document: %w", err)
	}
	defer func() {
		_, _ = instance.FPDF_CloseDocument(&requests.FPDF_CloseDocument{
			Document: doc.Document,
		})
	}()
	// Context cancellation or timeout triggers Kill() via the watcher above.
	if err := contextCancellationErr(ctx, opCtx); err != nil {
		return err
	}
	if err := fn(instance, doc, killInstance); err != nil {
		if ctxErr := contextCancellationErr(ctx, opCtx); ctxErr != nil {
			return ctxErr
		}
		return err
	}
	return contextCancellationErr(ctx, opCtx)
}

func (p *pdfRuntime) withSearchDocument(
	ctx context.Context,
	r io.ReaderAt,
	size int64,
	fn func(instance pdfium.Pdfium, doc *responses.OpenDocument) error,
) error {
	select {
	case p.searchSlots <- struct{}{}:
		defer func() { <-p.searchSlots }()
	case <-ctx.Done():
		return ctx.Err()
	}
	return p.withDocument(ctx, r, size, fn)
}

const (
	pdfReadBlockSize  = 16 * 1024
	pdfReadBlockCount = 16
)

// pdfBufferedReaderAt coalesces PDFium's small random reads into 16 KiB cached blocks.
// It is scoped to a single OpenDocument session and therefore needs no mutex.
type pdfBufferedReaderAt struct {
	r      io.ReaderAt
	size   int64
	blocks [pdfReadBlockCount]pdfReadBlock
	clock  uint64
}

type pdfReadBlock struct {
	valid   bool
	offset  int64
	lastUse uint64
	data    []byte
}

func newPDFBufferedReaderAt(r io.ReaderAt, size int64) io.ReaderAt {
	if r == nil || size <= 0 {
		return r
	}
	if _, isBytes := r.(*bytes.Reader); isBytes {
		return r
	}
	return &pdfBufferedReaderAt{r: r, size: size}
}

func (b *pdfBufferedReaderAt) ReadAt(p []byte, off int64) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	if off < 0 {
		return 0, io.EOF
	}
	if off >= b.size {
		return 0, io.EOF
	}
	if len(p) >= pdfReadBlockSize*2 {
		return b.r.ReadAt(p, off)
	}
	total := 0
	for total < len(p) {
		pos := off + int64(total)
		if pos >= b.size {
			return total, io.EOF
		}
		blockOff := (pos / pdfReadBlockSize) * pdfReadBlockSize
		block, err := b.loadBlock(blockOff)
		if len(block) == 0 {
			if total > 0 && err == io.EOF {
				return total, io.EOF
			}
			return total, err
		}
		inBlock := int(pos - blockOff)
		if inBlock >= len(block) {
			return total, io.EOF
		}
		n := copy(p[total:], block[inBlock:])
		total += n
		if inBlock+n < pdfReadBlockSize && blockOff+int64(len(block)) >= b.size {
			if total < len(p) {
				return total, io.EOF
			}
			return total, nil
		}
		if err != nil && err != io.EOF {
			return total, err
		}
	}
	return total, nil
}

func (b *pdfBufferedReaderAt) loadBlock(blockOff int64) ([]byte, error) {
	b.clock++
	evictIdx := 0
	for i := range b.blocks {
		blk := &b.blocks[i]
		if blk.valid && blk.offset == blockOff {
			blk.lastUse = b.clock
			return blk.data, nil
		}
		if !blk.valid || (b.blocks[evictIdx].valid && blk.lastUse < b.blocks[evictIdx].lastUse) {
			evictIdx = i
		}
	}
	blk := &b.blocks[evictIdx]
	want := int(min(int64(pdfReadBlockSize), b.size-blockOff))
	if cap(blk.data) < want {
		blk.data = make([]byte, want)
	} else {
		blk.data = blk.data[:want]
	}
	n, err := b.r.ReadAt(blk.data, blockOff)
	if n == 0 {
		blk.valid = false
		return nil, err
	}
	blk.data = blk.data[:n]
	blk.offset = blockOff
	blk.lastUse = b.clock
	blk.valid = true
	return blk.data, err
}

func quantizePDFWidth(requested int) int {
	if requested > 1400 {
		return pdfHighDPIWidthPx
	}
	return pdfDefaultWidthPx
}

func (p *pdfRuntime) extractManifestFromDoc(
	ctx context.Context,
	instance pdfium.Pdfium,
	doc *responses.OpenDocument,
	bookID, contentHash, fallbackTitle, fallbackAuthor string,
) (*BookManifest, error) {
	countRes, err := instance.FPDF_GetPageCount(&requests.FPDF_GetPageCount{
		Document: doc.Document,
	})
	if err != nil {
		return nil, fmt.Errorf("pdf page count: %w", err)
	}
	numPages := countRes.PageCount
	if numPages <= 0 {
		return nil, fmt.Errorf("pdf has no pages")
	}
	if numPages > pdfMaxPages {
		return nil, fmt.Errorf("pdf page count %d exceeds limit %d", numPages, pdfMaxPages)
	}

	sections := make([]ManifestSection, numPages)
	for i := range numPages {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		w, h := pdfDefaultPageWidth, pdfDefaultPageHeight
		if sz, szErr := instance.FPDF_GetPageSizeByIndex(&requests.FPDF_GetPageSizeByIndex{
			Document: doc.Document,
			Index:    i,
		}); szErr == nil && sz != nil && isValidPDFDim(sz.Width) && isValidPDFDim(sz.Height) {
			w = sz.Width
			h = sz.Height
		}
		sections[i] = ManifestSection{
			Index:  i,
			ID:     fmt.Sprintf("page-%d", i),
			Label:  fmt.Sprintf("第 %d 页", i+1),
			Weight: 1000,
			Linear: true,
			Width:  w,
			Height: h,
		}
	}
	totalWeight := int64(numPages) * 1000
	assignSectionFractions(sections, totalWeight)

	var toc []ManifestTOCItem
	if bmRes, bmErr := instance.GetBookmarks(&requests.GetBookmarks{
		Document: doc.Document,
	}); bmErr == nil && bmRes != nil {
		toc = convertPDFBookmarks(bmRes.Bookmarks, numPages)
	}
	if toc == nil {
		toc = []ManifestTOCItem{}
	}

	return &BookManifest{
		BookID:      bookID,
		ContentHash: contentHash,
		Format:      "pdf",
		Mode:        ModePaged,
		Title:       fallbackTitle,
		Author:      fallbackAuthor,
		Dir:         "ltr",
		TotalWeight: totalWeight,
		TOC:         toc,
		Sections:    sections,
	}, nil
}

func (p *pdfRuntime) buildManifest(
	ctx context.Context,
	r io.ReaderAt,
	size int64,
	bookID, contentHash, fallbackTitle, fallbackAuthor string,
) (*BookManifest, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	var manifest *BookManifest
	err := p.withDocument(ctx, r, size, func(instance pdfium.Pdfium, doc *responses.OpenDocument) error {
		var buildErr error
		manifest, buildErr = p.extractManifestFromDoc(ctx, instance, doc, bookID, contentHash, fallbackTitle, fallbackAuthor)
		return buildErr
	})
	if err != nil {
		return nil, err
	}
	return manifest, nil
}

func (p *pdfRuntime) buildManifestAndCover(
	ctx context.Context,
	r io.ReaderAt,
	size int64,
	bookID, contentHash, fallbackTitle, fallbackAuthor string,
) (*BookManifest, []byte, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	var (
		manifest *BookManifest
		cover    []byte
		coverErr error
	)
	err := p.withDocumentTimeoutKill(ctx, pdfOperationTimeout, r, size, func(instance pdfium.Pdfium, doc *responses.OpenDocument, kill func()) error {
		var buildErr error
		manifest, buildErr = p.extractManifestFromDoc(ctx, instance, doc, bookID, contentHash, fallbackTitle, fallbackAuthor)
		if buildErr != nil {
			return buildErr
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		coverCtx, cancel := context.WithTimeout(ctx, pdfCoverOperationTimeout)
		defer cancel()
		var coverKilled atomic.Bool
		coverDone := make(chan struct{})
		coverWatchDone := make(chan struct{})
		go func() {
			defer close(coverWatchDone)
			select {
			case <-coverCtx.Done():
				coverKilled.Store(true)
				kill()
			case <-coverDone:
			}
		}()
		first := manifest.Sections[0]
		cover, coverErr = p.renderPageFromDoc(coverCtx, instance, doc, 0, pdfCoverWidthPx, first.Width, first.Height)
		close(coverDone)
		<-coverWatchDone
		if coverKilled.Load() {
			cover = nil
			if coverErr == nil {
				coverErr = coverCtx.Err()
			}
		}
		return nil
	})
	if err != nil {
		return nil, nil, err
	}
	if coverErr != nil {
		cover = nil
	}
	return manifest, cover, coverErr
}

func convertPDFBookmarks(items []responses.GetBookmarksBookmark, numPages int) []ManifestTOCItem {
	var out []ManifestTOCItem
	for _, item := range items {
		sub := convertPDFBookmarks(item.Children, numPages)
		label := strings.TrimSpace(collapseInlineWhitespace(item.Title))
		pageIdx := -1
		if item.DestInfo != nil {
			pageIdx = item.DestInfo.PageIndex
		} else if item.ActionInfo != nil && item.ActionInfo.DestInfo != nil {
			pageIdx = item.ActionInfo.DestInfo.PageIndex
		}
		if (pageIdx < 0 || pageIdx >= numPages) && len(sub) > 0 {
			pageIdx = sub[0].Section
		}
		if label == "" || pageIdx < 0 || pageIdx >= numPages {
			if len(sub) > 0 {
				out = append(out, sub...)
			}
			continue
		}
		out = append(out, ManifestTOCItem{
			Label:    label,
			Href:     fmt.Sprintf("zr:v1:page=%d", pageIdx),
			Section:  pageIdx,
			Subitems: sub,
		})
	}
	return out
}

func validCachedPageImage(data []byte) bool {
	const pngEnd = "\x00\x00\x00\x00IEND\xaeB`\x82"
	if !bytes.HasSuffix(data, []byte(pngEnd)) {
		return false
	}
	cfg, err := png.DecodeConfig(bytes.NewReader(data))
	return err == nil && cfg.Width <= pdfMaxImageDimension && cfg.Height <= pdfMaxImageDimension
}

func (p *pdfRuntime) renderPageImage(
	ctx context.Context,
	r io.ReaderAt,
	size int64,
	pageIndex int,
	targetWidth int,
) ([]byte, error) {
	return p.renderPageWithWidth(ctx, pdfOperationTimeout, r, size, pageIndex, quantizePDFWidth(targetWidth))
}

func (p *pdfRuntime) renderCover(
	ctx context.Context,
	r io.ReaderAt,
	size int64,
) ([]byte, error) {
	return p.renderPageWithWidth(ctx, pdfCoverOperationTimeout, r, size, 0, pdfCoverWidthPx)
}

func (p *pdfRuntime) renderPageFromDoc(
	ctx context.Context,
	instance pdfium.Pdfium,
	doc *responses.OpenDocument,
	pageIndex, widthPx int,
	pageW, pageH float64,
) ([]byte, error) {
	if !isValidPDFDim(pageW) || !isValidPDFDim(pageH) {
		pageW, pageH = pdfDefaultPageWidth, pdfDefaultPageHeight
	}
	wPx := max(1, min(widthPx, pdfMaxImageDimension))
	hPx := int(math.Round(float64(wPx) * (pageH / pageW)))
	if hPx > pdfMaxImageDimension {
		hPx = pdfMaxImageDimension
		wPx = int(math.Round(float64(hPx) * (pageW / pageH)))
	}
	if wPx > pdfMaxImageDimension {
		wPx = pdfMaxImageDimension
		hPx = int(math.Round(float64(wPx) * (pageH / pageW)))
	}
	wPx = max(1, wPx)
	hPx = max(1, hPx)

	if err := ctx.Err(); err != nil {
		return nil, err
	}
	rendered, err := instance.RenderPageInPixels(&requests.RenderPageInPixels{
		Document: &doc.Document,
		Page: requests.Page{
			ByIndex: &requests.PageByIndex{
				Document: doc.Document,
				Index:    pageIndex,
			},
		},
		Width:       wPx,
		Height:      hPx,
		RenderFlags: enums.FPDF_RENDER_FLAG_ANNOT,
	})
	if err != nil {
		return nil, fmt.Errorf("render pdf page %d: %w", pageIndex, err)
	}
	defer rendered.Cleanup()
	if err := ctx.Err(); err != nil {
		return nil, err
	}

	img := rendered.Result.RenderedImage
	if img == nil {
		img = rendered.Result.Image
	}
	if img == nil {
		return nil, fmt.Errorf("pdfium returned empty image for page %d", pageIndex)
	}

	var buf bytes.Buffer
	encoder := png.Encoder{CompressionLevel: png.BestSpeed}
	if err := encoder.Encode(&buf, img); err != nil {
		return nil, fmt.Errorf("encode pdf page %d png: %w", pageIndex, err)
	}
	return buf.Bytes(), nil
}

func (p *pdfRuntime) renderPageWithWidth(
	ctx context.Context,
	timeout time.Duration,
	r io.ReaderAt,
	size int64,
	pageIndex int,
	widthPx int,
) ([]byte, error) {
	var encoded []byte
	err := p.withDocumentTimeout(ctx, timeout, r, size, func(instance pdfium.Pdfium, doc *responses.OpenDocument) error {
		countRes, err := instance.FPDF_GetPageCount(&requests.FPDF_GetPageCount{
			Document: doc.Document,
		})
		if err != nil {
			return err
		}
		if pageIndex < 0 || pageIndex >= countRes.PageCount {
			return ErrPageNotFound
		}
		if err := ctx.Err(); err != nil {
			return err
		}

		sz, err := instance.FPDF_GetPageSizeByIndex(&requests.FPDF_GetPageSizeByIndex{
			Document: doc.Document,
			Index:    pageIndex,
		})
		pageW, pageH := pdfDefaultPageWidth, pdfDefaultPageHeight
		if err == nil && sz != nil && isValidPDFDim(sz.Width) && isValidPDFDim(sz.Height) {
			pageW, pageH = sz.Width, sz.Height
		}

		encoded, err = p.renderPageFromDoc(ctx, instance, doc, pageIndex, widthPx, pageW, pageH)
		return err
	})
	if err != nil {
		return nil, err
	}
	return encoded, nil
}

func (p *pdfRuntime) extractPageText(
	ctx context.Context,
	r io.ReaderAt,
	size int64,
	pageIndex int,
) (*RenderedPDFPageText, error) {
	var result *RenderedPDFPageText
	err := p.withDocument(ctx, r, size, func(instance pdfium.Pdfium, doc *responses.OpenDocument) error {
		var extractErr error
		result, extractErr = extractPageTextFromDoc(ctx, instance, doc, pageIndex)
		return extractErr
	})
	if err != nil {
		return nil, err
	}
	return result, nil
}

const pdfMaxPlainTextChars = 256 * 1024

var errPDFSearchPageTooLarge = fmt.Errorf("PDF page exceeds plain text prefilter limit")

func extractPagePlainTextFromDoc(
	instance pdfium.Pdfium,
	doc *responses.OpenDocument,
	pageIndex int,
) (string, error) {
	textPage, err := instance.FPDFText_LoadPage(&requests.FPDFText_LoadPage{
		Page: requests.Page{
			ByIndex: &requests.PageByIndex{
				Document: doc.Document,
				Index:    pageIndex,
			},
		},
	})
	if err != nil {
		return "", err
	}
	defer func() {
		_, _ = instance.FPDFText_ClosePage(&requests.FPDFText_ClosePage{
			TextPage: textPage.TextPage,
		})
	}()

	countRes, err := instance.FPDFText_CountChars(&requests.FPDFText_CountChars{
		TextPage: textPage.TextPage,
	})
	if err != nil {
		return "", err
	}
	if countRes.Count <= 0 {
		return "", nil
	}
	// A partial page cannot safely rule out matches or populate the plain-text cache.
	if countRes.Count > pdfMaxPlainTextChars {
		return "", errPDFSearchPageTooLarge
	}
	textRes, err := instance.FPDFText_GetText(&requests.FPDFText_GetText{
		TextPage:   textPage.TextPage,
		StartIndex: 0,
		Count:      countRes.Count,
	})
	if err != nil {
		return "", err
	}
	return textRes.Text, nil
}

func extractPageTextFromDoc(
	ctx context.Context,
	instance pdfium.Pdfium,
	doc *responses.OpenDocument,
	pageIndex int,
) (*RenderedPDFPageText, error) {
	countRes, err := instance.FPDF_GetPageCount(&requests.FPDF_GetPageCount{
		Document: doc.Document,
	})
	if err != nil {
		return nil, err
	}
	return extractPageTextFromDocWithCount(ctx, instance, doc, pageIndex, countRes.PageCount)
}

func extractPageTextFromDocWithCount(
	ctx context.Context,
	instance pdfium.Pdfium,
	doc *responses.OpenDocument,
	pageIndex int,
	pageCount int,
) (*RenderedPDFPageText, error) {
	if pageIndex < 0 || pageIndex >= pageCount {
		return nil, ErrPageNotFound
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}

	sz, err := instance.FPDF_GetPageSizeByIndex(&requests.FPDF_GetPageSizeByIndex{
		Document: doc.Document,
		Index:    pageIndex,
	})
	pageW, pageH := pdfDefaultPageWidth, pdfDefaultPageHeight
	if err == nil && sz != nil && isValidPDFDim(sz.Width) && isValidPDFDim(sz.Height) {
		pageW, pageH = sz.Width, sz.Height
	}

	if err := ctx.Err(); err != nil {
		return nil, err
	}
	structured, err := instance.GetPageTextStructured(&requests.GetPageTextStructured{
		Page: requests.Page{
			ByIndex: &requests.PageByIndex{
				Document: doc.Document,
				Index:    pageIndex,
			},
		},
		Mode: requests.GetPageTextStructuredModeRects,
	})
	if err != nil {
		return nil, fmt.Errorf("extract pdf page %d text: %w", pageIndex, err)
	}

	if err := ctx.Err(); err != nil {
		return nil, err
	}
	spans := make([]PDFTextSpan, 0, len(structured.Rects))
	for _, rect := range structured.Rects {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if rect == nil || strings.TrimSpace(rect.Text) == "" {
			continue
		}
		// PDF point coordinates originate at bottom-left (Top > Bottom).
		pt := rect.PointPosition
		yHigh := math.Max(pt.Top, pt.Bottom)
		yLow := math.Min(pt.Top, pt.Bottom)
		left := clamp01(math.Min(pt.Left, pt.Right) / pageW)
		top := clamp01((pageH - yHigh) / pageH)
		width := clamp01(math.Abs(pt.Right-pt.Left) / pageW)
		height := clamp01((yHigh - yLow) / pageH)
		spans = append(spans, PDFTextSpan{
			Index:  len(spans),
			Text:   rect.Text,
			Left:   left,
			Top:    top,
			Width:  width,
			Height: height,
		})
	}

	return &RenderedPDFPageText{
		Page:   pageIndex,
		Width:  pageW,
		Height: pageH,
		Spans:  spans,
	}, nil
}

func clamp01(v float64) float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) || v < 0 {
		return 0
	}
	if v > 1 {
		return 1
	}
	return v
}
