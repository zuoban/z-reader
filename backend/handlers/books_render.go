package handlers

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/gin-gonic/gin"

	"z-reader/backend/bookrender"
	"z-reader/backend/logger"
	"z-reader/backend/models"
	"z-reader/backend/response"
)

func (h *BooksHandler) openBookForRender(c *gin.Context) (*models.Book, *os.File, os.FileInfo, bool) {
	book, ok := h.loadBook(c, c.Param("id"))
	if !ok {
		return nil, nil, nil, false
	}
	book.Format = normalizeBookFormat(book.Format, book.Filename)

	file, info, err := openUploadFile(h.cfg.UploadDir, book.Filename)
	if os.IsNotExist(err) {
		response.NotFound(c, "文件不存在")
		return nil, nil, nil, false
	}
	if err != nil {
		response.Forbidden(c, "文件访问被拒绝")
		return nil, nil, nil, false
	}
	return book, file, info, true
}

func renderEntityETag(book *models.Book, info os.FileInfo, suffix string) string {
	base := strings.TrimSpace(book.ContentHash)
	if len(base) > 16 {
		base = base[:16]
	}
	if base == "" && info != nil {
		base = fmt.Sprintf("%d-%d", info.Size(), info.ModTime().UnixNano())
	}
	return fmt.Sprintf(`"%s:%s"`, base, suffix)
}

func matchesIfNoneMatch(c *gin.Context, etag string) bool {
	if etag == "" || c.Request == nil {
		return false
	}
	for _, raw := range c.Request.Header.Values("If-None-Match") {
		for part := range strings.SplitSeq(raw, ",") {
			candidate := strings.TrimSpace(part)
			if candidate == "*" || candidate == etag || candidate == "W/"+etag {
				return true
			}
		}
	}
	return false
}

func writeRenderNotModified(c *gin.Context, etag string) {
	c.Header("ETag", etag)
	c.Status(http.StatusNotModified)
	c.Writer.WriteHeaderNow()
}

func checkIfNoneMatch(c *gin.Context, etag string) bool {
	if !matchesIfNoneMatch(c, etag) {
		return false
	}
	writeRenderNotModified(c, etag)
	return true
}

func respondRenderError(c *gin.Context, err error, fallbackMsg string) {
	c.Header("Cache-Control", "no-store")
	switch {
	case errors.Is(err, bookrender.ErrSectionNotFound):
		response.NotFound(c, "章节不存在")
	case errors.Is(err, bookrender.ErrPageNotFound):
		response.NotFound(c, "页面不存在")
	case errors.Is(err, bookrender.ErrResourceNotFound):
		response.NotFound(c, "资源不存在")
	case errors.Is(err, bookrender.ErrUnsupportedFormat):
		response.BadRequest(c, "当前书籍格式不支持该操作")
	default:
		response.InternalError(c, fallbackMsg)
	}
}

func renderManifestETag(book *models.Book, info os.FileInfo) string {
	metaSum := sha256.Sum256([]byte(book.Title + "\x00" + book.Author))
	return renderEntityETag(book, info, fmt.Sprintf("manifest-%s-meta-%s", bookrender.SchemaVersion(), hex.EncodeToString(metaSum[:8])))
}

func (h *BooksHandler) GetManifest(c *gin.Context) {
	book, file, info, ok := h.openBookForRender(c)
	if !ok {
		return
	}
	defer file.Close()

	etag := renderManifestETag(book, info)
	c.Header("Cache-Control", "private, no-cache")
	if checkIfNoneMatch(c, etag) {
		return
	}

	manifest, err := h.renderEngine.GetManifest(book, file)
	if err != nil {
		respondRenderError(c, err, "解析书籍目录失败")
		return
	}

	result := *manifest
	result.Title = book.Title
	result.Author = book.Author
	c.Header("ETag", etag)
	c.JSON(http.StatusOK, result)
}

func (h *BooksHandler) GetSection(c *gin.Context) {
	index, err := strconv.Atoi(c.Param("index"))
	if err != nil || index < 0 {
		response.BadRequest(c, "章节序号无效")
		return
	}

	book, file, info, ok := h.openBookForRender(c)
	if !ok {
		return
	}
	defer file.Close()

	etag := renderEntityETag(book, info, fmt.Sprintf("sec-%d-%s", index, bookrender.SchemaVersion()))
	h.setBookCache(c, bookFileCacheMaxAge)
	if checkIfNoneMatch(c, etag) {
		return
	}

	section, err := h.renderEngine.GetSection(book, file, index)
	if err != nil {
		respondRenderError(c, err, "渲染章节失败")
		return
	}

	c.Header("ETag", etag)
	c.JSON(http.StatusOK, section)
}

func (h *BooksHandler) GetResource(c *gin.Context) {
	relPath := strings.TrimPrefix(c.Param("filepath"), "/")
	if strings.TrimSpace(relPath) == "" {
		response.BadRequest(c, "缺少资源路径")
		return
	}

	book, file, info, ok := h.openBookForRender(c)
	if !ok {
		return
	}
	defer file.Close()

	h.setBookCache(c, bookCoverCacheMaxAge)
	c.Header("X-Content-Type-Options", "nosniff")
	c.Header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox")
	expectedETag := bookrender.ResourceETag(book, info, relPath)
	if checkIfNoneMatch(c, expectedETag) {
		return
	}

	res, err := h.renderEngine.GetResource(book, file, relPath)
	if err != nil {
		respondRenderError(c, err, "读取书籍资源失败")
		return
	}

	if res.ETag != "" {
		c.Header("ETag", res.ETag)
	} else {
		c.Header("ETag", expectedETag)
	}
	c.Data(http.StatusOK, res.ContentType, res.Data)
}

func (h *BooksHandler) openPDFPageSource(c *gin.Context) (*models.Book, bookrender.PDFPageSource, bool) {
	book, file, info, ok := h.openBookForRender(c)
	if !ok {
		return nil, bookrender.PDFPageSource{}, false
	}
	_ = file.Close()

	uploadDir, filename := h.cfg.UploadDir, book.Filename
	return book, bookrender.PDFPageSource{
		Info: info,
		Open: func() (*os.File, error) {
			file, _, err := openUploadFile(uploadDir, filename)
			return file, err
		},
	}, true
}

func (h *BooksHandler) GetPDFPageImage(c *gin.Context) {
	ctx := c.Request.Context()
	if ctx.Err() != nil {
		return
	}
	pageIdx, err := strconv.Atoi(c.Param("page"))
	if err != nil || pageIdx < 0 {
		response.BadRequest(c, "页码无效")
		return
	}
	requestedWidth := 1200
	if rawW := strings.TrimSpace(c.Query("w")); rawW != "" {
		parsed, parseErr := strconv.Atoi(rawW)
		if parseErr != nil || parsed <= 0 {
			response.BadRequest(c, "页面宽度参数无效")
			return
		}
		requestedWidth = parsed
	}

	book, source, ok := h.openPDFPageSource(c)
	if !ok || ctx.Err() != nil {
		return
	}

	c.Header("X-Content-Type-Options", "nosniff")
	expectedETag := bookrender.PDFImageETag(book, source.Info, pageIdx, requestedWidth)
	if matchesIfNoneMatch(c, expectedETag) {
		if ctx.Err() != nil {
			return
		}
		h.setBookCache(c, bookCoverCacheMaxAge)
		writeRenderNotModified(c, expectedETag)
		return
	}

	imgBytes, etag, err := h.renderEngine.GetPDFPageImage(ctx, book, source, pageIdx, requestedWidth)
	if ctx.Err() != nil {
		return
	}
	if err != nil {
		respondRenderError(c, err, "渲染 PDF 页面失败")
		return
	}

	h.setBookCache(c, bookCoverCacheMaxAge)
	c.Header("ETag", etag)
	c.Data(http.StatusOK, "image/png", imgBytes)
}

func (h *BooksHandler) GetPDFPageText(c *gin.Context) {
	ctx := c.Request.Context()
	if ctx.Err() != nil {
		return
	}
	pageIdx, err := strconv.Atoi(c.Param("page"))
	if err != nil || pageIdx < 0 {
		response.BadRequest(c, "页码无效")
		return
	}

	book, source, ok := h.openPDFPageSource(c)
	if !ok || ctx.Err() != nil {
		return
	}

	expectedETag := bookrender.PDFTextETag(book, source.Info, pageIdx)
	if matchesIfNoneMatch(c, expectedETag) {
		if ctx.Err() != nil {
			return
		}
		h.setBookCache(c, bookFileCacheMaxAge)
		writeRenderNotModified(c, expectedETag)
		return
	}

	textLayer, etag, err := h.renderEngine.GetPDFPageText(ctx, book, source, pageIdx)
	if ctx.Err() != nil {
		return
	}
	if err != nil {
		respondRenderError(c, err, "提取 PDF 文本层失败")
		return
	}

	h.setBookCache(c, bookFileCacheMaxAge)
	c.Header("ETag", etag)
	c.JSON(http.StatusOK, textLayer)
}

func (h *BooksHandler) SearchBookContent(c *gin.Context) {
	query := strings.TrimSpace(c.Query("q"))
	if query == "" {
		response.BadRequest(c, "搜索关键词不能为空")
		return
	}
	if utf8.RuneCountInString(query) > maxBookSearchQueryRunes {
		response.BadRequest(c, "搜索关键词过长")
		return
	}

	book, file, _, ok := h.openBookForRender(c)
	if !ok {
		return
	}
	defer file.Close()

	// Pre-validate manifest before switching to streaming NDJSON headers so errors return proper HTTP status.
	if _, err := h.renderEngine.GetManifest(book, file); err != nil {
		respondRenderError(c, err, "搜索书籍内容失败")
		return
	}

	c.Header("Content-Type", "application/x-ndjson; charset=utf-8")
	c.Header("Cache-Control", "no-store")
	c.Header("X-Accel-Buffering", "no")
	c.Header("X-Content-Type-Options", "nosniff")
	c.Status(http.StatusOK)

	ctx := c.Request.Context()
	err := h.renderEngine.SearchContent(ctx, book, file, query, func(ev bookrender.ContentSearchEvent) error {
		line, err := json.Marshal(ev)
		if err != nil {
			return err
		}
		if _, err := c.Writer.Write(append(line, '\n')); err != nil {
			return err
		}
		c.Writer.Flush()
		return nil
	})
	if err != nil && ctx.Err() == nil {
		logger.Warn("Book content search interrupted", "error", err)
	}
}
