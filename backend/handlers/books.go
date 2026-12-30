package handlers

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"iter"
	"log/slog"
	"math"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/gin-gonic/gin"

	"z-reader/backend/bookrender"
	"z-reader/backend/config"
	"z-reader/backend/internal/singleflight"
	"z-reader/backend/logger"
	"z-reader/backend/models"
	"z-reader/backend/response"
	"z-reader/backend/storage"
)

var supportedBookFormats = map[string]string{
	".epub": "epub",
	".mobi": "mobi",
	".azw3": "azw3",
	".pdf":  "pdf",
	".cbz":  "cbz",
}

const (
	maxEPUBMetadataBytes              = 2 * 1024 * 1024
	maxEPUBCoverBytes                 = 10 * 1024 * 1024
	maxCoverUploadBytes               = 10 * 1024 * 1024
	maxEPUBArchiveEntries             = 10000
	maxEPUBExpandedBytes        int64 = 512 * 1024 * 1024
	multipartOverhead                 = 1 * 1024 * 1024
	bookFileCacheMaxAge               = 60 * 60
	bookCoverCacheMaxAge              = 24 * 60 * 60
	coverThumbnailMaxWidth            = 320
	coverThumbnailMaxPixels           = 40 * 1024 * 1024
	coverCacheMaxConcurrency          = 4
	contentSearchMaxConcurrency       = 4
	contentSearchTimeout              = 2 * time.Minute
	longRequestTimeout                = 10 * time.Minute
	maxBookTitleRunes                 = 500
	maxBookAuthorRunes                = 500
	maxSeriesRunes                    = 100
	maxSeriesIndex                    = 999999
	maxTagRunes                       = 50
	maxBookTags                       = 20
	maxBatchBookIDs                   = 500
	maxBookSearchQueryRunes           = 200
)

type BooksHandler struct {
	cfg                  *config.Config
	db                   *storage.DB
	renderEngine         *bookrender.Engine
	processor            *bookProcessor
	legacyHashes         *legacyHashBackfill
	coverThumbFlights    singleflight.Group[*models.Book]
	coverExtractFlights  singleflight.Group[extractedCoverResult]
	coverCacheMu         sync.Mutex
	coverCacheClosed     bool
	coverCacheSem        chan struct{}
	contentSearchSem     chan struct{}
	reparseQueue         *reparseQueue
	coverCacheStop       chan struct{}
	coverCacheDone       chan struct{}
	coverCacheWG         sync.WaitGroup
	uploadRootMu         sync.RWMutex
	uploadRoot           *os.Root
	uploadRootInfo       os.FileInfo
	uploadRootPath       string
	renderCloseOnce      sync.Once
	renderCloseErr       error
	extractBookPreviewFn func(*os.File, string) (*epubMetadata, []byte, string, error)
	summaryCacheMu       sync.RWMutex
	summaryCacheRev      uint64
	summaryCacheETag     string
	summaryCacheJSON     []byte
}

type bookCursorPageResponse struct {
	Books      []models.Book                `json:"books"`
	NextCursor string                       `json:"next_cursor,omitempty"`
	Progress   *map[string]*models.Progress `json:"progress,omitempty"`
}

func (h *BooksHandler) bookProgressMap(books []models.Book) *map[string]*models.Progress {
	if len(books) == 0 {
		empty := map[string]*models.Progress{}
		return &empty
	}
	ids := make([]string, len(books))
	for i := range books {
		ids[i] = books[i].ID
	}
	items, err := h.db.ListProgressForBooks(storage.PersonalLibrary, ids)
	if err != nil {
		logger.Warn("Failed to embed reading progress in book page", slog.Any("error", err))
		return nil
	}
	result := make(map[string]*models.Progress, len(items))
	for i := range items {
		item := items[i]
		result[item.BookID] = &item
	}
	return &result
}

func NewBooksHandler(cfg *config.Config, db *storage.DB) *BooksHandler {
	var cacheDir string
	var cacheMax int64
	if cfg != nil {
		cacheDir = cfg.RenderCacheDir
		cacheMax = cfg.RenderCacheMaxBytes
	}
	handler := &BooksHandler{
		cfg:              cfg,
		db:               db,
		renderEngine:     bookrender.NewEngine(cacheDir, cacheMax),
		coverCacheSem:    make(chan struct{}, coverCacheMaxConcurrency),
		contentSearchSem: make(chan struct{}, contentSearchMaxConcurrency),
		coverCacheStop:   make(chan struct{}),
	}
	handler.legacyHashes = newLegacyHashBackfill(handler)
	handler.processor = newBookProcessor(handler)
	handler.processor.start()
	if db != nil {
		handler.reparseQueue = newReparseQueue(handler)
	}
	return handler
}

func validReadingStatus(value string) bool {
	switch value {
	case "", "unread", "reading", "finished":
		return true
	}
	return false
}

func requestedBookFilter(c *gin.Context) (storage.BookFilter, bool) {
	filter := storage.BookFilter{
		Category:      requestedBookCategory(c),
		Series:        strings.TrimSpace(c.Query("series")),
		Tag:           strings.TrimSpace(c.Query("tag")),
		ReadingStatus: c.Query("reading_status"),
	}
	if !validSeries(filter.Series) || filter.Tag != "" && !validTag(filter.Tag) {
		response.BadRequest(c, "系列或标签筛选无效")
		return filter, false
	}
	if !validReadingStatus(filter.ReadingStatus) {
		response.BadRequest(c, "阅读状态无效")
		return filter, false
	}
	switch c.Query("favorite") {
	case "true":
		filter.Favorite = true
	case "", "false":
	default:
		response.BadRequest(c, "收藏筛选无效")
		return filter, false
	}
	return filter, true
}

func (h *BooksHandler) List(c *gin.Context) {
	_, hasCursor := c.GetQuery("cursor")
	_, hasLimit := c.GetQuery("limit")
	sortValue, hasSort := c.GetQuery("sort")
	filter, ok := requestedBookFilter(c)
	if !ok {
		return
	}
	if hasCursor || hasLimit || hasSort || filter != (storage.BookFilter{}) {
		limit, ok := parseBookPageLimit(c)
		if !ok {
			return
		}

		books, nextCursor, err := h.db.ListBooksBySortedCursor(
			storage.PersonalLibrary, c.Query("cursor"), limit, sortValue, filter,
		)
		if err != nil {
			if errors.Is(err, storage.ErrInvalidBookCursor) {
				response.BadRequest(c, "分页游标无效，请刷新书架")
				return
			}
			response.InternalError(c, "获取书籍列表失败")
			return
		}
		normalizeBookFormats(books)
		c.JSON(http.StatusOK, bookCursorPageResponse{
			Books:      books,
			NextCursor: nextCursor,
			Progress:   h.bookProgressMap(books),
		})
		return
	}

	page, pageErr := strconv.Atoi(c.DefaultQuery("page", "0"))
	pageSize, sizeErr := strconv.Atoi(c.DefaultQuery("page_size", "0"))
	if pageErr != nil || sizeErr != nil || page < 0 || pageSize < 0 {
		response.BadRequest(c, "page 和 page_size 必须是非负整数")
		return
	}
	pageSize = min(pageSize, 100)
	if pageSize > 0 && page == 0 {
		page = 1
	}
	if page > 0 && pageSize == 0 {
		pageSize = 20
	}

	books, err := h.db.ListBooksPaginated(storage.PersonalLibrary, page, pageSize)
	if err != nil {
		response.InternalError(c, "获取书籍列表失败")
		return
	}

	normalizeBookFormats(books)

	c.JSON(http.StatusOK, books)
}

func (h *BooksHandler) Summary(c *gin.Context) {
	rev := h.db.SummaryRevision()
	var (
		etag    string
		payload []byte
	)
	if rev > 0 {
		h.summaryCacheMu.RLock()
		if h.summaryCacheRev == rev && len(h.summaryCacheJSON) > 0 {
			etag = h.summaryCacheETag
			payload = h.summaryCacheJSON
		}
		h.summaryCacheMu.RUnlock()
	}
	if payload == nil {
		summary, resumeBook, err := h.db.GetBookLibrarySummaryAndResume(storage.PersonalLibrary)
		if err != nil {
			response.InternalError(c, "获取书架汇总失败")
			return
		}
		encoded, err := json.Marshal(struct {
			storage.BookLibrarySummary
			ResumeBook *storage.ResumeBook `json:"resume_book"`
		}{summary, resumeBook})
		if err != nil {
			response.InternalError(c, "获取书架汇总失败")
			return
		}
		payload = encoded
		etag = `"summary-` + strconv.FormatUint(rev, 16) + `-` + hashBytes(encoded)[:16] + `"`
		if rev > 0 && h.db.SummaryRevision() == rev {
			h.summaryCacheMu.Lock()
			if h.db.SummaryRevision() == rev {
				h.summaryCacheRev = rev
				h.summaryCacheETag = etag
				h.summaryCacheJSON = encoded
			}
			h.summaryCacheMu.Unlock()
		}
	}
	c.Header("Cache-Control", "private, no-cache")
	c.Header("ETag", etag)
	if checkIfNoneMatch(c, etag) {
		return
	}
	c.Data(http.StatusOK, "application/json; charset=utf-8", payload)
}

func (h *BooksHandler) Search(c *gin.Context) {
	query, ok := bookSearchQuery(c)
	if !ok {
		return
	}

	limit, ok := parseBookPageLimit(c)
	if !ok {
		return
	}

	filter, ok := requestedBookFilter(c)
	if !ok {
		return
	}
	books, nextCursor, err := h.db.SearchBooks(
		storage.PersonalLibrary,
		query,
		c.Query("cursor"),
		limit,
		c.Query("sort"),
		filter,
	)
	if err != nil {
		if errors.Is(err, storage.ErrInvalidBookCursor) {
			response.BadRequest(c, "分页游标无效，请刷新书架")
			return
		}
		response.InternalError(c, "搜索图书失败")
		return
	}
	normalizeBookFormats(books)
	c.JSON(http.StatusOK, bookCursorPageResponse{
		Books:      books,
		NextCursor: nextCursor,
		Progress:   h.bookProgressMap(books),
	})
}

func (h *BooksHandler) Get(c *gin.Context) {
	book, ok := h.loadBook(c, c.Param("id"))
	if !ok {
		return
	}

	book.Format = normalizeBookFormat(book.Format, book.Filename)
	c.JSON(http.StatusOK, book)
}

func (h *BooksHandler) Update(c *gin.Context) {
	id := c.Param("id")

	var req bookUpdateRequest
	if !bindJSON(c, &req, "请求内容无效") {
		return
	}

	if !req.Title.trimAndValidate(c, maxBookTitleRunes, "书名") ||
		!req.Author.trimAndValidate(c, maxBookAuthorRunes, "作者") ||
		!req.Category.normalizeCategory(c) || !req.normalizeCollections(c) {
		return
	}

	if req.ReadingStatus.Value != nil && !validReadingStatus(*req.ReadingStatus.Value) {
		response.BadRequest(c, "阅读状态无效")
		return
	}

	missingSeries := false
	book, err := h.db.UpdateBook(id, storage.PersonalLibrary, func(book *models.Book) bool {
		if req.Series.Set {
			book.Series = req.Series.Value
			if book.Series == "" {
				book.SeriesIndex = 0
			}
		}
		if req.SeriesIndex.Set {
			book.SeriesIndex = 0
			if req.SeriesIndex.Value != nil {
				if book.Series == "" {
					missingSeries = true
					return false
				}
				book.SeriesIndex = *req.SeriesIndex.Value
			}
		}
		if req.Tags.Set {
			book.Tags = req.Tags.Value
		}
		pending := book.ProcessingState == models.BookProcessingPending
		if req.Title.Value != nil {
			book.Title = *req.Title.Value
			book.TitleOrigin.MarkEdited()
			book.PendingTitleEdited = pending
		}
		if req.Author.Value != nil {
			book.Author = *req.Author.Value
			book.AuthorOrigin.MarkEdited()
			book.PendingAuthorEdited = pending
		}
		if req.Category.Set {
			book.Category = req.Category.Value
		}
		if req.ReadingStatus.Set {
			book.ReadingStatus = ""
			if req.ReadingStatus.Value != nil {
				book.ReadingStatus = *req.ReadingStatus.Value
			}
		}
		if req.Favorite != nil {
			book.Favorite = *req.Favorite
		}
		book.Format = normalizeBookFormat(book.Format, book.Filename)
		return true
	})
	if respondStorageError(c, err, "书籍不存在", "保存书籍失败") {
		return
	}
	if missingSeries {
		response.BadRequest(c, "填写系列序号前请先设置系列")
		return
	}
	c.JSON(http.StatusOK, book)
}

func (h *BooksHandler) Delete(c *gin.Context) {
	book, err := h.db.DeleteBook(c.Param("id"), storage.PersonalLibrary)
	if respondStorageError(c, err, "书籍不存在", "删除书籍失败") {
		return
	}

	h.removePublishedUploadFiles(book.Filename, book.CoverPath, book.CoverThumbPath)
	_ = h.renderEngine.PurgeBook(book.ID)
	c.JSON(http.StatusOK, gin.H{"message": "已删除"})
}

func (h *BooksHandler) BatchDelete(c *gin.Context) {
	var req batchBookIDsRequest
	if !bindJSON(c, &req, "请求内容无效") {
		return
	}
	ids, ok := validateBatchBookIDs(c, req.IDs, "请选择要删除的图书")
	if !ok {
		return
	}

	deletedBooks, err := h.db.DeleteBooksData(ids, storage.PersonalLibrary)
	if respondStorageError(c, err, "部分图书不存在", "删除图书失败") {
		return
	}

	deletedIDs := make([]string, 0, len(deletedBooks))
	files := make([]string, 0, len(deletedBooks)*3)
	for _, book := range deletedBooks {
		if book.Filename != "" {
			files = append(files, book.Filename)
		}
		if book.CoverPath != "" {
			files = append(files, book.CoverPath)
		}
		if book.CoverThumbPath != "" {
			files = append(files, book.CoverThumbPath)
		}
		deletedIDs = append(deletedIDs, book.ID)
	}
	if len(files) > 0 {
		h.removePublishedUploadFiles(files...)
	}
	_ = h.renderEngine.PurgeBooks(deletedIDs)

	c.JSON(http.StatusOK, gin.H{"deleted_ids": deletedIDs})
}

func (h *BooksHandler) GetFile(c *gin.Context) {
	book, ok := h.loadBook(c, c.Param("id"))
	if !ok {
		return
	}
	book.Format = normalizeBookFormat(book.Format, book.Filename)

	file, info, err := h.openUploadFile(book.Filename)
	if os.IsNotExist(err) {
		response.NotFound(c, "文件不存在")
		return
	}
	if err != nil {
		response.Forbidden(c, "文件访问被拒绝")
		return
	}
	defer file.Close()
	if rc := http.NewResponseController(c.Writer); rc != nil {
		_ = rc.SetWriteDeadline(time.Now().Add(longRequestTimeout))
	}
	h.setBookCache(c, bookFileCacheMaxAge)
	c.Header("X-Content-Type-Options", "nosniff")
	c.Header("Content-Security-Policy", "default-src 'none'; sandbox")
	c.Header("Content-Type", bookFormatContentType(book.Format))
	c.Header("Accept-Ranges", "bytes")
	download := c.Query("download")
	if download == "1" || strings.EqualFold(download, "true") {
		c.Header("Content-Disposition", formatBookDownloadDisposition(book.Title, book.ID, book.Format))
	}
	serveContentWithETag(c, info.Name(), info.ModTime(), book.ContentHash, file)
}

func formatBookDownloadDisposition(title, id, format string) string {
	sanitizeStem := func(raw string) string {
		var b strings.Builder
		b.Grow(len(raw))
		for _, r := range strings.TrimSpace(raw) {
			if unicode.IsControl(r) {
				continue
			}
			switch r {
			case '/', '\\', '"', ';':
				b.WriteByte('_')
			default:
				b.WriteRune(r)
			}
		}
		return strings.Trim(b.String(), " .")
	}

	stem := sanitizeStem(title)
	if stem == "" {
		stem = sanitizeStem(id)
	}
	if stem == "" {
		stem = "book"
	}

	ext := strings.ToLower(strings.TrimSpace(format))
	fullName := stem
	if ext != "" {
		fullName += "." + ext
	}

	var asciiBuilder strings.Builder
	for _, r := range stem {
		if r > unicode.MaxASCII || unicode.IsControl(r) || r == '"' || r == '\\' || r == ';' {
			asciiBuilder.WriteByte('_')
		} else {
			asciiBuilder.WriteRune(r)
		}
	}
	asciiStem := strings.Trim(asciiBuilder.String(), " .")
	if strings.Trim(asciiStem, "_ .") == "" {
		asciiStem = "book"
	}
	asciiName := asciiStem
	if ext != "" {
		asciiName += "." + ext
	}

	return fmt.Sprintf("attachment; filename=%q; filename*=UTF-8''%s", asciiName, url.PathEscape(fullName))
}

func bookFormatContentType(format string) string {
	switch strings.ToLower(strings.TrimSpace(format)) {
	case "epub":
		return "application/epub+zip"
	case "pdf":
		return "application/pdf"
	case "cbz":
		return "application/vnd.comicbook+zip"
	case "mobi":
		return "application/x-mobipocket-ebook"
	case "azw3":
		return "application/vnd.amazon.ebook"
	default:
		return "application/octet-stream"
	}
}

type optionalField[T any] struct {
	Set   bool
	Value T
}

func (o *optionalField[T]) UnmarshalJSON(data []byte) error {
	o.Set = true
	return json.Unmarshal(data, &o.Value)
}

type optionalString struct {
	optionalField[*string]
}

func (field *optionalString) trimAndValidate(c *gin.Context, limit int, label string) bool {
	if field.Value == nil {
		return true
	}
	value := strings.TrimSpace(*field.Value)
	if utf8.RuneCountInString(value) > limit {
		response.BadRequest(c, fmt.Sprintf("%s不能超过 %d 个字符", label, limit))
		return false
	}
	field.Value = &value
	return true
}

type bookUpdateRequest struct {
	Title         optionalString          `json:"title"`
	Author        optionalString          `json:"author"`
	Category      optionalString          `json:"category"`
	Series        optionalField[string]   `json:"series"`
	SeriesIndex   optionalField[*int]     `json:"series_index"`
	Tags          optionalField[[]string] `json:"tags"`
	ReadingStatus optionalString          `json:"reading_status"`
	Favorite      *bool                   `json:"favorite"`
}

func validSeries(value string) bool {
	return utf8.ValidString(value) && utf8.RuneCountInString(value) <= maxSeriesRunes &&
		strings.IndexFunc(value, unicode.IsControl) < 0
}

func validTag(value string) bool {
	return value != "" && utf8.ValidString(value) && utf8.RuneCountInString(value) <= maxTagRunes &&
		strings.IndexFunc(value, unicode.IsControl) < 0 && !strings.ContainsAny(value, ",，、")
}

func (req *bookUpdateRequest) normalizeCollections(c *gin.Context) bool {
	req.Series.Value = strings.TrimSpace(req.Series.Value)
	if !validSeries(req.Series.Value) {
		response.BadRequest(c, "系列名不能超过 100 个字符或包含控制字符")
		return false
	}
	if n := req.SeriesIndex.Value; n != nil && (*n < 1 || *n > maxSeriesIndex) {
		response.BadRequest(c, "系列序号须为 1 到 999999 的整数")
		return false
	}
	tags := req.Tags.Value[:0]
	for _, tag := range req.Tags.Value {
		tag = strings.TrimSpace(tag)
		if !validTag(tag) {
			response.BadRequest(c, "标签须为 1 到 50 个字符，不能包含逗号、顿号或控制字符")
			return false
		}
		if !slices.Contains(tags, tag) {
			if len(tags) == maxBookTags {
				response.BadRequest(c, "每本书最多可设置 20 个标签")
				return false
			}
			tags = append(tags, tag)
		}
	}
	req.Tags.Value = tags
	return true
}

type batchBookIDsRequest struct {
	IDs []string `json:"ids"`
}

type batchBookCategoryRequest struct {
	IDs      []string       `json:"ids"`
	Category optionalString `json:"category"`
}

func parseBookPageLimit(c *gin.Context) (int, bool) {
	limit := 20
	if value, ok := c.GetQuery("limit"); ok {
		parsed, err := strconv.Atoi(value)
		if err != nil || parsed <= 0 {
			response.BadRequest(c, "limit 必须是正整数")
			return 0, false
		}
		limit = parsed
	}
	return min(limit, 100), true
}

func validateBatchBookIDs(c *gin.Context, rawIDs []string, emptyMessage string) ([]string, bool) {
	ids := uniqueTrimmed(slices.Values(rawIDs), maxBatchBookIDs+1)
	if len(ids) == 0 {
		response.BadRequest(c, emptyMessage)
		return nil, false
	}
	if len(ids) > maxBatchBookIDs {
		response.BadRequest(c, "单次最多操作 500 本图书")
		return nil, false
	}
	return ids, true
}

func respondStorageError(c *gin.Context, err error, notFoundMsg, internalMsg string) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, storage.ErrNotFound) {
		response.NotFound(c, notFoundMsg)
	} else {
		response.InternalError(c, internalMsg)
	}
	return true
}

func (h *BooksHandler) loadBook(c *gin.Context, id string) (*models.Book, bool) {
	book, err := h.db.GetBookForUser(id, storage.PersonalLibrary)
	if err != nil {
		response.InternalError(c, "获取书籍失败")
		return nil, false
	}
	if book == nil {
		response.NotFound(c, "书籍不存在")
		return nil, false
	}
	return book, true
}

func normalizeBookFormats(books []models.Book) {
	for i := range books {
		books[i].Format = normalizeBookFormat(books[i].Format, books[i].Filename)
	}
}

func uniqueTrimmed(values iter.Seq[string], limit int) []string {
	seen := make(map[string]struct{})
	normalized := make([]string, 0)
	for value := range values {
		value = strings.TrimSpace(value)
		if value == "" {
			continue
		}
		if _, exists := seen[value]; exists {
			continue
		}
		seen[value] = struct{}{}
		normalized = append(normalized, value)
		if len(normalized) == limit {
			break
		}
	}
	return normalized
}

func normalizeBookFormat(format string, filename string) string {
	if format != "" {
		return format
	}
	return supportedBookFormats[strings.ToLower(filepath.Ext(filename))]
}

func (h *BooksHandler) removePublishedUploadFiles(names ...string) {
	h.db.CleanupUnreferencedUploads(func() { h.removeUploadFiles(names...) })
}

func (h *BooksHandler) removeUploadFiles(names ...string) {
	err := h.withUploadRoot(func(root *os.Root) error {
		for _, name := range names {
			if validUploadName(name) {
				if err := root.Remove(filepath.Clean(name)); err != nil && !os.IsNotExist(err) {
					logger.Warn("Failed to remove upload during cleanup", slog.Any("error", err))
				}
			}
		}
		return nil
	})
	if err != nil {
		logger.Warn("Failed to open upload directory during cleanup", slog.Any("error", err))
	}
}

func limitUploadBody(c *gin.Context, maxBytes int64) {
	if maxBytes <= 0 || c.Request == nil || c.Request.Body == nil {
		return
	}
	limit := min(maxBytes, math.MaxInt64-multipartOverhead) + multipartOverhead
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, limit)
}

func (h *BooksHandler) setBookCache(c *gin.Context, maxAgeSeconds int) {
	if h.cfg.AccessPassword != "" {
		isHTTPS := c.Request != nil && (c.Request.TLS != nil ||
			strings.EqualFold(strings.TrimSpace(c.GetHeader("X-Forwarded-Proto")), "https"))
		if isHTTPS && strings.TrimSpace(c.Query("v")) != "" {
			c.Header("Cache-Control", fmt.Sprintf("private, max-age=%d", maxAgeSeconds))
			return
		}
		c.Header("Cache-Control", "private, no-cache")
		return
	}
	c.Header("Cache-Control", fmt.Sprintf("private, max-age=%d", maxAgeSeconds))
}

func serveContentWithETag(c *gin.Context, name string, modTime time.Time, rawETag string, content io.ReadSeeker) {
	if rawETag != "" {
		c.Header("ETag", `"`+rawETag+`"`)
	}
	req := c.Request
	if req != nil {
		if values := req.Header.Values("If-None-Match"); len(values) > 1 {
			cloned := req.Clone(req.Context())
			cloned.Header.Set("If-None-Match", strings.Join(values, ", "))
			req = cloned
		}
	}
	http.ServeContent(c.Writer, req, name, modTime, content)
	if c.Writer.Status() == http.StatusNotModified {
		c.Writer.WriteHeaderNow()
	}
}

func hashBytes(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func validUploadName(name string) bool {
	return strings.TrimSpace(name) != "" && filepath.IsLocal(name) && filepath.Clean(name) != "."
}

func (h *BooksHandler) withUploadRoot(fn func(*os.Root) error) error {
	dir := filepath.Clean(h.cfg.UploadDir)
	info, err := os.Stat(dir)
	if err != nil {
		return err
	}
	if !info.IsDir() {
		return fmt.Errorf("upload directory is not a directory")
	}

	h.uploadRootMu.RLock()
	if h.uploadRoot != nil && h.uploadRootPath == dir && os.SameFile(h.uploadRootInfo, info) {
		err = fn(h.uploadRoot)
		h.uploadRootMu.RUnlock()
		return err
	}
	h.uploadRootMu.RUnlock()

	h.uploadRootMu.Lock()
	if h.uploadRoot != nil && (h.uploadRootPath != dir || !os.SameFile(h.uploadRootInfo, info)) {
		_ = h.uploadRoot.Close()
		h.uploadRoot = nil
		h.uploadRootInfo = nil
		h.uploadRootPath = ""
	}
	if h.uploadRoot == nil {
		opened, openErr := os.OpenRoot(dir)
		if openErr != nil {
			h.uploadRootMu.Unlock()
			return openErr
		}
		stat, statErr := opened.Stat(".")
		if statErr != nil || !os.SameFile(info, stat) {
			_ = opened.Close()
			h.uploadRootMu.Unlock()
			return fmt.Errorf("upload directory changed while opening")
		}
		h.uploadRoot = opened
		h.uploadRootInfo = stat
		h.uploadRootPath = dir
	}
	root := h.uploadRoot
	h.uploadRootMu.Unlock()

	h.uploadRootMu.RLock()
	if h.uploadRoot != root {
		h.uploadRootMu.RUnlock()
		return h.withUploadRoot(fn)
	}
	err = fn(root)
	h.uploadRootMu.RUnlock()
	return err
}

func (h *BooksHandler) closeUploadRoot() {
	h.uploadRootMu.Lock()
	if h.uploadRoot != nil {
		_ = h.uploadRoot.Close()
		h.uploadRoot = nil
		h.uploadRootInfo = nil
		h.uploadRootPath = ""
	}
	h.uploadRootMu.Unlock()
}

func (h *BooksHandler) openUploadFile(name string) (*os.File, os.FileInfo, error) {
	if !validUploadName(name) {
		return nil, nil, fmt.Errorf("invalid upload path")
	}
	cleaned := filepath.Clean(name)
	var (
		file *os.File
		info os.FileInfo
	)
	err := h.withUploadRoot(func(root *os.Root) error {
		var openErr error
		file, info, openErr = openUploadFileFromRoot(root, cleaned)
		return openErr
	})
	return file, info, err
}

func openUploadFileFromRoot(root *os.Root, cleaned string) (*os.File, os.FileInfo, error) {
	info, err := root.Lstat(cleaned)
	if err != nil {
		return nil, nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, nil, fmt.Errorf("upload is not a regular file")
	}
	file, err := root.Open(cleaned)
	if err != nil {
		return nil, nil, err
	}
	current, err := file.Stat()
	if err != nil || !os.SameFile(info, current) {
		file.Close()
		return nil, nil, fmt.Errorf("upload changed while opening file")
	}
	return file, current, nil
}

func openUploadFile(uploadDir, name string) (*os.File, os.FileInfo, error) {
	if !validUploadName(name) {
		return nil, nil, fmt.Errorf("invalid upload path")
	}
	root, err := os.OpenRoot(uploadDir)
	if err != nil {
		return nil, nil, err
	}
	defer root.Close()
	return openUploadFileFromRoot(root, filepath.Clean(name))
}
