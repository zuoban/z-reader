package bookrender

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"math/bits"
	"os"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/klippa-app/go-pdfium"
	"github.com/klippa-app/go-pdfium/requests"
	"github.com/klippa-app/go-pdfium/responses"

	"z-reader/backend/internal/singleflight"
	"z-reader/backend/models"
)

func sectionCacheFilename(index int) string {
	var buf [32]byte
	b := append(buf[:0], "sec-"...)
	b = strconv.AppendInt(b, int64(index), 10)
	b = append(b, ".json"...)
	return string(b)
}

func sectionSearchCacheFilename(index int) string {
	var buf [32]byte
	b := append(buf[:0], "sec-"...)
	b = strconv.AppendInt(b, int64(index), 10)
	b = append(b, "-search.json"...)
	return string(b)
}

func pdfTextCacheFilename(index int) string {
	var buf [32]byte
	b := append(buf[:0], "pdf-p"...)
	b = strconv.AppendInt(b, int64(index), 10)
	b = append(b, "-text.json"...)
	return string(b)
}

const MaxSearchResults = 500

type epubPackageKey struct {
	path string
	hash [sha256.Size]byte
}

const (
	validatedKindPDFImage validatedCacheKind = validatedKindPDFText + 1 + iota
	validatedKindCBZImage
)

// LibrarySearchDecision classifies a book for library-wide full-text prefiltering.
type LibrarySearchDecision uint8

const (
	LibrarySearchUnindexed LibrarySearchDecision = iota
	LibrarySearchNoText
	LibrarySearchNoMatch
	LibrarySearchCandidate
)

// LibrarySearchPlan holds a prepared per-request query plan against the
// library-wide inverted index.
type LibrarySearchPlan struct {
	plan *libraryQueryPlan
}

// LibrarySearchIndexStats reports read-only health and sizing statistics for
// the persistent cross-book inverted index.
type LibrarySearchIndexStats struct {
	IndexedBooks         int
	ActiveBooks          int
	NoTextBooks          int
	IncompleteBooks      int
	Tombstones           int
	TermCount            int
	PostingBytes         int64
	EstimatedMemoryBytes int64
	CorruptFallbackCount int64
	DiskBytes            int64
	Compactions          int64
	Flushes              int64
}

type Engine struct {
	resourcePackages   [16]atomic.Pointer[epubPackageKey]
	epubStyles         stylesheetMemo
	epubResources      epubResourceMemo
	epubPackages       epubPackageMemo
	mobiText           mobiSectionMemo
	mobiResources      mobiResourceMemo
	searchBlocks       searchBlocksMemo
	searchIndexes      searchIndexMemo
	searchSummaries    searchSummaryMemo
	searchPersistMu    [16]sync.Mutex
	pdfSearchDirScans  atomic.Int64
	pdfSearchPageStats atomic.Int64
	validatedCache     validatedCacheMemo
	hot                *hotByteCache
	cache              *diskCache
	pdf                *pdfRuntime
	libIndex           *libraryInvertedIndex
	comicIndex         *comicIndexCache
	manifestSF         singleflight.Group[*BookManifest]
	manifestRawSF      singleflight.Group[[]byte]
	sectionSF          singleflight.Group[*RenderedSection]
	sectionRawSF       singleflight.Group[[]byte]
	pdfImgSF           singleflight.Group[[]byte]
	cbzImgSF           singleflight.Group[comicPageResult]
	resSF              singleflight.Group[*ResourceData]
	pdfTextSF          singleflight.Group[*RenderedPDFPageText]
	pdfTextRawSF       singleflight.Group[[]byte]
}

func NewEngine(cacheDir string, maxCacheBytes int64) *Engine {
	hot := newHotByteCache(defaultHotCacheMaxBytes)
	cache := newDiskCache(cacheDir, maxCacheBytes)
	hot.setOnHit(cache.touchAsync)
	return &Engine{
		hot:        hot,
		cache:      cache,
		pdf:        newPDFRuntimeWithCacheDir(cacheDir),
		libIndex:   newLibraryInvertedIndex(cacheDir),
		comicIndex: newDefaultComicIndexCache(),
	}
}

func (e *Engine) Close() error {
	if e == nil {
		return nil
	}
	// A canceled request can return while its shared render still writes to disk.
	e.manifestRawSF.Close()
	e.manifestSF.Close()
	e.sectionRawSF.Close()
	e.sectionSF.Close()
	e.pdfImgSF.Close()
	e.cbzImgSF.Close()
	e.resSF.Close()
	e.pdfTextRawSF.Close()
	e.pdfTextSF.Close()
	e.mobiText.purge("")
	e.mobiResources.purge("")
	e.epubResources.purge("")
	e.epubPackages.purge("")
	e.searchBlocks.purge("")
	e.searchIndexes.purge("")
	e.searchSummaries.purge("")
	e.validatedCache.purge("")
	e.hot.setOnHit(nil)
	e.hot.purge("")
	if e.comicIndex != nil {
		e.comicIndex.purgeAll()
	}
	if e.libIndex != nil {
		_ = e.libIndex.Close()
	}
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
	e.mobiResources.purge(bookID)
	e.epubResources.purge(bookID)
	e.epubPackages.purge(bookID)
	e.searchBlocks.purge(bookID)
	e.searchIndexes.purge(bookID)
	e.searchSummaries.purge(bookID)
	e.validatedCache.purge(bookID)
	e.hot.purge(bookID)
	if bookID != "" {
		if e.libIndex != nil {
			e.libIndex.PurgeBook(bookID)
		}
		if e.comicIndex != nil {
			e.comicIndex.purgeBook(bookID)
		}
		defaultComicIndexCache.purgeBook(bookID)
	}
	if e.pdf != nil {
		e.pdf.purgeBook(bookID)
	}
	if e.cache == nil {
		return nil
	}
	return e.cache.PurgeBook(bookID)
}

func (e *Engine) PurgeBooks(bookIDs []string) error {
	if e == nil || len(bookIDs) == 0 {
		return nil
	}
	for _, id := range bookIDs {
		e.mobiText.purge(id)
		e.mobiResources.purge(id)
		e.epubResources.purge(id)
		e.epubPackages.purge(id)
		e.searchBlocks.purge(id)
		e.searchIndexes.purge(id)
		e.searchSummaries.purge(id)
		e.validatedCache.purge(id)
		e.hot.purge(id)
		if id != "" {
			if e.comicIndex != nil {
				e.comicIndex.purgeBook(id)
			}
			defaultComicIndexCache.purgeBook(id)
		}
		if e.pdf != nil {
			e.pdf.purgeBook(id)
		}
	}
	if e.libIndex != nil {
		e.libIndex.PurgeBooks(bookIDs)
	}
	if e.cache == nil {
		return nil
	}
	return e.cache.PurgeBooks(bookIDs)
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
	return resourceETagForTag(bookVersionTagWithOptionalInfo(book.ContentHash, info), relPath)
}

func PDFImageETag(book *models.Book, info os.FileInfo, pageIndex, requestedWidth int) string {
	tag := bookVersionTagWithOptionalInfo(book.ContentHash, info)
	return pdfImageETagForTag(tag, pageIndex, quantizePDFWidth(requestedWidth))
}

func PDFTextETag(book *models.Book, info os.FileInfo, pageIndex int) string {
	return pdfTextETagForTag(bookVersionTagWithOptionalInfo(book.ContentHash, info), pageIndex)
}

func bookVersionTagWithOptionalInfo(contentHash string, info os.FileInfo) string {
	if strings.TrimSpace(contentHash) != "" {
		return BookVersionTag(contentHash, 0, time.Time{})
	}
	return BookVersionTag("", info.Size(), info.ModTime())
}

// BookCacheKeyForHash returns the cache key without opening the book file when ContentHash is known.
func BookCacheKeyForHash(book *models.Book) (string, bool) {
	if book == nil || strings.TrimSpace(book.ContentHash) == "" {
		return "", false
	}
	return bookCacheKey(book.ID, book.ContentHash, 0, time.Time{}), true
}

func isNonEmptyJSONString(raw json.RawMessage) bool {
	trimmed := bytes.TrimSpace(raw)
	return len(trimmed) > 2 && trimmed[0] == '"' && trimmed[len(trimmed)-1] == '"'
}

func isValidManifestHeader(data []byte, bookID, contentHash, format string) (title, author string, ok bool) {
	if bytes.Equal(bytes.TrimSpace(data), []byte("null")) {
		return "", "", false
	}
	var head struct {
		BookID      string            `json:"book_id"`
		ContentHash string            `json:"content_hash"`
		Format      string            `json:"format"`
		Title       string            `json:"title"`
		Author      string            `json:"author"`
		Sections    []json.RawMessage `json:"sections"`
	}
	if json.Unmarshal(data, &head) != nil {
		return "", "", false
	}
	if head.BookID != bookID || head.ContentHash != contentHash || head.Format != format || len(head.Sections) == 0 {
		return "", "", false
	}
	return head.Title, head.Author, true
}

func validateCachedSectionJSON(data []byte, sectionIndex int) (legacy *RenderedSection, ok bool) {
	if bytes.Equal(bytes.TrimSpace(data), []byte("null")) {
		return nil, false
	}
	head := struct {
		Index      int             `json:"index"`
		BlockCount int             `json:"block_count"`
		CharCount  int             `json:"char_count"`
		HTML       json.RawMessage `json:"html"`
		Section    json.RawMessage `json:"section"`
	}{
		Index:      -1,
		BlockCount: -1,
	}
	if json.Unmarshal(data, &head) != nil {
		return nil, false
	}
	if len(head.Section) > 0 && !bytes.Equal(bytes.TrimSpace(head.Section), []byte("null")) {
		sec := RenderedSection{Index: -1, BlockCount: -1}
		if json.Unmarshal(head.Section, &sec) != nil {
			return nil, false
		}
		if sec.Index == sectionIndex && sec.BlockCount >= 0 &&
			(sec.HTML != "" || sec.BlockCount == 0 && sec.CharCount == 0) {
			return &sec, true
		}
		return nil, false
	}
	if head.Index == sectionIndex && head.BlockCount >= 0 &&
		(isNonEmptyJSONString(head.HTML) || head.BlockCount == 0 && head.CharCount == 0) {
		return nil, true
	}
	return nil, false
}

func isValidPDFTextJSON(data []byte, pageIndex int) bool {
	if bytes.Equal(bytes.TrimSpace(data), []byte("null")) {
		return false
	}
	head := struct {
		Page   int             `json:"page"`
		Width  float64         `json:"width"`
		Height float64         `json:"height"`
		Spans  json.RawMessage `json:"spans"`
	}{Page: -1}
	if json.Unmarshal(data, &head) != nil {
		return false
	}
	spans := bytes.TrimSpace(head.Spans)
	return head.Page == pageIndex && len(spans) > 0 && spans[0] == '[' &&
		isValidPDFDim(head.Width) && isValidPDFDim(head.Height)
}

func (e *Engine) GetManifest(book *models.Book, file *os.File) (*BookManifest, error) {
	return e.GetManifestContext(context.Background(), book, file)
}

func (e *Engine) readCachedManifestJSON(cacheKey, bookID, contentHash, format, wantTitle, wantAuthor string) ([]byte, bool) {
	if raw, _, meta, hit := e.hot.getWithMeta(cacheKey, "manifest.json"); hit {
		if meta != nil && meta.bookID == bookID && meta.contentHash == contentHash && meta.format == format {
			if meta.title == wantTitle && meta.author == wantAuthor {
				return raw, true
			}
			var manifest BookManifest
			if json.Unmarshal(raw, &manifest) == nil {
				manifest.Title = wantTitle
				manifest.Author = wantAuthor
				if patched, err := encodeCacheJSON(&manifest); err == nil {
					e.hot.putWithMeta(bookID, cacheKey, "manifest.json", "", patched, &hotManifestMeta{
						bookID:      bookID,
						contentHash: contentHash,
						format:      format,
						title:       wantTitle,
						author:      wantAuthor,
					})
					return patched, true
				}
			}
		} else if matchedTitle, matchedAuthor, valid := isValidManifestHeader(raw, bookID, contentHash, format); valid {
			if matchedTitle == wantTitle && matchedAuthor == wantAuthor {
				e.hot.putWithMeta(bookID, cacheKey, "manifest.json", "", raw, &hotManifestMeta{
					bookID:      bookID,
					contentHash: contentHash,
					format:      format,
					title:       matchedTitle,
					author:      matchedAuthor,
				})
				return raw, true
			}
			var manifest BookManifest
			if json.Unmarshal(raw, &manifest) == nil {
				manifest.Title = wantTitle
				manifest.Author = wantAuthor
				if patched, err := encodeCacheJSON(&manifest); err == nil {
					e.hot.putWithMeta(bookID, cacheKey, "manifest.json", "", patched, &hotManifestMeta{
						bookID:      bookID,
						contentHash: contentHash,
						format:      format,
						title:       wantTitle,
						author:      wantAuthor,
					})
					return patched, true
				}
			}
		}
	}
	var (
		matchedTitle, matchedAuthor string
		valid                       bool
		cacheHit                    bool
	)
	raw, info, ok := e.cache.readEntryWithInfo(cacheKey, "manifest.json", true, func(data []byte, info os.FileInfo) bool {
		if entry, hit := e.validatedCache.get(cacheKey, "manifest.json", info); hit &&
			entry.kind == validatedKindManifest &&
			entry.bookID == bookID &&
			entry.contentHash == contentHash &&
			entry.format == format {
			matchedTitle = entry.title
			matchedAuthor = entry.author
			valid = true
			cacheHit = true
			return true
		}
		matchedTitle, matchedAuthor, valid = isValidManifestHeader(data, bookID, contentHash, format)
		return valid
	})
	if !ok {
		return nil, false
	}
	if !cacheHit || info != nil {
		e.validatedCache.put(validatedCacheEntry{
			key:         searchBlocksKey{cacheKey: cacheKey, filename: "manifest.json"},
			bookID:      bookID,
			info:        info,
			kind:        validatedKindManifest,
			contentHash: contentHash,
			format:      format,
			title:       matchedTitle,
			author:      matchedAuthor,
		})
	}
	if matchedTitle == wantTitle && matchedAuthor == wantAuthor {
		e.hot.putWithMeta(bookID, cacheKey, "manifest.json", "", raw, &hotManifestMeta{
			bookID:      bookID,
			contentHash: contentHash,
			format:      format,
			title:       matchedTitle,
			author:      matchedAuthor,
		})
		return raw, true
	}
	var manifest BookManifest
	if json.Unmarshal(raw, &manifest) != nil {
		return nil, false
	}
	manifest.Title = wantTitle
	manifest.Author = wantAuthor
	patched, err := encodeCacheJSON(&manifest)
	if err != nil {
		return nil, false
	}
	e.hot.putWithMeta(bookID, cacheKey, "manifest.json", "", patched, &hotManifestMeta{
		bookID:      bookID,
		contentHash: contentHash,
		format:      format,
		title:       wantTitle,
		author:      wantAuthor,
	})
	return patched, true
}

// GetManifestJSON serves cached manifest JSON directly without unmarshaling or HTML-escaping.
// openFile may be nil-safe only when book.ContentHash is non-empty and the entry is cached.
func (e *Engine) GetManifestJSON(
	ctx context.Context, book *models.Book, openFile func() (*os.File, error),
) ([]byte, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	format := strings.ToLower(strings.TrimSpace(book.Format))
	if cacheKey, hasHash := BookCacheKeyForHash(book); hasHash {
		if raw, ok := e.readCachedManifestJSON(cacheKey, book.ID, book.ContentHash, format, book.Title, book.Author); ok {
			return raw, nil
		}
		raw, _, _, err := e.manifestRawSF.DoContext(ctx, cacheKey, 0, func(workCtx context.Context) ([]byte, error) {
			if err := workCtx.Err(); err != nil {
				return nil, err
			}
			if raw, ok := e.readCachedManifestJSON(cacheKey, book.ID, book.ContentHash, format, book.Title, book.Author); ok {
				return raw, nil
			}
			file, err := openFile()
			if err != nil {
				return nil, err
			}
			defer file.Close()
			manifest, err := e.buildAndCacheManifest(workCtx, book, file, cacheKey, format)
			if err != nil {
				return nil, err
			}
			out := *manifest
			out.Title = book.Title
			out.Author = book.Author
			return encodeCacheJSON(&out)
		})
		return raw, err
	}

	// Open once to stat for the cache key, then close before singleflight so the worker owns its handle.
	probe, err := openFile()
	if err != nil {
		return nil, err
	}
	info, statErr := probe.Stat()
	_ = probe.Close()
	if statErr != nil {
		return nil, statErr
	}
	cacheKey := bookCacheKey(book.ID, book.ContentHash, info.Size(), info.ModTime())
	manifest, err := e.getManifestWithOpener(ctx, book, cacheKey, format, openFile)
	if err != nil {
		return nil, err
	}
	out := *manifest
	out.Title = book.Title
	out.Author = book.Author
	return encodeCacheJSON(&out)
}

func (e *Engine) buildAndCacheManifest(
	workCtx context.Context, book *models.Book, file *os.File, cacheKey, format string,
) (*BookManifest, error) {
	info, err := file.Stat()
	if err != nil {
		return nil, err
	}
	var manifest *BookManifest
	switch format {
	case "epub":
		eb, pkgCache, err := openEPUBBookWithCache(file, info.Size(), cacheKey, book.ID, info)
		if err != nil {
			return nil, err
		}
		e.epubPackages.put(pkgCache)
		e.epubResources.put(pkgCache.index)
		manifest = eb.buildManifest(book.ID, book.ContentHash, book.Title, book.Author)
	case "mobi", "azw3":
		mb, err := openMOBIContainer(file, info.Size())
		if err != nil {
			return nil, err
		}
		mb.mobiSections, err = e.mobiText.loadWithCache(e.cache, cacheKey, book, info, mb.decodeSections)
		if err != nil {
			return nil, err
		}
		manifest = mb.buildManifest(book.ID, book.ContentHash, format, book.Title, book.Author)
	case "cbz":
		comicCache := e.comicIndex
		if comicCache == nil {
			comicCache = defaultComicIndexCache
		}
		manifest, err = comicCache.buildManifest(workCtx, book, file, info)
		if err != nil {
			return nil, err
		}
		// Keep package-level ComicPageImage warm when callers bypass Engine.
		if comicCache != defaultComicIndexCache && workCtx.Err() == nil {
			if idx := comicCache.get(info); idx != nil {
				defaultComicIndexCache.mu.Lock()
				defaultComicIndexCache.putLocked(idx, book.ID)
				defaultComicIndexCache.mu.Unlock()
			}
		}
	case "pdf":
		manifest, err = e.pdf.buildManifest(workCtx, file, info.Size(), book.ID, book.ContentHash, book.Title, book.Author)
		if err != nil {
			return nil, err
		}
	default:
		return nil, ErrUnsupportedFormat
	}
	if encoded, encErr := encodeCacheJSON(manifest); encErr == nil {
		_ = e.cache.WriteBytes(cacheKey, "manifest.json", encoded)
		e.hot.putWithMeta(book.ID, cacheKey, "manifest.json", "", encoded, &hotManifestMeta{
			bookID:      manifest.BookID,
			contentHash: manifest.ContentHash,
			format:      manifest.Format,
			title:       manifest.Title,
			author:      manifest.Author,
		})
	}
	return manifest, nil
}

// GetManifestWithOpener returns the manifest using openFile inside singleflight so the worker
// owns and closes its own *os.File even if an earlier waiter cancels its context.
func (e *Engine) GetManifestWithOpener(
	ctx context.Context,
	book *models.Book,
	info os.FileInfo,
	openFile func() (*os.File, error),
) (*BookManifest, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	var cacheKey string
	if key, hasHash := BookCacheKeyForHash(book); hasHash {
		cacheKey = key
	} else {
		if info == nil {
			probe, err := openFile()
			if err != nil {
				return nil, err
			}
			st, statErr := probe.Stat()
			_ = probe.Close()
			if statErr != nil {
				return nil, statErr
			}
			info = st
		}
		cacheKey = bookCacheKey(book.ID, book.ContentHash, info.Size(), info.ModTime())
	}
	format := strings.ToLower(strings.TrimSpace(book.Format))
	return e.getManifestWithOpener(ctx, book, cacheKey, format, openFile)
}

func (e *Engine) getManifestWithOpener(
	ctx context.Context,
	book *models.Book,
	cacheKey, format string,
	openFile func() (*os.File, error),
) (*BookManifest, error) {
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
		file, err := openFile()
		if err != nil {
			return nil, err
		}
		defer file.Close()
		return e.buildAndCacheManifest(workCtx, book, file, cacheKey, format)
	})
	return manifest, err
}

func (e *Engine) GetManifestContext(ctx context.Context, book *models.Book, file *os.File) (*BookManifest, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	cacheKey, _, err := e.cacheKeyForBook(book, file)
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

	var (
		mu       sync.Mutex
		canceled bool
		active   bool
		done     = make(chan struct{})
	)
	manifest, _, completed, err := e.manifestSF.DoContext(ctx, cacheKey, 0, func(workCtx context.Context) (*BookManifest, error) {
		mu.Lock()
		if canceled {
			mu.Unlock()
			return nil, context.Canceled
		}
		active = true
		mu.Unlock()
		defer close(done)
		if err := workCtx.Err(); err != nil {
			return nil, err
		}
		if cached := readManifest(); cached != nil {
			return cached, nil
		}
		return e.buildAndCacheManifest(workCtx, book, file, cacheKey, format)
	})
	if !completed {
		mu.Lock()
		canceled = true
		wait := active
		mu.Unlock()
		if wait {
			<-done
		}
	}
	return manifest, err
}

func (e *Engine) readCachedSectionJSON(cacheKey, bookID string, sectionIndex int) ([]byte, bool) {
	cacheFile := sectionCacheFilename(sectionIndex)
	if raw, _, hit := e.hot.get(cacheKey, cacheFile); hit {
		return raw, true
	}
	var legacy *RenderedSection
	var cacheHit bool
	raw, info, ok := e.cache.readEntryWithInfo(cacheKey, cacheFile, true, func(data []byte, info os.FileInfo) bool {
		if entry, hit := e.validatedCache.get(cacheKey, cacheFile, info); hit &&
			entry.kind == validatedKindSection &&
			entry.bookID == bookID &&
			entry.sectionIndex == sectionIndex {
			legacy = nil
			cacheHit = true
			return true
		}
		var valid bool
		legacy, valid = validateCachedSectionJSON(data, sectionIndex)
		return valid
	})
	if !ok {
		return nil, false
	}
	if legacy == nil && (!cacheHit || info != nil) {
		e.validatedCache.put(validatedCacheEntry{
			key:          searchBlocksKey{cacheKey: cacheKey, filename: cacheFile},
			bookID:       bookID,
			info:         info,
			kind:         validatedKindSection,
			sectionIndex: sectionIndex,
		})
	}
	if legacy != nil {
		encoded, err := encodeCacheJSON(legacy)
		if err != nil {
			return nil, false
		}
		e.hot.put(bookID, cacheKey, cacheFile, "", encoded)
		return encoded, true
	}
	e.hot.put(bookID, cacheKey, cacheFile, "", raw)
	return raw, true
}

func (e *Engine) renderAndCacheSection(book *models.Book, file *os.File, cacheKey string, sectionIndex int) (*SectionCachePayload, []byte, error) {
	info, err := file.Stat()
	if err != nil {
		return nil, nil, err
	}
	format := strings.ToLower(strings.TrimSpace(book.Format))
	versionTag := cacheVersionTag(cacheKey)
	var payload *SectionCachePayload
	switch format {
	case "epub":
		var eb *epubBook
		if pkgCache := e.epubPackages.get(cacheKey, info); pkgCache != nil {
			eb = pkgCache.asEPUBBook(file, info.Size())
		} else {
			var pkgCache *epubPackageCache
			eb, pkgCache, err = openEPUBBookWithCache(file, info.Size(), cacheKey, book.ID, info)
			if err != nil {
				return nil, nil, err
			}
			e.epubPackages.put(pkgCache)
			e.epubResources.put(pkgCache.index)
		}
		payload, err = eb.renderSection(book.ID, versionTag, sectionIndex, &e.epubStyles)
		if err != nil {
			return nil, nil, err
		}
	case "mobi", "azw3":
		sections, err := e.mobiText.readWithCache(e.cache, cacheKey, book, file, info)
		if err != nil {
			return nil, nil, err
		}
		payload, err = sections.renderSection(book.ID, versionTag, sectionIndex)
		if err != nil {
			return nil, nil, err
		}
	default:
		return nil, nil, ErrUnsupportedFormat
	}

	sectionJSON, err := encodeCacheJSON(&payload.Section)
	if err == nil {
		cacheFile := sectionCacheFilename(sectionIndex)
		_ = e.cache.WriteBytes(cacheKey, cacheFile, sectionJSON)
		e.hot.put(book.ID, cacheKey, cacheFile, "", sectionJSON)
	}
	_ = e.cache.WriteJSON(cacheKey, sectionSearchCacheFilename(sectionIndex), payload.Blocks)
	return payload, sectionJSON, err
}

// GetSectionJSON returns pre-serialized unescaped JSON for a rendered section.
func (e *Engine) GetSectionJSON(book *models.Book, openFile func() (*os.File, error), sectionIndex int) ([]byte, error) {
	if sectionIndex < 0 {
		return nil, ErrSectionNotFound
	}
	if cacheKey, hasHash := BookCacheKeyForHash(book); hasHash {
		if raw, ok := e.readCachedSectionJSON(cacheKey, book.ID, sectionIndex); ok {
			return raw, nil
		}
		sfKey := fmt.Sprintf("%s:%d", cacheKey, sectionIndex)
		return e.sectionRawSF.Do(sfKey, func() ([]byte, error) {
			if raw, ok := e.readCachedSectionJSON(cacheKey, book.ID, sectionIndex); ok {
				return raw, nil
			}
			file, err := openFile()
			if err != nil {
				return nil, err
			}
			defer file.Close()
			_, raw, err := e.renderAndCacheSection(book, file, cacheKey, sectionIndex)
			return raw, err
		})
	}

	file, err := openFile()
	if err != nil {
		return nil, err
	}
	defer file.Close()
	cacheKey, _, err := e.cacheKeyForBook(book, file)
	if err != nil {
		return nil, err
	}
	if raw, ok := e.readCachedSectionJSON(cacheKey, book.ID, sectionIndex); ok {
		return raw, nil
	}
	sfKey := fmt.Sprintf("%s:%d", cacheKey, sectionIndex)
	return e.sectionRawSF.Do(sfKey, func() ([]byte, error) {
		if raw, ok := e.readCachedSectionJSON(cacheKey, book.ID, sectionIndex); ok {
			return raw, nil
		}
		_, raw, err := e.renderAndCacheSection(book, file, cacheKey, sectionIndex)
		return raw, err
	})
}

func (e *Engine) GetSection(book *models.Book, file *os.File, sectionIndex int) (*RenderedSection, error) {
	if sectionIndex < 0 {
		return nil, ErrSectionNotFound
	}
	cacheKey, _, err := e.cacheKeyForBook(book, file)
	if err != nil {
		return nil, err
	}
	cacheFile := sectionCacheFilename(sectionIndex)
	readSection := func() *RenderedSection {
		var result *RenderedSection
		_, ok := e.cache.readEntry(cacheKey, cacheFile, true, func(data []byte) bool {
			if bytes.Equal(bytes.TrimSpace(data), []byte("null")) {
				return false
			}
			var combined struct {
				RenderedSection
				Section *RenderedSection `json:"section"`
			}
			combined.Index = -1
			combined.BlockCount = -1
			if json.Unmarshal(data, &combined) != nil {
				return false
			}
			if combined.Section != nil {
				sec := combined.Section
				// Distinguish omitted index (invalid) from explicit 0 in legacy cache payloads.
				var rawLegacy struct {
					Section struct {
						Index *int `json:"index"`
					} `json:"section"`
				}
				if json.Unmarshal(data, &rawLegacy) != nil || rawLegacy.Section.Index == nil {
					return false
				}
				if sec.Index == sectionIndex && sec.BlockCount >= 0 &&
					(sec.HTML != "" || sec.BlockCount == 0 && sec.CharCount == 0) {
					result = sec
					return true
				}
				return false
			}
			if combined.Index == sectionIndex && combined.BlockCount >= 0 &&
				(combined.HTML != "" || combined.BlockCount == 0 && combined.CharCount == 0) {
				sec := combined.RenderedSection
				result = &sec
				return true
			}
			return false
		})
		if !ok {
			return nil
		}
		return result
	}
	if section := readSection(); section != nil {
		return section, nil
	}

	sfKey := fmt.Sprintf("%s:%d", cacheKey, sectionIndex)
	section, err := e.sectionSF.Do(sfKey, func() (*RenderedSection, error) {
		if section := readSection(); section != nil {
			return section, nil
		}
		payload, _, err := e.renderAndCacheSection(book, file, cacheKey, sectionIndex)
		if err != nil {
			return nil, err
		}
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
	return e.getResourceWithFile(book, file, cacheKey, info, relPath)
}

// GetResourceWithOpener serves hot-cached book resources without opening the
// underlying archive file, and coalesces concurrent misses via singleflight.
func (e *Engine) GetResourceWithOpener(
	ctx context.Context,
	book *models.Book,
	openFile func() (*os.File, error),
	relPath string,
) (*ResourceData, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	normPath := cleanZipPath(relPath)
	hotResKey := "res:" + normPath
	if cacheKey, hasHash := BookCacheKeyForHash(book); hasHash {
		if data, ct, hit := e.hot.get(cacheKey, hotResKey); hit {
			return &ResourceData{
				Data:        data,
				ContentType: ct,
				ETag:        resourceETagForTag(cacheVersionTag(cacheKey), normPath),
			}, nil
		}
		sfKey := cacheKey + ":" + hotResKey
		res, _, _, err := e.resSF.DoContext(ctx, sfKey, 0, func(workCtx context.Context) (*ResourceData, error) {
			if err := workCtx.Err(); err != nil {
				return nil, err
			}
			if data, ct, hit := e.hot.get(cacheKey, hotResKey); hit {
				return &ResourceData{
					Data:        data,
					ContentType: ct,
					ETag:        resourceETagForTag(cacheVersionTag(cacheKey), normPath),
				}, nil
			}
			file, err := openFile()
			if err != nil {
				return nil, err
			}
			defer file.Close()
			info, err := file.Stat()
			if err != nil {
				return nil, err
			}
			return e.getResourceWithFile(book, file, cacheKey, info, relPath)
		})
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		return res, err
	}

	file, err := openFile()
	if err != nil {
		return nil, err
	}
	defer file.Close()
	return e.GetResource(book, file, relPath)
}

func (e *Engine) getResourceWithFile(
	book *models.Book,
	file *os.File,
	cacheKey string,
	info os.FileInfo,
	relPath string,
) (*ResourceData, error) {
	normPath := cleanZipPath(relPath)
	hotResKey := "res:" + normPath
	if data, ct, hit := e.hot.get(cacheKey, hotResKey); hit {
		return &ResourceData{
			Data:        data,
			ContentType: ct,
			ETag:        resourceETagForTag(cacheVersionTag(cacheKey), normPath),
		}, nil
	}
	format := strings.ToLower(strings.TrimSpace(book.Format))
	var (
		res *ResourceData
		err error
	)
	switch format {
	case "epub":
		cached, loadErr := e.epubResources.getOrLoad(cacheKey, book.ID, info, func() (*epubResourceIndex, error) {
			bound := &epubBoundReaderAt{r: file}
			defer func() { bound.r = nil }()
			archive, zr, openErr := openEPUBArchiveWithZip(bound, info.Size())
			if openErr != nil {
				return nil, openErr
			}
			if openErr := e.validateResourcePackage(archive); openErr != nil {
				return nil, openErr
			}
			return buildEPUBResourceIndexWithBound(cacheKey, book.ID, info, zr, bound, epubEagerDataOffsetLimit), nil
		})
		if loadErr != nil {
			return nil, loadErr
		}
		var handled bool
		res, handled, err = cached.readEntry(file, relPath)
		if handled {
			if err != nil {
				return nil, err
			}
			break
		}
		archive, _, openErr := openEPUBArchiveWithZip(file, info.Size())
		if openErr != nil {
			return nil, openErr
		}
		if openErr := e.validateResourcePackage(archive); openErr != nil {
			return nil, openErr
		}
		res, err = archive.readResource(relPath)
		if err != nil {
			return nil, err
		}
	case "mobi", "azw3":
		res, err = e.readMOBIResourceCached(book.ID, cacheKey, file, info, relPath)
		if err != nil {
			return nil, err
		}
	default:
		return nil, ErrResourceNotFound
	}
	res.ETag = resourceETagForTag(cacheVersionTag(cacheKey), normPath)
	e.hot.put(book.ID, cacheKey, hotResKey, res.ContentType, res.Data)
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
	if s.Info != nil {
		info, statErr := file.Stat()
		if statErr == nil && (!os.SameFile(s.Info, info) || s.Info.Size() != info.Size() ||
			!s.Info.ModTime().Equal(info.ModTime())) {
			statErr = fmt.Errorf("PDF source changed before rendering")
		}
		if statErr != nil {
			_ = file.Close()
			return nil, statErr
		}
	}
	return file, nil
}

func (s PDFPageSource) openVerifiedInfo(ctx context.Context) (*os.File, os.FileInfo, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, nil, err
	}
	file, err := s.Open()
	if err != nil {
		return nil, nil, err
	}
	info, statErr := file.Stat()
	if statErr == nil && s.Info != nil && (!os.SameFile(s.Info, info) || s.Info.Size() != info.Size() ||
		!s.Info.ModTime().Equal(info.ModTime())) {
		statErr = fmt.Errorf("PDF source changed before rendering")
	}
	if statErr != nil {
		_ = file.Close()
		return nil, nil, statErr
	}
	return file, info, nil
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
	var size int64
	var cacheKey string
	if key, hasHash := BookCacheKeyForHash(book); hasHash {
		cacheKey = key
	} else {
		if source.Info == nil {
			return nil, "", fmt.Errorf("missing PDF file metadata")
		}
		size = source.Info.Size()
		cacheKey = bookCacheKey(book.ID, book.ContentHash, size, source.Info.ModTime())
	}
	w := quantizePDFWidth(requestedWidth)
	cacheFile := fmt.Sprintf("pdf-p%d-w%d.png", pageIndex, w)
	etag := pdfImageETagForTag(cacheVersionTag(cacheKey), pageIndex, w)

	readImage := func() ([]byte, bool) {
		if raw, _, hit := e.hot.get(cacheKey, cacheFile); hit {
			return raw, true
		}
		var cacheHit bool
		raw, info, ok := e.cache.readEntryWithInfo(cacheKey, cacheFile, true, func(data []byte, info os.FileInfo) bool {
			if entry, hit := e.validatedCache.get(cacheKey, cacheFile, info); hit &&
				entry.kind == validatedKindPDFImage &&
				entry.bookID == book.ID &&
				entry.sectionIndex == pageIndex {
				cacheHit = true
				return true
			}
			return validCachedPageImage(data)
		})
		if ok {
			if !cacheHit || info != nil {
				e.validatedCache.put(validatedCacheEntry{
					key:          searchBlocksKey{cacheKey: cacheKey, filename: cacheFile},
					bookID:       book.ID,
					info:         info,
					kind:         validatedKindPDFImage,
					sectionIndex: pageIndex,
				})
			}
			e.hot.put(book.ID, cacheKey, cacheFile, "", raw)
		}
		return raw, ok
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
		fileSize := size
		if source.Info != nil {
			fileSize = source.Info.Size()
		} else if info, statErr := file.Stat(); statErr == nil {
			fileSize = info.Size()
		} else {
			return nil, statErr
		}
		imgBytes, err := e.pdf.renderPageImage(withPDFBookID(workCtx, book.ID), file, fileSize, pageIndex, w)
		if err != nil {
			return nil, err
		}
		if err := workCtx.Err(); err != nil {
			return nil, err
		}
		_ = e.cache.WriteBytes(cacheKey, cacheFile, imgBytes)
		e.hot.put(book.ID, cacheKey, cacheFile, "", imgBytes)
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

// GetComicPageImage serves a CBZ page through the L1 hot cache, L2 disk cache
// (with validatedCache memo), and singleflight-coalesced per-Engine comic index.
func (e *Engine) GetComicPageImage(
	ctx context.Context, book *models.Book, source PDFPageSource, pageIndex int,
) ([]byte, string, string, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, "", "", err
	}
	if strings.ToLower(strings.TrimSpace(book.Format)) != "cbz" {
		return nil, "", "", ErrUnsupportedFormat
	}
	if pageIndex < 0 {
		return nil, "", "", ErrPageNotFound
	}
	var cacheKey string
	if key, hasHash := BookCacheKeyForHash(book); hasHash {
		cacheKey = key
	} else {
		if source.Info == nil {
			return nil, "", "", fmt.Errorf("missing CBZ file metadata")
		}
		cacheKey = bookCacheKey(book.ID, book.ContentHash, source.Info.Size(), source.Info.ModTime())
	}
	cacheFile := cbzPageCacheFilename(pageIndex, 0, "img")
	etag := resourceETagForTag(cacheVersionTag(cacheKey), "cbz/"+strconv.Itoa(pageIndex))

	readImage := func() ([]byte, string, bool) {
		if raw, ct, hit := e.hot.get(cacheKey, cacheFile); hit && ct != "" {
			return raw, ct, true
		}
		var (
			mime     string
			cacheHit bool
		)
		raw, info, ok := e.cache.readEntryWithInfo(cacheKey, cacheFile, true, func(data []byte, info os.FileInfo) bool {
			if entry, hit := e.validatedCache.get(cacheKey, cacheFile, info); hit &&
				entry.kind == validatedKindCBZImage &&
				entry.bookID == book.ID &&
				entry.sectionIndex == pageIndex &&
				entry.format != "" {
				mime = entry.format
				cacheHit = true
				return true
			}
			var valid bool
			mime, valid = validCachedComicPageImage(data)
			return valid
		})
		if !ok {
			return nil, "", false
		}
		if !cacheHit || info != nil {
			e.validatedCache.put(validatedCacheEntry{
				key:          searchBlocksKey{cacheKey: cacheKey, filename: cacheFile},
				bookID:       book.ID,
				info:         info,
				kind:         validatedKindCBZImage,
				sectionIndex: pageIndex,
				format:       mime,
			})
		}
		e.hot.put(book.ID, cacheKey, cacheFile, mime, raw)
		return raw, mime, true
	}

	if cached, mime, ok := readImage(); ok {
		if err := ctx.Err(); err != nil {
			return nil, "", "", err
		}
		return cached, mime, etag, nil
	}
	if err := ctx.Err(); err != nil {
		return nil, "", "", err
	}

	comicCache := e.comicIndex
	if comicCache == nil {
		comicCache = defaultComicIndexCache
	}
	sfKey := fmt.Sprintf("%s:cbz:%d", cacheKey, pageIndex)
	res, _, _, err := e.cbzImgSF.DoContext(ctx, sfKey, 0, func(workCtx context.Context) (comicPageResult, error) {
		if err := workCtx.Err(); err != nil {
			return comicPageResult{}, err
		}
		if cached, mime, ok := readImage(); ok {
			return comicPageResult{data: cached, contentType: mime}, nil
		}
		data, mime, err := comicCache.pageImageForBook(workCtx, book.ID, source, pageIndex)
		if err != nil {
			return comicPageResult{}, err
		}
		if err := workCtx.Err(); err != nil {
			return comicPageResult{}, err
		}
		_ = e.cache.WriteBytes(cacheKey, cacheFile, data)
		e.hot.put(book.ID, cacheKey, cacheFile, mime, data)
		return comicPageResult{data: data, contentType: mime}, nil
	})
	if err := ctx.Err(); err != nil {
		return nil, "", "", err
	}
	if err != nil {
		return nil, "", "", err
	}
	return res.data, res.contentType, etag, nil
}

// PreparePDFUpload ensures manifest.json is cached and optionally renders page 0
// cover in the same PDFium OpenDocument session to avoid opening the PDF twice.
func (e *Engine) PreparePDFUpload(
	ctx context.Context, book *models.Book, file *os.File, needCover bool,
) (*BookManifest, []byte, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, nil, err
	}
	cacheKey, info, err := e.cacheKeyForBook(book, file)
	if err != nil {
		return nil, nil, err
	}
	var cached BookManifest
	if e.cache.readJSON(cacheKey, "manifest.json", &cached, true, func() bool {
		return cached.BookID == book.ID && cached.ContentHash == book.ContentHash &&
			cached.Format == "pdf" && len(cached.Sections) > 0
	}) {
		cached.Title = book.Title
		cached.Author = book.Author
		if !needCover {
			return &cached, nil, nil
		}
		cover, coverErr := e.RenderPDFCover(withPDFBookID(ctx, book.ID), file, info.Size())
		return &cached, cover, coverErr
	}
	if !needCover {
		manifest, err := e.GetManifestContext(ctx, book, file)
		return manifest, nil, err
	}
	manifest, cover, coverErr := e.pdf.buildManifestAndCover(
		ctx, file, info.Size(), book.ID, book.ContentHash, book.Title, book.Author,
	)
	if manifest == nil {
		return nil, nil, coverErr
	}
	if encoded, encErr := encodeCacheJSON(manifest); encErr == nil {
		_ = e.cache.WriteBytes(cacheKey, "manifest.json", encoded)
		e.hot.putWithMeta(book.ID, cacheKey, "manifest.json", "", encoded, &hotManifestMeta{
			bookID:      manifest.BookID,
			contentHash: manifest.ContentHash,
			format:      manifest.Format,
			title:       manifest.Title,
			author:      manifest.Author,
		})
	}
	return manifest, cover, coverErr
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

// GetPDFPageTextJSON serves cached PDF text-layer JSON directly without re-marshaling.
func (e *Engine) GetPDFPageTextJSON(
	ctx context.Context, book *models.Book, source PDFPageSource, pageIndex int,
) ([]byte, string, error) {
	if strings.EqualFold(strings.TrimSpace(book.Format), "cbz") {
		text, tag, err := e.GetPDFPageText(ctx, book, source, pageIndex)
		if err != nil {
			return nil, "", err
		}
		raw, err := json.Marshal(text)
		return raw, tag, err
	}
	if err := ctx.Err(); err != nil {
		return nil, "", err
	}
	if strings.ToLower(strings.TrimSpace(book.Format)) != "pdf" {
		return nil, "", ErrUnsupportedFormat
	}
	if pageIndex < 0 {
		return nil, "", ErrPageNotFound
	}
	var size int64
	var cacheKey string
	if key, hasHash := BookCacheKeyForHash(book); hasHash {
		cacheKey = key
	} else {
		if source.Info == nil {
			return nil, "", fmt.Errorf("missing PDF file metadata")
		}
		size = source.Info.Size()
		cacheKey = bookCacheKey(book.ID, book.ContentHash, size, source.Info.ModTime())
	}
	cacheFile := pdfTextCacheFilename(pageIndex)
	etag := pdfTextETagForTag(cacheVersionTag(cacheKey), pageIndex)

	readRaw := func() ([]byte, bool) {
		if raw, _, hit := e.hot.get(cacheKey, cacheFile); hit {
			return raw, true
		}
		var cacheHit bool
		raw, info, ok := e.cache.readEntryWithInfo(cacheKey, cacheFile, true, func(data []byte, info os.FileInfo) bool {
			if entry, hit := e.validatedCache.get(cacheKey, cacheFile, info); hit &&
				entry.kind == validatedKindPDFText &&
				entry.bookID == book.ID &&
				entry.sectionIndex == pageIndex {
				cacheHit = true
				return true
			}
			return isValidPDFTextJSON(data, pageIndex)
		})
		if ok {
			if !cacheHit || info != nil {
				e.validatedCache.put(validatedCacheEntry{
					key:          searchBlocksKey{cacheKey: cacheKey, filename: cacheFile},
					bookID:       book.ID,
					info:         info,
					kind:         validatedKindPDFText,
					sectionIndex: pageIndex,
				})
			}
			e.hot.put(book.ID, cacheKey, cacheFile, "", raw)
		}
		return raw, ok
	}
	if raw, ok := readRaw(); ok {
		if err := ctx.Err(); err != nil {
			return nil, "", err
		}
		return raw, etag, nil
	}
	if err := ctx.Err(); err != nil {
		return nil, "", err
	}

	sfKey := fmt.Sprintf("%s:text:%d", cacheKey, pageIndex)
	raw, _, _, err := e.pdfTextRawSF.DoContext(ctx, sfKey, 0, func(workCtx context.Context) ([]byte, error) {
		if err := workCtx.Err(); err != nil {
			return nil, err
		}
		if raw, ok := readRaw(); ok {
			return raw, nil
		}
		file, err := source.openVerified(workCtx)
		if err != nil {
			return nil, err
		}
		defer file.Close()
		fileSize := size
		if source.Info != nil {
			fileSize = source.Info.Size()
		} else if info, statErr := file.Stat(); statErr == nil {
			fileSize = info.Size()
		} else {
			return nil, statErr
		}
		extracted, err := e.pdf.extractPageText(withPDFBookID(workCtx, book.ID), file, fileSize, pageIndex)
		if err != nil {
			return nil, err
		}
		if err := workCtx.Err(); err != nil {
			return nil, err
		}
		encoded, err := encodeCacheJSON(extracted)
		if err != nil {
			return nil, err
		}
		beforeDirInfo, _ := e.statBookDir(cacheKey)
		beforeMark := e.cacheWriteMark()
		_ = e.cache.WriteBytes(cacheKey, cacheFile, encoded)
		e.hot.put(book.ID, cacheKey, cacheFile, "", encoded)
		e.syncPDFPageTextToSearchIndex(book.ID, cacheKey, extracted, beforeDirInfo, beforeMark)
		return encoded, nil
	})
	if err := ctx.Err(); err != nil {
		return nil, "", err
	}
	if err != nil {
		return nil, "", err
	}
	return raw, etag, nil
}

func (e *Engine) GetPDFPageText(
	ctx context.Context, book *models.Book, source PDFPageSource, pageIndex int,
) (*RenderedPDFPageText, string, error) {
	if err := ctx.Err(); err != nil {
		return nil, "", err
	}
	if strings.EqualFold(strings.TrimSpace(book.Format), "cbz") {
		if source.Info == nil && strings.TrimSpace(book.ContentHash) == "" {
			return nil, "", fmt.Errorf("missing CBZ file metadata")
		}
		manifest, err := e.GetManifestWithOpener(ctx, book, source.Info, source.Open)
		if err != nil {
			return nil, "", err
		}
		if pageIndex < 0 || pageIndex >= len(manifest.Sections) {
			return nil, "", ErrPageNotFound
		}
		page := manifest.Sections[pageIndex]
		return &RenderedPDFPageText{
			Page: pageIndex, Width: page.Width, Height: page.Height, Spans: []PDFTextSpan{},
		}, PDFTextETag(book, source.Info, pageIndex), nil
	}
	if strings.ToLower(strings.TrimSpace(book.Format)) != "pdf" {
		return nil, "", ErrUnsupportedFormat
	}
	if pageIndex < 0 {
		return nil, "", ErrPageNotFound
	}
	var size int64
	var cacheKey string
	if key, hasHash := BookCacheKeyForHash(book); hasHash {
		cacheKey = key
	} else {
		if source.Info == nil {
			return nil, "", fmt.Errorf("missing PDF file metadata")
		}
		size = source.Info.Size()
		cacheKey = bookCacheKey(book.ID, book.ContentHash, size, source.Info.ModTime())
	}
	cacheFile := pdfTextCacheFilename(pageIndex)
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
		fileSize := size
		if source.Info != nil {
			fileSize = source.Info.Size()
		} else if info, statErr := file.Stat(); statErr == nil {
			fileSize = info.Size()
		} else {
			return nil, statErr
		}
		extracted, err := e.pdf.extractPageText(withPDFBookID(workCtx, book.ID), file, fileSize, pageIndex)
		if err != nil {
			return nil, err
		}
		if err := workCtx.Err(); err != nil {
			return nil, err
		}
		beforeDirInfo, _ := e.statBookDir(cacheKey)
		beforeMark := e.cacheWriteMark()
		_ = e.cache.WriteJSON(cacheKey, cacheFile, extracted)
		e.syncPDFPageTextToSearchIndex(book.ID, cacheKey, extracted, beforeDirInfo, beforeMark)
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

// Unmatched pages need no geometry. Keep their plain text in the same bounded,
// versioned disk cache so other queries can also avoid opening PDFium.
type pdfSearchText struct {
	Page int     `json:"page"`
	Text *string `json:"text"`
}

func pdfSearchFilename(index int) string {
	return "pdf-p" + strconv.Itoa(index) + "-search.json"
}

func pdfTextMatches(matcher textSearchMatcher, text string) bool {
	for range matcher.matches(text) {
		return true
	}
	return false
}

func plainBlocksHaveText(blocks []PlainBlock) bool {
	for i := range blocks {
		if strings.TrimSpace(blocks[i].Text) != "" {
			return true
		}
	}
	return false
}

type pdfSearchPage struct {
	cachedSpans    []PlainBlock
	extracted      *RenderedPDFPageText
	cacheMiss      bool
	healEmptyText  bool
	sawEmptySearch bool
	needsSpans     bool
	plain          *pdfSearchText
	hasText        bool
	skipped        bool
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
	bookID string,
	cacheKey string,
	file *os.File,
	size int64,
	reader *diskCacheBookReader,
	start int,
	pages []pdfSearchPage,
	matcher textSearchMatcher,
	index *bookSearchIndex,
	plainPagesSynced bool,
	sawInvalidText *bool,
) error {
	needsExtraction := false
	for offset := range pages {
		if err := ctx.Err(); err != nil {
			return err
		}
		pageIndex := start + offset
		filter := index.section(pageIndex)
		if filter != nil && (!filter.plain || plainPagesSynced) && !filter.mayMatch(matcher.query) {
			pages[offset] = pdfSearchPage{hasText: filter.hasText}
			continue
		}
		filename := pdfTextCacheFilename(pageIndex)
		var (
			info   os.FileInfo
			exists bool
		)
		if reader != nil {
			e.pdfSearchPageStats.Add(1)
			info, exists = reader.statFile(filename)
		}
		var (
			hitText      bool
			sawEmptyText bool
		)
		if exists {
			if cachedSpans, hit := e.searchBlocks.get(cacheKey, filename, info); hit {
				if plainBlocksHaveText(cachedSpans) {
					pages[offset] = pdfSearchPage{cachedSpans: cachedSpans}
					continue
				}
				sawEmptyText = true
			}
		} else if filter != nil && filter.plain && !filter.mayMatch(matcher.query) {
			pages[offset] = pdfSearchPage{hasText: filter.hasText}
			continue
		}
		if !sawEmptyText {
			var cached struct {
				Page  int          `json:"page"`
				Spans []PlainBlock `json:"spans"`
			}
			cached.Page = -1
			if readInfo, ok := reader.readSearchJSONWithInfo(filename, &cached); ok &&
				cached.Page == pageIndex && cached.Spans != nil {
				if plainBlocksHaveText(cached.Spans) {
					e.searchBlocks.put(bookID, cacheKey, filename, readInfo, cached.Spans)
					pages[offset] = pdfSearchPage{cachedSpans: cached.Spans}
					hitText = true
				} else {
					sawEmptyText = true
				}
			}
		}
		if !hitText {
			if exists && !sawEmptyText && sawInvalidText != nil {
				*sawInvalidText = true
			}
			plain := pdfSearchText{Page: -1}
			if !sawEmptyText && reader.readSearchJSON(pdfSearchFilename(pageIndex), &plain) &&
				plain.Page == pageIndex && plain.Text != nil {
				if strings.TrimSpace(*plain.Text) != "" {
					pages[offset] = pdfSearchPage{
						hasText:    true,
						needsSpans: pdfTextMatches(matcher, *plain.Text),
					}
					if !pages[offset].needsSpans {
						pages[offset].plain = &plain
						continue
					}
				} else {
					pages[offset] = pdfSearchPage{
						cacheMiss:      true,
						sawEmptySearch: true,
					}
				}
			} else {
				pages[offset] = pdfSearchPage{
					cacheMiss:     true,
					healEmptyText: sawEmptyText,
				}
			}
			needsExtraction = true
		}
	}
	if !needsExtraction {
		return nil
	}

	return e.pdf.withSearchDocument(withPDFBookID(ctx, bookID), file, size, func(instance pdfium.Pdfium, doc *responses.OpenDocument) error {
		pageCount := -1
		for offset, page := range pages {
			if err := ctx.Err(); err != nil {
				return err
			}
			if page.cacheMiss || page.needsSpans {
				pageIndex := start + offset
				if page.cacheMiss {
					plain, plainErr := extractPagePlainTextFromDoc(instance, doc, pageIndex)
					if ctx.Err() != nil {
						return ctx.Err()
					}
					if plainErr == errPDFSearchPageTooLarge {
						pages[offset].skipped = true
						continue
					}
					if plainErr == nil {
						plainHasText := strings.TrimSpace(plain) != ""
						if page.healEmptyText {
							if !plainHasText {
								pages[offset].cacheMiss = false
								pages[offset].cachedSpans = []PlainBlock{}
								pages[offset].hasText = false
								continue
							}
						} else if !pdfTextMatches(matcher, plain) {
							pages[offset].hasText = plainHasText
							pages[offset].plain = &pdfSearchText{Page: pageIndex, Text: &plain}
							if page.sawEmptySearch && !plainHasText {
								pages[offset].cacheMiss = false
							}
							continue
						}
					}
				}
				if pageCount < 0 {
					if countRes, countErr := instance.FPDF_GetPageCount(&requests.FPDF_GetPageCount{
						Document: doc.Document,
					}); countErr == nil && countRes != nil {
						pageCount = countRes.PageCount
					}
				}
				var (
					text *RenderedPDFPageText
					err  error
				)
				if pageCount >= 0 {
					text, err = extractPageTextFromDocWithCount(ctx, instance, doc, pageIndex, pageCount)
				} else {
					text, err = extractPageTextFromDoc(ctx, instance, doc, pageIndex)
				}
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
	return e.SearchContentLimited(ctx, book, file, query, MaxSearchResults, emit)
}

// SearchContentLimited stops matching at the source, including within a large chapter.
func (e *Engine) SearchContentLimited(
	ctx context.Context, book *models.Book, file *os.File, query string, limit int,
	emit func(ContentSearchEvent) error,
) error {
	if limit <= 0 || limit > MaxSearchResults {
		return fmt.Errorf("invalid search limit")
	}
	return e.searchContentWithManifestOpener(ctx, book, file, nil, nil, query, limit, emit)
}

// SearchContentLimitedWithOpener defers opening the underlying book file until
// the in-memory/disk search summary cannot reject the query (or no content hash exists).
func (e *Engine) SearchContentLimitedWithOpener(
	ctx context.Context, book *models.Book, openFile func() (*os.File, error),
	query string, limit int, emit func(ContentSearchEvent) error,
) error {
	if limit <= 0 || limit > MaxSearchResults {
		return fmt.Errorf("invalid search limit")
	}
	return e.searchContentWithManifestOpener(ctx, book, nil, openFile, nil, query, limit, emit)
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
	return e.searchContentWithManifestOpener(ctx, book, file, nil, manifest, query, MaxSearchResults, emit)
}

func (e *Engine) searchPersistLock(cacheKey string) *sync.Mutex {
	var h uint32 = 2166136261
	for i := 0; i < len(cacheKey); i++ {
		h ^= uint32(cacheKey[i])
		h *= 16777619
	}
	return &e.searchPersistMu[h%uint32(len(e.searchPersistMu))]
}

func (e *Engine) cacheWriteMark() diskCacheWriteMark {
	if !e.cache.enabled() {
		return diskCacheWriteMark{}
	}
	e.cache.evictMu.Lock()
	mark := diskCacheWriteMark{
		scannedAt:    e.cache.scannedAt,
		scannedBytes: e.cache.scannedBytes,
		writtenBytes: e.cache.writtenBytes,
		evictRunning: e.cache.evictRunning,
	}
	e.cache.evictMu.Unlock()
	return mark
}

func (e *Engine) statBookDir(cacheKey string) (os.FileInfo, error) {
	if !e.cache.enabled() || !cacheKeyPattern.MatchString(cacheKey) {
		return nil, os.ErrNotExist
	}
	var info os.FileInfo
	err := e.cache.borrowRoot(false, func(root *os.Root) error {
		st, statErr := root.Lstat(cacheKey)
		if statErr != nil {
			return statErr
		}
		if !st.IsDir() {
			return os.ErrInvalid
		}
		info = st
		return nil
	})
	return info, err
}

func sameBookDirInfo(a, b os.FileInfo) bool {
	if a == nil || b == nil {
		return false
	}
	return os.SameFile(a, b) && a.Size() == b.Size() && a.ModTime().Equal(b.ModTime())
}

func (e *Engine) isSummaryDirFresh(summary *bookSearchSummary) bool {
	if summary == nil || !summary.dirSynced || summary.syncedDirInfo == nil {
		return false
	}
	if e.cacheWriteMark() != summary.syncedMark {
		return false
	}
	curInfo, err := e.statBookDir(summary.key)
	if err != nil {
		return false
	}
	return sameBookDirInfo(summary.syncedDirInfo, curInfo)
}

func parsePDFTextCachePage(name string) (int, bool) {
	if !strings.HasPrefix(name, "pdf-p") || !strings.HasSuffix(name, "-text.json") {
		return 0, false
	}
	numStr := name[len("pdf-p") : len(name)-len("-text.json")]
	if numStr == "" {
		return 0, false
	}
	for i := 0; i < len(numStr); i++ {
		if numStr[i] < '0' || numStr[i] > '9' {
			return 0, false
		}
	}
	page, err := strconv.Atoi(numStr)
	if err != nil || page < 0 {
		return 0, false
	}
	return page, true
}

// syncPDFPageTextToSearchIndex merges newly extracted PDF structured page text
// into any existing search index/summary and persists the upgraded search-index.bin
// so future searches match new structured text without rescanning the directory.
func (e *Engine) syncPDFPageTextToSearchIndex(
	bookID, cacheKey string, page *RenderedPDFPageText, beforeDirInfo os.FileInfo, beforeMark diskCacheWriteMark,
) {
	if page == nil || page.Page < 0 {
		return
	}
	// Newly extracted structured spans can introduce text not present in earlier
	// plain-text PDF indexing; conservatively invalidate this book in libIndex so
	// future library searches reconcile structured spans with zero false negatives.
	if e.libIndex != nil && bookID != "" && len(page.Spans) > 0 {
		e.libIndex.PurgeBook(bookID)
	}
	mu := e.searchPersistLock(cacheKey)
	mu.Lock()
	defer mu.Unlock()

	index := e.searchIndexes.peek(cacheKey, 0)
	prevSummary := e.searchSummaries.get(cacheKey)
	keepDirSynced := prevSummary != nil && prevSummary.dirSynced &&
		prevSummary.syncedMark == beforeMark &&
		sameBookDirInfo(prevSummary.syncedDirInfo, beforeDirInfo)

	if index == nil && prevSummary == nil {
		if !e.cache.enabled() {
			return
		}
		parsed, raw, ok := e.readDiskSearchIndexSummary(cacheKey)
		if !ok || !parsed.isPaged || page.Page >= parsed.sectionCount || parsed.isStructured(page.Page) {
			return
		}
		f, err := buildPDFSpansFilter(context.Background(), page.Spans)
		if err != nil {
			return
		}
		_, sections, _, _, valid := decodeSearchIndex(cacheKey, raw, true)
		if !valid || page.Page >= len(sections) {
			return
		}
		if sections[page.Page] != nil && !sections[page.Page].plain {
			return
		}
		sections[page.Page] = f
		updated, _, _, bitsCount := buildSearchSummary(cacheKey, sections, true)
		if updated == nil {
			return
		}
		encoded := encodeSearchIndex(sections, updated, bitsCount)
		if err := e.cache.WriteBytes(cacheKey, searchIndexFilename, encoded); err != nil {
			return
		}
		if updated.complete {
			e.searchSummaries.put(updated)
		}
		return
	}

	if index != nil {
		if page.Page >= len(index.sections) {
			return
		}
		if !index.diskLoaded.Load() {
			e.hydrateSearchIndexLocked(index, cacheKey, index.totalSections, true, nil, false)
		}
		old := index.section(page.Page)
		if old != nil && !old.plain {
			if keepDirSynced && prevSummary.complete {
				if afterDirInfo, err := e.statBookDir(cacheKey); err == nil {
					e.searchSummaries.put(prevSummary.withDirSync(afterDirInfo, e.cacheWriteMark()))
				}
			}
			return
		}
		f, err := buildPDFSpansFilter(context.Background(), page.Spans)
		if err != nil {
			return
		}
		if index.mergeSection(page.Page, f) {
			e.maybePersistSearchIndexLocked(index, cacheKey, true, keepDirSynced)
		}
		return
	}

	// index == nil && prevSummary != nil
	if !prevSummary.isPaged || page.Page >= prevSummary.sectionCount {
		return
	}
	if prevSummary.isStructured(page.Page) {
		if keepDirSynced && prevSummary.complete {
			if afterDirInfo, err := e.statBookDir(cacheKey); err == nil {
				e.searchSummaries.put(prevSummary.withDirSync(afterDirInfo, e.cacheWriteMark()))
			}
		}
		return
	}
	f, err := buildPDFSpansFilter(context.Background(), page.Spans)
	if err != nil {
		return
	}
	if e.cache.enabled() {
		var (
			sections []*sectionFilter
			valid    bool
		)
		_, _ = e.cache.readEntry(cacheKey, searchIndexFilename, true, func(data []byte) bool {
			var s *bookSearchSummary
			s, sections, _, _, valid = decodeSearchIndex(cacheKey, data, true)
			valid = valid && s.isPaged && s.sectionCount == prevSummary.sectionCount
			return valid
		})
		if valid && page.Page < len(sections) {
			if sections[page.Page] == nil || sections[page.Page].plain {
				sections[page.Page] = f
			}
			updated, _, _, bitsCount := buildSearchSummary(cacheKey, sections, true)
			if updated != nil {
				encoded := encodeSearchIndex(sections, updated, bitsCount)
				if err := e.cache.WriteBytes(cacheKey, searchIndexFilename, encoded); err == nil {
					if updated.complete {
						if keepDirSynced {
							if afterDirInfo, statErr := e.statBookDir(cacheKey); statErr == nil {
								updated = updated.withDirSync(afterDirInfo, e.cacheWriteMark())
							}
						}
						e.searchSummaries.put(updated)
					}
					return
				}
			}
		}
	}
	updated := *prevSummary
	updated.bits.orFrom(&f.bits)
	updated.hasText = updated.hasText || f.hasText
	updated.dirSynced = false
	updated.syncedDirInfo = nil
	if len(prevSummary.structuredPages) > 0 {
		updated.structuredPages = slices.Clone(prevSummary.structuredPages)
		updated.structuredPages[page.Page/64] |= 1 << (uint(page.Page) % 64)
		structured := 0
		for _, word := range updated.structuredPages {
			structured += bits.OnesCount64(word)
		}
		if structured >= updated.sectionCount {
			updated.hasPlain = false
			updated.structuredPages = nil
		}
	}
	if keepDirSynced && e.cache.enabled() {
		if afterDirInfo, statErr := e.statBookDir(cacheKey); statErr == nil {
			updated = *updated.withDirSync(afterDirInfo, e.cacheWriteMark())
		}
	}
	e.searchSummaries.put(&updated)
}

// reconcilePDFSearchSummary ensures a paged PDF summary reflects every valid
// pdf-pN-text.json present in the book's disk cache directory. Once synced,
// subsequent searches verify the directory with a single stat + cache write
// mark instead of re-reading the directory or stat'ing every plain page.
func (e *Engine) reconcilePDFSearchSummary(
	ctx context.Context,
	bookID string,
	cacheKey string,
	summary *bookSearchSummary,
	diskRaw []byte,
) (*bookSearchSummary, []byte, bool) {
	if summary == nil || !summary.complete || !summary.isPaged || !summary.hasPlain || !e.cache.enabled() {
		return summary, diskRaw, true
	}
	if e.isSummaryDirFresh(summary) {
		return summary, diskRaw, true
	}

	mu := e.searchPersistLock(cacheKey)
	mu.Lock()
	defer mu.Unlock()

	if latest := e.searchSummaries.get(cacheKey); latest != nil &&
		latest.complete && latest.isPaged && latest.sectionCount == summary.sectionCount {
		summary = latest
		if !summary.hasPlain || e.isSummaryDirFresh(summary) {
			return summary, nil, true
		}
	}

	curDirInfo, statErr := e.statBookDir(cacheKey)
	if statErr != nil {
		if os.IsNotExist(statErr) {
			return summary, diskRaw, true
		}
		return summary, diskRaw, false
	}
	curMark := e.cacheWriteMark()

	var (
		unindexed    []int
		scanOK       bool
		invalidFound bool
	)
	e.cache.withBookReader(cacheKey, func(reader *diskCacheBookReader) {
		if reader == nil {
			return
		}
		dir, err := reader.dir.Open(".")
		if err != nil {
			return
		}
		defer dir.Close()
		e.pdfSearchDirScans.Add(1)
		for ctx.Err() == nil {
			names, err := dir.Readdirnames(64)
			for _, name := range names {
				pageIdx, ok := parsePDFTextCachePage(name)
				if !ok || pageIdx >= summary.sectionCount || summary.isStructured(pageIdx) {
					continue
				}
				unindexed = append(unindexed, pageIdx)
			}
			if err != nil {
				scanOK = err == io.EOF
				return
			}
		}
	})
	if !scanOK || ctx.Err() != nil {
		return summary, diskRaw, false
	}

	if len(unindexed) == 0 {
		synced := summary.withDirSync(curDirInfo, curMark)
		e.searchSummaries.put(synced)
		return synced, diskRaw, true
	}

	loadedFilters := make(map[int]*sectionFilter, len(unindexed))
	e.cache.withBookReader(cacheKey, func(reader *diskCacheBookReader) {
		if reader == nil {
			invalidFound = true
			return
		}
		for _, pageIdx := range unindexed {
			if ctx.Err() != nil {
				return
			}
			filename := pdfTextCacheFilename(pageIdx)
			var cached struct {
				Page  int          `json:"page"`
				Spans []PlainBlock `json:"spans"`
			}
			cached.Page = -1
			info, ok := reader.readSearchJSONWithInfo(filename, &cached)
			if !ok || cached.Page != pageIdx || cached.Spans == nil || !plainBlocksHaveText(cached.Spans) {
				invalidFound = true
				continue
			}
			f, err := buildPlainBlocksFilter(ctx, cached.Spans)
			if err != nil {
				return
			}
			e.searchBlocks.put(bookID, cacheKey, filename, info, cached.Spans)
			loadedFilters[pageIdx] = f
		}
	})
	if ctx.Err() != nil {
		return summary, diskRaw, false
	}
	if len(loadedFilters) == 0 {
		return summary, diskRaw, false
	}
	if e.libIndex != nil && bookID != "" {
		e.libIndex.PurgeBook(bookID)
	}

	if index := e.searchIndexes.peek(cacheKey, summary.sectionCount); index != nil {
		if !index.diskLoaded.Load() {
			e.hydrateSearchIndexLocked(index, cacheKey, summary.sectionCount, true, diskRaw, diskRaw != nil)
		}
		for pageIdx, f := range loadedFilters {
			index.mergeSection(pageIdx, f)
		}
		e.maybePersistSearchIndexLocked(index, cacheKey, true, !invalidFound)
		if latest := e.searchSummaries.get(cacheKey); latest != nil &&
			latest.complete && latest.sectionCount == summary.sectionCount {
			return latest, nil, !invalidFound
		}
		return summary, nil, false
	}

	var (
		sections []*sectionFilter
		valid    bool
	)
	if diskRaw != nil {
		var s *bookSearchSummary
		s, sections, _, _, valid = decodeSearchIndex(cacheKey, diskRaw, true)
		valid = valid && s.isPaged && s.sectionCount == summary.sectionCount
	}
	if !valid {
		_, _ = e.cache.readEntry(cacheKey, searchIndexFilename, true, func(data []byte) bool {
			var s *bookSearchSummary
			s, sections, _, _, valid = decodeSearchIndex(cacheKey, data, true)
			valid = valid && s.isPaged && s.sectionCount == summary.sectionCount
			return valid
		})
	}
	if !valid {
		return summary, diskRaw, false
	}
	for pageIdx, f := range loadedFilters {
		if pageIdx >= 0 && pageIdx < len(sections) && (sections[pageIdx] == nil || sections[pageIdx].plain) {
			sections[pageIdx] = f
		}
	}
	updated, _, _, bitsCount := buildSearchSummary(cacheKey, sections, true)
	if updated == nil || !updated.complete {
		return summary, diskRaw, false
	}
	encoded := encodeSearchIndex(sections, updated, bitsCount)
	if err := e.cache.WriteBytes(cacheKey, searchIndexFilename, encoded); err == nil {
		if !invalidFound {
			if afterDirInfo, err := e.statBookDir(cacheKey); err == nil {
				updated = updated.withDirSync(afterDirInfo, e.cacheWriteMark())
			}
		}
		e.searchSummaries.put(updated)
		return updated, encoded, !invalidFound
	}
	e.searchSummaries.put(updated)
	return updated, encoded, !invalidFound
}

func (e *Engine) readDiskSearchIndexSummary(cacheKey string) (*bookSearchSummary, []byte, bool) {
	if !e.cache.enabled() {
		return nil, nil, false
	}
	var parsed *bookSearchSummary
	raw, ok := e.cache.readEntry(cacheKey, searchIndexFilename, true, func(data []byte) bool {
		summary, _, _, _, valid := decodeSearchIndex(cacheKey, data, false)
		if !valid {
			return false
		}
		parsed = summary
		return true
	})
	if !ok {
		return nil, nil, false
	}
	return parsed, raw, true
}

func (e *Engine) hydrateSearchIndex(
	index *bookSearchIndex, cacheKey string, totalSections int, isPaged bool,
	diskRaw []byte, diskChecked bool,
) {
	if index == nil || index.diskLoaded.Load() {
		return
	}
	mu := e.searchPersistLock(cacheKey)
	mu.Lock()
	defer mu.Unlock()
	e.hydrateSearchIndexLocked(index, cacheKey, totalSections, isPaged, diskRaw, diskChecked)
}

func (e *Engine) hydrateSearchIndexLocked(
	index *bookSearchIndex, cacheKey string, totalSections int, isPaged bool,
	diskRaw []byte, diskChecked bool,
) {
	if index == nil || index.diskLoaded.Load() {
		return
	}
	index.persistMu.Lock()
	defer index.persistMu.Unlock()
	if index.diskLoaded.Load() {
		return
	}
	defer index.diskLoaded.Store(true)
	if totalSections <= 0 || totalSections > searchIndexSlots || len(index.sections) != totalSections {
		return
	}
	var (
		summary         *bookSearchSummary
		sections        []*sectionFilter
		presentCount    int
		structuredCount int
		valid           bool
	)
	if diskRaw != nil {
		summary, sections, presentCount, structuredCount, valid = decodeSearchIndex(cacheKey, diskRaw, true)
	} else if !diskChecked && e.cache.enabled() {
		_, _ = e.cache.readEntry(cacheKey, searchIndexFilename, true, func(data []byte) bool {
			summary, sections, presentCount, structuredCount, valid = decodeSearchIndex(cacheKey, data, true)
			return valid
		})
	}
	if !valid || summary.sectionCount != totalSections || summary.isPaged != isPaged {
		return
	}
	for i, f := range sections {
		if f != nil {
			index.mergeSection(i, f)
		}
	}
	if presentCount > index.persistedPresent {
		index.persistedPresent = presentCount
	}
	if structuredCount > index.persistedStructured {
		index.persistedStructured = structuredCount
	}
	index.persistedVersion.Store(index.version.Load())
	if summary.complete {
		index.complete.Store(true)
		existing := e.searchSummaries.get(cacheKey)
		if existing == nil || !existing.complete || !existing.dirSynced {
			e.searchSummaries.put(summary)
		}
	}
}

func (e *Engine) maybePersistSearchIndex(index *bookSearchIndex, cacheKey string, isPaged bool, markDirSynced bool) {
	if index == nil {
		return
	}
	mu := e.searchPersistLock(cacheKey)
	mu.Lock()
	defer mu.Unlock()
	e.maybePersistSearchIndexLocked(index, cacheKey, isPaged, markDirSynced)
}

func (e *Engine) maybePersistSearchIndexLocked(index *bookSearchIndex, cacheKey string, isPaged bool, markDirSynced bool) {
	if index == nil {
		return
	}
	ver := index.version.Load()
	if ver == 0 {
		return
	}
	if ver == index.persistedVersion.Load() &&
		(!index.complete.Load() || (e.searchSummaries.contains(cacheKey) &&
			(!isPaged || !markDirSynced || e.isSummaryDirFresh(e.searchSummaries.get(cacheKey))))) {
		return
	}
	index.persistMu.Lock()
	defer index.persistMu.Unlock()
	ver = index.version.Load()
	if ver == 0 {
		return
	}
	snap, summary, presentCount, structuredCount, bitsCount := index.snapshotSummary(isPaged)
	if summary == nil {
		return
	}
	if !e.cache.enabled() {
		if summary.complete {
			index.complete.Store(true)
			e.searchSummaries.put(summary)
		}
		index.persistedVersion.Store(ver)
		return
	}
	if presentCount > index.persistedPresent || structuredCount > index.persistedStructured {
		encoded := encodeSearchIndex(snap, summary, bitsCount)
		if err := e.cache.WriteBytes(cacheKey, searchIndexFilename, encoded); err != nil {
			if summary.complete {
				index.complete.Store(true)
				e.searchSummaries.put(summary)
			}
			return
		}
		index.persistedPresent = presentCount
		index.persistedStructured = structuredCount
	}
	if summary.complete {
		index.complete.Store(true)
		if isPaged && summary.hasPlain && markDirSynced {
			if dirInfo, err := e.statBookDir(cacheKey); err == nil {
				summary = summary.withDirSync(dirInfo, e.cacheWriteMark())
			}
		}
		e.searchSummaries.put(summary)
	}
	index.persistedVersion.Store(ver)
}

func (e *Engine) searchContentWithManifestOpener(
	ctx context.Context, book *models.Book, file *os.File, openFile func() (*os.File, error),
	manifest *BookManifest, query string, limit int, emit func(ContentSearchEvent) error,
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
	if manifest != nil && (len(manifest.Sections) == 0 || manifest.Format == "cbz") {
		total := 0
		truncated := false
		return emit(ContentSearchEvent{Type: "done", Total: &total, Truncated: &truncated})
	}

	format := strings.ToLower(strings.TrimSpace(book.Format))
	if format == "cbz" {
		total := 0
		truncated := false
		return emit(ContentSearchEvent{Type: "done", Total: &total, Truncated: &truncated})
	}

	var openedFile *os.File
	defer func() {
		if openedFile != nil {
			_ = openedFile.Close()
		}
	}()
	ensureFile := func() (*os.File, error) {
		if file != nil {
			return file, nil
		}
		if openFile == nil {
			return nil, fmt.Errorf("missing book file")
		}
		f, err := openFile()
		if err != nil {
			return nil, err
		}
		file = f
		openedFile = f
		return f, nil
	}

	var (
		cacheKey string
		info     os.FileInfo
	)
	if key, hasHash := BookCacheKeyForHash(book); hasHash {
		cacheKey = key
	} else {
		f, err := ensureFile()
		if err != nil {
			return err
		}
		cacheKey, info, err = e.cacheKeyForBook(book, f)
		if err != nil {
			return err
		}
	}

	matcher := newTextSearchMatcher(trimmed)
	summaryMatchesRequest := func(s *bookSearchSummary) bool {
		if s == nil || s.sectionCount <= 0 {
			return false
		}
		if manifest != nil {
			return s.sectionCount == len(manifest.Sections) && s.isPaged == (manifest.Mode == ModePaged)
		}
		switch format {
		case "epub", "mobi", "azw3":
			return !s.isPaged
		case "pdf":
			return s.isPaged
		default:
			return false
		}
	}

	var (
		diskRaw     []byte
		diskChecked bool
	)
	summary := e.searchSummaries.get(cacheKey)
	if summary != nil && !summaryMatchesRequest(summary) {
		summary = nil
	}
	if summary == nil && e.cache.enabled() {
		wantSections := 0
		if manifest != nil {
			wantSections = len(manifest.Sections)
		}
		existing := e.searchIndexes.peek(cacheKey, wantSections)
		if existing == nil || !existing.diskLoaded.Load() {
			diskChecked = true
			if parsed, raw, ok := e.readDiskSearchIndexSummary(cacheKey); ok {
				if parsed.complete {
					e.searchSummaries.put(parsed)
				}
				if summaryMatchesRequest(parsed) {
					summary = parsed
					diskRaw = raw
				}
			}
		}
	}

	plainPagesSynced := false
	if summary != nil && summary.complete {
		if summary.isPaged && summary.hasPlain && e.cache.enabled() {
			var synced bool
			summary, diskRaw, synced = e.reconcilePDFSearchSummary(ctx, book.ID, cacheKey, summary, diskRaw)
			if err := ctx.Err(); err != nil {
				return err
			}
			plainPagesSynced = synced
			if diskRaw == nil {
				diskChecked = false
			}
		} else {
			plainPagesSynced = true
		}

		if !summary.mayMatch(matcher.query) && (!summary.isPaged || !summary.hasPlain || plainPagesSynced) {
			progress := 1.0
			if err := emit(ContentSearchEvent{
				Type:     "progress",
				Progress: &progress,
			}); err != nil {
				return err
			}
			if err := ctx.Err(); err != nil {
				return err
			}
			total := 0
			truncated := false
			return emit(ContentSearchEvent{
				Type:      "done",
				Total:     &total,
				Truncated: &truncated,
				Skipped:   0,
				HasText:   summary.hasText,
			})
		}
	}

	if manifest == nil {
		f, err := ensureFile()
		if err != nil {
			return err
		}
		manifest, err = e.GetManifestContext(ctx, book, f)
		if err != nil {
			return err
		}
	}
	totalSections := len(manifest.Sections)
	if totalSections == 0 || manifest.Format == "cbz" {
		total := 0
		truncated := false
		return emit(ContentSearchEvent{Type: "done", Total: &total, Truncated: &truncated})
	}
	if info == nil {
		f, err := ensureFile()
		if err != nil {
			return err
		}
		info, err = f.Stat()
		if err != nil {
			return err
		}
	}

	isPaged := manifest.Mode == ModePaged
	index := e.searchIndexes.get(cacheKey, totalSections)
	e.hydrateSearchIndex(index, cacheKey, totalSections, isPaged, diskRaw, diskChecked)

	var (
		libVersionTag       string
		libCollector        *libraryBookGramCollector
		libAllSectionsClean bool
	)
	if e.libIndex != nil && strings.TrimSpace(book.ContentHash) != "" {
		libVersionTag = BookVersionTag(book.ContentHash, 0, time.Time{})
		if !e.hasCompleteLibraryIndexBook(book.ID, libVersionTag) {
			libCollector = newLibraryBookGramCollector()
			defer libCollector.Release()
			libAllSectionsClean = true
		}
	}

	totalMatches := 0
	truncated := false
	skipped := 0
	hasText := false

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
		return ctx.Err()
	}

	if isPaged {
		searchPDFPage := func(i int, secMeta ManifestSection, page pdfSearchPage) error {
			loaded := page.plain != nil || page.cachedSpans != nil || page.extracted != nil
			if libCollector != nil && libAllSectionsClean {
				if !loaded || page.skipped {
					libAllSectionsClean = false
					libCollector.MarkIncomplete()
				} else if page.extracted != nil {
					libCollector.AddPDFSpans(page.extracted.Spans)
				} else if page.cachedSpans != nil {
					libCollector.AddPlainBlocks(page.cachedSpans)
				} else if page.plain != nil && page.plain.Text != nil {
					libCollector.AddText(*page.plain.Text)
				}
			}
			var items []SearchMatchItem
			for span := range page.visitSpans {
				hasText = hasText || strings.TrimSpace(span.Text) != ""
				for m := range matcher.matches(span.Text) {
					items = append(items, SearchMatchItem{
						CFI:      fmt.Sprintf("zr:v1:page=%d&blk=%d&off=%d&eoff=%d", i, span.Index, m.StartUTF16, m.EndUTF16),
						Excerpt:  buildSearchExcerpt(span.Text, m.StartByte, m.EndByte),
						Position: secMeta.StartFrac,
					})
					if totalMatches+len(items) >= limit {
						truncated = true
						break
					}
				}
				if truncated {
					break
				}
			}
			if loaded && !truncated && !page.skipped {
				if err := index.record(ctx, i, page.plain, page.visitSpans); err != nil {
					return err
				}
			}
			return emitSection(i, secMeta, items)
		}

		var batch [pdfSearchBatchSize]pdfSearchPage
		var (
			searchErr      error
			sawInvalidText bool
		)
		e.cache.withBookReader(cacheKey, func(reader *diskCacheBookReader) {
			for start := 0; start < totalSections && !truncated; {
				batchSize := min(pdfSearchBatchSize, totalSections-start)
				if start == 0 {
					batchSize = min(batchSize, limit)
				}
				pages := batch[:batchSize]
				if err := e.loadPDFSearchBatch(ctx, book.ID, cacheKey, file, info.Size(),
					reader, start, pages, matcher, index, plainPagesSynced, &sawInvalidText); err != nil {
					searchErr = err
					return
				}
				for offset, page := range pages {
					if err := ctx.Err(); err != nil {
						searchErr = err
						return
					}
					i := start + offset
					// Cache all completed extractions even if an earlier page filled the limit.
					if page.cacheMiss && page.plain != nil && e.cache.enabled() {
						_ = e.cache.WriteJSON(cacheKey, pdfSearchFilename(i), page.plain)
					} else if page.extracted != nil {
						textFile := pdfTextCacheFilename(i)
						if page.healEmptyText {
							if encoded, encErr := encodeCacheJSON(page.extracted); encErr == nil {
								if e.cache.WriteBytes(cacheKey, textFile, encoded) == nil {
									e.hot.put(book.ID, cacheKey, textFile, "", encoded)
									e.validatedCache.purge(book.ID)
									e.searchBlocks.purge(book.ID)
								}
							}
						} else {
							_ = e.cache.WriteJSON(cacheKey, textFile, page.extracted)
						}
					}
					if truncated {
						continue
					}
					hasText = hasText || page.hasText
					if page.skipped {
						skipped++
					}
					if err := searchPDFPage(i, manifest.Sections[i], page); err != nil {
						searchErr = err
						return
					}
				}
				start += batchSize
			}
		})
		if searchErr != nil {
			e.maybePersistSearchIndex(index, cacheKey, true, false)
			return searchErr
		}
		e.maybePersistSearchIndex(index, cacheKey, true, !truncated && skipped == 0 && !sawInvalidText)
		if libCollector != nil && libAllSectionsClean && !truncated && skipped == 0 && !sawInvalidText && ctx.Err() == nil {
			e.libIndex.UpsertBook(book.ID, libVersionTag, format, totalSections, libCollector)
		}

		return emit(ContentSearchEvent{
			Type:      "done",
			Total:     &totalMatches,
			Truncated: &truncated,
			Skipped:   skipped,
			HasText:   hasText,
		})
	}

	// Reflow formats (EPUB / MOBI / AZW3): lazily open the archive/container at most once on cache miss.
	// Decode batches of cold sections concurrently across bounded workers while emitting results in order.
	var (
		openedEPUB *epubBook
		openedMOBI *mobiSections
		searchErr  error
	)

	ensureReflowContainer := func() error {
		switch format {
		case "epub":
			if openedEPUB != nil {
				return nil
			}
			if pkgCache := e.epubPackages.get(cacheKey, info); pkgCache != nil {
				openedEPUB = pkgCache.asEPUBBook(file, info.Size())
				return nil
			}
			var (
				pkgCache *epubPackageCache
				err      error
			)
			openedEPUB, pkgCache, err = openEPUBBookWithCache(file, info.Size(), cacheKey, book.ID, info)
			if err != nil {
				return err
			}
			e.epubPackages.put(pkgCache)
			e.epubResources.put(pkgCache.index)
			return nil
		case "mobi", "azw3":
			if openedMOBI != nil {
				return nil
			}
			var err error
			openedMOBI, err = e.mobiText.readWithCache(e.cache, cacheKey, book, file, info)
			return err
		default:
			return ErrUnsupportedFormat
		}
	}

	decodeColdSection := func(
		secIdx int, hadEmptyTextCache, buildFilter, collectGrams bool,
	) ([]PlainBlock, os.FileInfo, *sectionFilter, *[]uint64, bool, error) {
		var (
			rawHTML string
			err     error
		)
		switch format {
		case "epub":
			rawHTML, err = openedEPUB.readSectionHTML(secIdx)
		case "mobi", "azw3":
			rawHTML, err = openedMOBI.sectionPlainHTML(secIdx)
		default:
			return nil, nil, nil, nil, false, ErrUnsupportedFormat
		}
		if err != nil {
			return nil, nil, nil, nil, false, err
		}
		blocks, err := indexChapterText(rawHTML)
		if err != nil {
			return nil, nil, nil, nil, false, err
		}
		var writtenInfo os.FileInfo
		if !hadEmptyTextCache || plainBlocksHaveText(blocks) {
			writtenInfo, _ = e.cache.writeJSONWithInfo(cacheKey, sectionSearchCacheFilename(secIdx), blocks)
		}
		if !buildFilter {
			return blocks, writtenInfo, nil, nil, false, nil
		}
		builtFilter, builtGrams, builtOverflow, filterErr := buildSectionFilterAndGrams(
			ctx, blocks, collectGrams, defaultMaxGramsPerBook,
		)
		if filterErr != nil {
			return blocks, writtenInfo, nil, nil, false, nil
		}
		return blocks, writtenInfo, builtFilter, builtGrams, builtOverflow, nil
	}

	type reflowSlot struct {
		filter            *sectionFilter
		rejected          bool
		blocks            []PlainBlock
		coldMiss          bool
		hadEmptyTextCache bool
		prevTextInfo      os.FileInfo
		writtenInfo       os.FileInfo
		builtFilter       *sectionFilter
		builtGrams        *[]uint64
		builtOverflow     bool
		skipped           bool
	}
	reflowBatchSize := min(max(runtime.GOMAXPROCS(0), 1), 4)
	if totalSections <= 1 || limit <= 1 {
		reflowBatchSize = 1
	}
	slots := make([]reflowSlot, reflowBatchSize)
	coldOffsets := make([]int, 0, reflowBatchSize)
	releaseSlotGrams := func(n int) {
		for off := range n {
			if slots[off].builtGrams != nil {
				releaseGramSlice(slots[off].builtGrams)
				slots[off].builtGrams = nil
			}
		}
	}

	e.cache.withBookReader(cacheKey, func(reader *diskCacheBookReader) {
		for start := 0; start < totalSections && !truncated; start += reflowBatchSize {
			if err := ctx.Err(); err != nil {
				searchErr = err
				return
			}
			batchN := min(reflowBatchSize, totalSections-start)
			coldOffsets = coldOffsets[:0]

			for off := range batchN {
				i := start + off
				slot := reflowSlot{filter: index.section(i)}
				if slot.filter != nil && !slot.filter.mayMatch(matcher.query) {
					slot.rejected = true
					slots[off] = slot
					continue
				}

				textCacheFile := sectionSearchCacheFilename(i)
				cacheFile := sectionCacheFilename(i)
				var (
					blocks        []PlainBlock
					hitMemo       bool
					sawEmptyCache bool
				)
				textInfo, textExists := reader.statFile(textCacheFile)
				if textExists {
					slot.prevTextInfo = textInfo
					if cached, ok := e.searchBlocks.get(cacheKey, textCacheFile, textInfo); ok {
						if plainBlocksHaveText(cached) {
							blocks = cached
							hitMemo = true
						} else {
							sawEmptyCache = true
							slot.hadEmptyTextCache = true
						}
					}
				}
				if !hitMemo && !sawEmptyCache {
					if secInfo, ok := reader.readSearchJSONWithStat(textCacheFile, textInfo, &blocks); ok {
						slot.prevTextInfo = secInfo
						if plainBlocksHaveText(blocks) {
							e.searchBlocks.put(book.ID, cacheKey, textCacheFile, secInfo, blocks)
							hitMemo = true
						} else {
							blocks = nil
							sawEmptyCache = true
							slot.hadEmptyTextCache = true
						}
					}
				}
				var legInfo os.FileInfo
				var legExists bool
				if !hitMemo && !sawEmptyCache {
					legInfo, legExists = reader.statFile(cacheFile)
					if legExists {
						if cached, ok := e.searchBlocks.get(cacheKey, cacheFile, legInfo); ok {
							if plainBlocksHaveText(cached) {
								blocks = cached
								hitMemo = true
							} else {
								sawEmptyCache = true
							}
						}
					}
				}
				if !hitMemo && !sawEmptyCache {
					var cached struct {
						Section struct {
							Index      int `json:"index"`
							BlockCount int `json:"block_count"`
						} `json:"section"`
						Blocks []PlainBlock `json:"blocks"`
					}
					cached.Section.Index = -1
					cached.Section.BlockCount = -1
					if readLegInfo, legOK := reader.readSearchJSONWithStat(cacheFile, legInfo, &cached); legOK &&
						cached.Section.Index == i && cached.Blocks != nil && len(cached.Blocks) == cached.Section.BlockCount {
						if plainBlocksHaveText(cached.Blocks) {
							blocks = cached.Blocks
							e.searchBlocks.put(book.ID, cacheKey, cacheFile, readLegInfo, blocks)
							hitMemo = true
						} else {
							sawEmptyCache = true
						}
					}
				}
				if hitMemo {
					slot.blocks = blocks
				} else {
					slot.coldMiss = true
					coldOffsets = append(coldOffsets, off)
				}
				slots[off] = slot
			}

			if len(coldOffsets) > 0 {
				if err := ensureReflowContainer(); err != nil {
					searchErr = err
					return
				}
				wantGrams := libCollector != nil && libAllSectionsClean && !libCollector.Overflowed()
				if len(coldOffsets) == 1 {
					off := coldOffsets[0]
					buildFilter := slots[off].filter == nil
					blocks, wInfo, bFilter, bGrams, bOver, secErr := decodeColdSection(
						start+off, slots[off].hadEmptyTextCache, buildFilter, wantGrams,
					)
					if secErr != nil {
						slots[off].skipped = true
					} else {
						slots[off].blocks = blocks
						slots[off].writtenInfo = wInfo
						slots[off].builtFilter = bFilter
						slots[off].builtGrams = bGrams
						slots[off].builtOverflow = bOver
					}
				} else {
					var wg sync.WaitGroup
					for _, off := range coldOffsets {
						wg.Add(1)
						go func(slotOff int) {
							defer wg.Done()
							if ctx.Err() != nil {
								return
							}
							buildFilter := slots[slotOff].filter == nil
							blocks, wInfo, bFilter, bGrams, bOver, secErr := decodeColdSection(
								start+slotOff, slots[slotOff].hadEmptyTextCache, buildFilter, wantGrams,
							)
							if secErr != nil {
								slots[slotOff].skipped = true
							} else {
								slots[slotOff].blocks = blocks
								slots[slotOff].writtenInfo = wInfo
								slots[slotOff].builtFilter = bFilter
								slots[slotOff].builtGrams = bGrams
								slots[slotOff].builtOverflow = bOver
							}
						}(off)
					}
					wg.Wait()
				}
				for _, off := range coldOffsets {
					if !slots[off].skipped && plainBlocksHaveText(slots[off].blocks) {
						textCacheFile := sectionSearchCacheFilename(start + off)
						stInfo := slots[off].writtenInfo
						if stInfo == nil {
							stInfo, _ = reader.statFile(textCacheFile)
						}
						if stInfo != nil &&
							(slots[off].prevTextInfo == nil ||
								!os.SameFile(slots[off].prevTextInfo, stInfo) ||
								slots[off].prevTextInfo.Size() != stInfo.Size()) {
							e.searchBlocks.put(book.ID, cacheKey, textCacheFile, stInfo, slots[off].blocks)
						}
					}
				}
			}

			for off := range batchN {
				if err := ctx.Err(); err != nil {
					releaseSlotGrams(batchN)
					searchErr = err
					return
				}
				i := start + off
				secMeta := manifest.Sections[i]
				slot := slots[off]

				if truncated {
					break
				}
				if slot.rejected {
					if libCollector != nil && libAllSectionsClean {
						libAllSectionsClean = false
						libCollector.MarkIncomplete()
					}
					hasText = hasText || slot.filter.hasText
					if err := emitSection(i, secMeta, nil); err != nil {
						releaseSlotGrams(batchN)
						searchErr = err
						return
					}
					continue
				}
				if slot.skipped {
					skipped++
					if libCollector != nil && libAllSectionsClean {
						libAllSectionsClean = false
						libCollector.MarkIncomplete()
					}
				}
				blocks := slot.blocks
				var items []SearchMatchItem
				knownHasText := slot.builtFilter != nil
				if knownHasText {
					hasText = hasText || slot.builtFilter.hasText
				}
				for blockIndex, blk := range blocks {
					if !knownHasText && !hasText {
						hasText = strings.TrimSpace(blk.Text) != ""
					}
					for m := range matcher.matches(blk.Text) {
						hasText = true
						block := float64(blockIndex) + float64(m.StartByte)/float64(len(blk.Text))
						within := block / float64(len(blocks))
						items = append(items, SearchMatchItem{
							CFI:      fmt.Sprintf("zr:v1:sec=%d&blk=%d&off=%d&src=1&eblk=%d&eoff=%d", i, blk.Index, m.StartUTF16, blk.Index, m.EndUTF16),
							Excerpt:  buildSearchExcerpt(blk.Text, m.StartByte, m.EndByte),
							Position: secMeta.StartFrac + within*(secMeta.EndFrac-secMeta.StartFrac),
						})
						if totalMatches+len(items) >= limit {
							truncated = true
							break
						}
					}
					if truncated {
						break
					}
				}

				if !truncated {
					wantLibGrams := !slot.skipped && libCollector != nil && libAllSectionsClean
					if slot.builtFilter != nil {
						index.mergeSection(i, slot.builtFilter)
						if wantLibGrams {
							if slot.builtOverflow {
								libCollector.MarkOverflowed()
							} else if slot.builtGrams != nil {
								libCollector.MergeGrams(*slot.builtGrams)
							}
						}
					} else if slot.filter == nil && blocks != nil {
						builtFilter, builtGrams, builtOverflow, recErr := buildSectionFilterAndGrams(
							ctx, blocks, wantLibGrams && !libCollector.Overflowed(), defaultMaxGramsPerBook,
						)
						if recErr != nil {
							releaseSlotGrams(batchN)
							searchErr = recErr
							return
						}
						index.mergeSection(i, builtFilter)
						if wantLibGrams {
							if builtOverflow {
								libCollector.MarkOverflowed()
							} else if builtGrams != nil {
								libCollector.MergeGrams(*builtGrams)
							}
						}
						releaseGramSlice(builtGrams)
					} else if wantLibGrams {
						libCollector.AddPlainBlocks(blocks)
					}
				}
				if err := emitSection(i, secMeta, items); err != nil {
					releaseSlotGrams(batchN)
					searchErr = err
					return
				}
			}
			releaseSlotGrams(batchN)
		}
	})
	if searchErr != nil {
		e.maybePersistSearchIndex(index, cacheKey, false, false)
		return searchErr
	}
	e.maybePersistSearchIndex(index, cacheKey, false, false)
	if libCollector != nil && libAllSectionsClean && !truncated && skipped == 0 && ctx.Err() == nil {
		e.libIndex.UpsertBook(book.ID, libVersionTag, format, totalSections, libCollector)
	}

	return emit(ContentSearchEvent{
		Type:      "done",
		Total:     &totalMatches,
		Truncated: &truncated,
		Skipped:   skipped,
		HasText:   hasText,
	})
}

func (e *Engine) hasCompleteLibraryIndexBook(bookID, versionTag string) bool {
	if e == nil || e.libIndex == nil || bookID == "" || versionTag == "" {
		return false
	}
	e.libIndex.mu.RLock()
	rec, ok := e.libIndex.books[bookID]
	complete := ok && rec.complete && rec.versionTag == versionTag
	e.libIndex.mu.RUnlock()
	return complete
}

// PrepareLibrarySearchPlan prepares a reusable query plan against the library
// inverted index for a single cross-book search request.
func (e *Engine) PrepareLibrarySearchPlan(query string) *LibrarySearchPlan {
	if e == nil || e.libIndex == nil {
		return &LibrarySearchPlan{plan: &libraryQueryPlan{conservativeAll: true}}
	}
	return &LibrarySearchPlan{plan: e.libIndex.PrepareQuery(query)}
}

// ClassifyBookForLibrarySearch classifies a book in O(1) using a prepared plan.
// Unhashed or unindexed books conservatively return LibrarySearchUnindexed.
func (e *Engine) ClassifyBookForLibrarySearch(plan *LibrarySearchPlan, book *models.Book) LibrarySearchDecision {
	if e == nil || e.libIndex == nil || plan == nil || plan.plan == nil ||
		book == nil || strings.TrimSpace(book.ContentHash) == "" {
		return LibrarySearchUnindexed
	}
	versionTag := BookVersionTag(book.ContentHash, 0, time.Time{})
	switch e.libIndex.ClassifyBook(plan.plan, book.ID, versionTag) {
	case libraryIndexNoText:
		return LibrarySearchNoText
	case libraryIndexNoMatch:
		return LibrarySearchNoMatch
	case libraryIndexCandidate:
		return LibrarySearchCandidate
	default:
		return LibrarySearchUnindexed
	}
}

// ClassifyBooksForLibrarySearch classifies a slice of books under a single
// inverted-index read lock with zero heap allocations per book.
func (e *Engine) ClassifyBooksForLibrarySearch(
	plan *LibrarySearchPlan,
	books []models.Book,
	out []LibrarySearchDecision,
) []LibrarySearchDecision {
	out = slices.Grow(out[:0], len(books))[:len(books)]
	if e == nil || e.libIndex == nil || plan == nil || plan.plan == nil {
		for i := range out {
			out[i] = LibrarySearchUnindexed
		}
		return out
	}
	p := plan.plan
	idx := e.libIndex
	idx.mu.RLock()
	defer idx.mu.RUnlock()

	stalePlan := p.conservativeAll || p.compactEpoch != idx.compactEpoch
	var (
		hashBuf [256]byte
		hexBuf  [32]byte
	)
	for i := range books {
		b := &books[i]
		if b.ID == "" || strings.TrimSpace(b.ContentHash) == "" {
			out[i] = LibrarySearchUnindexed
			continue
		}
		rec, ok := idx.books[b.ID]
		if !ok || !rec.complete {
			out[i] = LibrarySearchUnindexed
			continue
		}
		var sum [sha256.Size]byte
		if len(b.ContentHash)+5 <= len(hashBuf) {
			copy(hashBuf[:5], "hash:")
			n := 5 + copy(hashBuf[5:], b.ContentHash)
			sum = sha256.Sum256(hashBuf[:n])
		} else {
			h := sha256.New()
			_, _ = h.Write([]byte("hash:"))
			_, _ = io.WriteString(h, b.ContentHash)
			h.Sum(sum[:0])
		}
		hex.Encode(hexBuf[:], sum[:16])
		if rec.versionTag != string(hexBuf[:]) {
			out[i] = LibrarySearchUnindexed
			continue
		}
		if !rec.hasText {
			out[i] = LibrarySearchNoText
			continue
		}
		if stalePlan || rec.docID > p.maxDocID {
			out[i] = LibrarySearchCandidate
			continue
		}
		if !p.hasAnyCandidate || rec.docID == 0 {
			out[i] = LibrarySearchNoMatch
			continue
		}
		wordIdx := int(rec.docID >> 6)
		if wordIdx < len(p.candidateBits) && (p.candidateBits[wordIdx]&(1<<(rec.docID&63))) != 0 {
			out[i] = LibrarySearchCandidate
		} else {
			out[i] = LibrarySearchNoMatch
		}
	}
	return out
}

// FlushLibrarySearchIndex atomically flushes pending inverted-index updates to disk.
func (e *Engine) FlushLibrarySearchIndex() error {
	if e == nil || e.libIndex == nil {
		return nil
	}
	return e.libIndex.Flush()
}

// LibrarySearchIndexStats returns current statistics for the library inverted index.
func (e *Engine) LibrarySearchIndexStats() LibrarySearchIndexStats {
	if e == nil || e.libIndex == nil {
		return LibrarySearchIndexStats{}
	}
	s := e.libIndex.Stats()
	return LibrarySearchIndexStats{
		IndexedBooks:         s.IndexedBooks,
		ActiveBooks:          s.ActiveBooks,
		NoTextBooks:          s.NoTextBooks,
		IncompleteBooks:      s.IncompleteBooks,
		Tombstones:           s.Tombstones,
		TermCount:            s.TermCount,
		PostingBytes:         s.PostingBytes,
		EstimatedMemoryBytes: s.EstimatedMemoryBytes,
		CorruptFallbackCount: s.CorruptFallbackCount,
		DiskBytes:            s.DiskBytes,
		Compactions:          s.Compactions,
		Flushes:              s.Flushes,
	}
}

// IndexBookForLibrarySearch indexes all sections/pages of a single book into the
// persistent cross-book inverted index while reusing existing disk cache entries
// (sec-N-search.json, pdf-pN-text.json, pdf-pN-search.json, mobi-index.bin).
// If canceled or if any section fails to decode, the book is left unindexed so
// library searches conservatively fall back to full scanning.
func (e *Engine) IndexBookForLibrarySearch(
	ctx context.Context,
	book *models.Book,
	openFile func() (*os.File, error),
) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if e == nil || e.libIndex == nil || book == nil {
		return nil
	}
	contentHash := strings.TrimSpace(book.ContentHash)
	if contentHash == "" {
		return nil
	}
	versionTag := BookVersionTag(contentHash, 0, time.Time{})
	if e.hasCompleteLibraryIndexBook(book.ID, versionTag) {
		return nil
	}

	format := strings.ToLower(strings.TrimSpace(book.Format))
	if format == "cbz" {
		e.libIndex.UpsertBook(book.ID, versionTag, format, 0, newLibraryBookGramCollector())
		return nil
	}
	switch format {
	case "epub", "mobi", "azw3", "pdf":
	default:
		return ErrUnsupportedFormat
	}

	if openFile == nil {
		return fmt.Errorf("missing book opener")
	}
	cacheKey := bookCacheKey(book.ID, contentHash, 0, time.Time{})

	// Check if manifest.json is already cached without touching disk LRU or
	// writing new render-cache files during background library indexing.
	var (
		totalSections int
		hasManifest   bool
	)
	var cachedManifest BookManifest
	if e.cache.readJSON(cacheKey, "manifest.json", &cachedManifest, false, func() bool {
		return cachedManifest.BookID == book.ID && cachedManifest.ContentHash == contentHash &&
			cachedManifest.Format == format && len(cachedManifest.Sections) > 0
	}) {
		totalSections = len(cachedManifest.Sections)
		hasManifest = true
	}

	var (
		openedFile *os.File
		fileInfo   os.FileInfo
	)
	defer func() {
		if openedFile != nil {
			_ = openedFile.Close()
		}
	}()
	ensureFile := func() (*os.File, os.FileInfo, error) {
		if openedFile != nil {
			return openedFile, fileInfo, nil
		}
		f, openErr := openFile()
		if openErr != nil {
			return nil, nil, openErr
		}
		st, statErr := f.Stat()
		if statErr != nil {
			_ = f.Close()
			return nil, nil, statErr
		}
		openedFile = f
		fileInfo = st
		return openedFile, fileInfo, nil
	}

	collector := newLibraryBookGramCollector()
	defer collector.Release()

	if format == "pdf" {
		if !hasManifest {
			f, info, openErr := ensureFile()
			if openErr != nil {
				return openErr
			}
			err := e.pdf.withSearchDocument(withPDFBookID(ctx, book.ID), f, info.Size(), func(instance pdfium.Pdfium, doc *responses.OpenDocument) error {
				countRes, countErr := instance.FPDF_GetPageCount(&requests.FPDF_GetPageCount{
					Document: doc.Document,
				})
				if countErr != nil {
					return countErr
				}
				if countRes == nil || countRes.PageCount <= 0 {
					return fmt.Errorf("pdf has no pages")
				}
				if countRes.PageCount > pdfMaxPages {
					return fmt.Errorf("pdf page count %d exceeds limit %d", countRes.PageCount, pdfMaxPages)
				}
				totalSections = countRes.PageCount
				for pageIdx := range totalSections {
					if err := ctx.Err(); err != nil {
						return err
					}
					if collector.Overflowed() {
						return nil
					}
					plain, plainErr := extractPagePlainTextFromDoc(instance, doc, pageIdx)
					if ctx.Err() != nil {
						return ctx.Err()
					}
					if plainErr != nil {
						return plainErr
					}
					collector.AddText(plain)
				}
				return nil
			})
			if err != nil {
				return err
			}
			if err := ctx.Err(); err != nil {
				return err
			}
			e.libIndex.UpsertBook(book.ID, versionTag, format, totalSections, collector)
			return nil
		}

		type missingPDFPage struct {
			page           int
			sawEmptyText   bool
			sawEmptySearch bool
		}
		var missingPages []missingPDFPage
		e.cache.withBookReader(cacheKey, func(reader *diskCacheBookReader) {
			for i := range totalSections {
				if ctx.Err() != nil || collector.Overflowed() {
					return
				}
				textFile := pdfTextCacheFilename(i)
				var (
					spans        []PlainBlock
					hit          bool
					sawEmptyText bool
				)
				if stInfo, ok := reader.statFile(textFile); ok {
					if cachedSpans, ok := e.searchBlocks.get(cacheKey, textFile, stInfo); ok {
						if plainBlocksHaveText(cachedSpans) {
							spans = cachedSpans
							hit = true
						} else {
							sawEmptyText = true
						}
					}
				}
				if !hit && !sawEmptyText {
					var cached struct {
						Page  int          `json:"page"`
						Spans []PlainBlock `json:"spans"`
					}
					cached.Page = -1
					if readInfo, ok := reader.readSearchJSONWithInfo(textFile, &cached); ok &&
						cached.Page == i && cached.Spans != nil {
						if plainBlocksHaveText(cached.Spans) {
							e.searchBlocks.put(book.ID, cacheKey, textFile, readInfo, cached.Spans)
							spans = cached.Spans
							hit = true
						} else {
							sawEmptyText = true
						}
					}
				}
				if hit {
					collector.AddPlainBlocks(spans)
					continue
				}
				plain := pdfSearchText{Page: -1}
				var sawEmptySearch bool
				if reader.readSearchJSON(pdfSearchFilename(i), &plain) &&
					plain.Page == i && plain.Text != nil {
					if strings.TrimSpace(*plain.Text) != "" {
						collector.AddText(*plain.Text)
						if !sawEmptyText {
							continue
						}
					} else {
						sawEmptySearch = true
					}
				}
				missingPages = append(missingPages, missingPDFPage{
					page:           i,
					sawEmptyText:   sawEmptyText,
					sawEmptySearch: sawEmptySearch,
				})
			}
		})
		if err := ctx.Err(); err != nil {
			return err
		}
		if len(missingPages) > 0 && !collector.Overflowed() {
			f, info, openErr := ensureFile()
			if openErr != nil {
				return openErr
			}
			err := e.pdf.withSearchDocument(withPDFBookID(ctx, book.ID), f, info.Size(), func(instance pdfium.Pdfium, doc *responses.OpenDocument) error {
				pageCount := -1
				for _, mp := range missingPages {
					if err := ctx.Err(); err != nil {
						return err
					}
					if collector.Overflowed() {
						return nil
					}
					plain, plainErr := extractPagePlainTextFromDoc(instance, doc, mp.page)
					if ctx.Err() != nil {
						return ctx.Err()
					}
					if plainErr != nil {
						return plainErr
					}
					collector.AddText(plain)
					if strings.TrimSpace(plain) == "" {
						continue
					}
					if mp.sawEmptySearch {
						plainCopy := plain
						_ = e.cache.WriteJSON(cacheKey, pdfSearchFilename(mp.page), &pdfSearchText{
							Page: mp.page,
							Text: &plainCopy,
						})
						e.searchIndexes.purge(book.ID)
						e.searchSummaries.purge(book.ID)
					}
					if mp.sawEmptyText {
						if pageCount < 0 {
							if countRes, countErr := instance.FPDF_GetPageCount(&requests.FPDF_GetPageCount{
								Document: doc.Document,
							}); countErr == nil && countRes != nil {
								pageCount = countRes.PageCount
							}
						}
						var (
							extracted  *RenderedPDFPageText
							extractErr error
						)
						if pageCount >= 0 {
							extracted, extractErr = extractPageTextFromDocWithCount(ctx, instance, doc, mp.page, pageCount)
						} else {
							extracted, extractErr = extractPageTextFromDoc(ctx, instance, doc, mp.page)
						}
						if ctx.Err() != nil {
							return ctx.Err()
						}
						if extractErr != nil {
							return extractErr
						}
						if extracted != nil && len(extracted.Spans) > 0 {
							collector.AddPDFSpans(extracted.Spans)
							textFile := pdfTextCacheFilename(mp.page)
							if encoded, encErr := encodeCacheJSON(extracted); encErr == nil {
								if e.cache.WriteBytes(cacheKey, textFile, encoded) == nil {
									e.hot.put(book.ID, cacheKey, textFile, "", encoded)
									e.validatedCache.purge(book.ID)
									e.searchBlocks.purge(book.ID)
								}
							}
						}
						e.searchIndexes.purge(book.ID)
						e.searchSummaries.purge(book.ID)
					}
				}
				return nil
			})
			if err != nil {
				return err
			}
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		e.libIndex.UpsertBook(book.ID, versionTag, format, totalSections, collector)
		return nil
	}

	// Reflow formats (EPUB / MOBI / AZW3).
	var (
		openedEPUB *epubBook
		openedMOBI *mobiSections
		indexErr   error
	)
	ensureReflow := func() error {
		f, info, openErr := ensureFile()
		if openErr != nil {
			return openErr
		}
		switch format {
		case "epub":
			if openedEPUB != nil {
				return nil
			}
			if pkgCache := e.epubPackages.get(cacheKey, info); pkgCache != nil {
				openedEPUB = pkgCache.asEPUBBook(f, info.Size())
				return nil
			}
			var (
				pkgCache *epubPackageCache
				openErr  error
			)
			openedEPUB, pkgCache, openErr = openEPUBBookWithCache(f, info.Size(), cacheKey, book.ID, info)
			if openErr != nil {
				return openErr
			}
			e.epubPackages.put(pkgCache)
			e.epubResources.put(pkgCache.index)
			return nil
		case "mobi", "azw3":
			if openedMOBI != nil {
				return nil
			}
			var readErr error
			openedMOBI, readErr = e.mobiText.readWithCache(e.cache, cacheKey, book, f, info)
			return readErr
		default:
			return ErrUnsupportedFormat
		}
	}

	if !hasManifest {
		if err := ensureReflow(); err != nil {
			return err
		}
		switch format {
		case "epub":
			totalSections = len(openedEPUB.spinePaths)
		case "mobi", "azw3":
			if openedMOBI.isKF8 {
				totalSections = len(openedMOBI.kf8Secs)
			} else {
				totalSections = len(openedMOBI.mobi6Sections)
			}
		}
		if totalSections == 0 {
			e.libIndex.UpsertBook(book.ID, versionTag, format, 0, collector)
			return nil
		}
	}

	e.cache.withBookReader(cacheKey, func(reader *diskCacheBookReader) {
		for i := range totalSections {
			if err := ctx.Err(); err != nil {
				indexErr = err
				return
			}
			if collector.Overflowed() {
				return
			}
			textCacheFile := sectionSearchCacheFilename(i)
			cacheFile := sectionCacheFilename(i)
			var (
				blocks        []PlainBlock
				hit           bool
				sawEmptyCache bool
				prevTextInfo  os.FileInfo
			)
			if stInfo, ok := reader.statFile(textCacheFile); ok {
				prevTextInfo = stInfo
				if cached, ok := e.searchBlocks.get(cacheKey, textCacheFile, stInfo); ok {
					if plainBlocksHaveText(cached) {
						blocks = cached
						hit = true
					} else {
						sawEmptyCache = true
					}
				}
			}
			if !hit && !sawEmptyCache {
				if secInfo, ok := reader.readSearchJSONWithInfo(textCacheFile, &blocks); ok {
					prevTextInfo = secInfo
					if plainBlocksHaveText(blocks) {
						e.searchBlocks.put(book.ID, cacheKey, textCacheFile, secInfo, blocks)
						hit = true
					} else {
						blocks = nil
						sawEmptyCache = true
					}
				}
			}
			if !hit && !sawEmptyCache {
				if legInfo, ok := reader.statFile(cacheFile); ok {
					if cached, ok := e.searchBlocks.get(cacheKey, cacheFile, legInfo); ok {
						if plainBlocksHaveText(cached) {
							blocks = cached
							hit = true
						} else {
							sawEmptyCache = true
						}
					}
				}
			}
			if !hit && !sawEmptyCache {
				var cached struct {
					Section struct {
						Index      int `json:"index"`
						BlockCount int `json:"block_count"`
					} `json:"section"`
					Blocks []PlainBlock `json:"blocks"`
				}
				cached.Section.Index = -1
				cached.Section.BlockCount = -1
				if legInfo, ok := reader.readSearchJSONWithInfo(cacheFile, &cached); ok &&
					cached.Section.Index == i && cached.Blocks != nil && len(cached.Blocks) == cached.Section.BlockCount {
					if plainBlocksHaveText(cached.Blocks) {
						blocks = cached.Blocks
						e.searchBlocks.put(book.ID, cacheKey, cacheFile, legInfo, blocks)
						hit = true
					} else {
						sawEmptyCache = true
					}
				}
			}
			if !hit {
				if err := ensureReflow(); err != nil {
					indexErr = err
					return
				}
				var (
					rawHTML string
					readErr error
				)
				switch format {
				case "epub":
					rawHTML, readErr = openedEPUB.readSectionHTML(i)
				case "mobi", "azw3":
					rawHTML, readErr = openedMOBI.sectionPlainHTML(i)
				}
				if readErr != nil {
					indexErr = readErr
					return
				}
				blocks, readErr = indexChapterText(rawHTML)
				if readErr != nil {
					indexErr = readErr
					return
				}
				if sawEmptyCache && plainBlocksHaveText(blocks) {
					if e.cache.WriteJSON(cacheKey, textCacheFile, blocks) == nil {
						if newInfo, ok := reader.statFile(textCacheFile); ok &&
							(prevTextInfo == nil || !os.SameFile(prevTextInfo, newInfo) || prevTextInfo.Size() != newInfo.Size()) {
							e.searchBlocks.put(book.ID, cacheKey, textCacheFile, newInfo, blocks)
						}
					}
					e.searchIndexes.purge(book.ID)
					e.searchSummaries.purge(book.ID)
				}
			}
			collector.AddPlainBlocks(blocks)
		}
	})
	if indexErr != nil {
		return indexErr
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	e.libIndex.UpsertBook(book.ID, versionTag, format, totalSections, collector)
	return nil
}
