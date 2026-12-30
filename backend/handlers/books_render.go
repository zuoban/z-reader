package handlers

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"

	"z-reader/backend/bookrender"
	"z-reader/backend/logger"
	"z-reader/backend/models"
	"z-reader/backend/response"
	"z-reader/backend/telemetry"
)

func (h *BooksHandler) openBookForRender(c *gin.Context) (*models.Book, *os.File, os.FileInfo, bool) {
	book, ok := h.loadBook(c, c.Param("id"))
	if !ok {
		return nil, nil, nil, false
	}
	book.Format = normalizeBookFormat(book.Format, book.Filename)

	file, info, err := h.openUploadFile(book.Filename)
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
	var base string
	if strings.TrimSpace(book.ContentHash) != "" {
		base = bookrender.BookVersionTag(book.ContentHash, 0, time.Time{})
	} else {
		base = bookrender.BookVersionTag("", info.Size(), info.ModTime())
	}
	return fmt.Sprintf(`"%s:%s"`, base, suffix)
}

func (h *BooksHandler) openBookUpload(c *gin.Context, book *models.Book) (*os.File, os.FileInfo, bool) {
	file, info, err := h.openUploadFile(book.Filename)
	if os.IsNotExist(err) {
		response.NotFound(c, "文件不存在")
		return nil, nil, false
	}
	if err != nil {
		response.Forbidden(c, "文件访问被拒绝")
		return nil, nil, false
	}
	return file, info, true
}

type uploadOpenError struct {
	err error
}

func (e uploadOpenError) Error() string { return e.err.Error() }
func (e uploadOpenError) Unwrap() error { return e.err }

func respondOpenUploadError(c *gin.Context, err error) {
	if os.IsNotExist(err) {
		response.NotFound(c, "文件不存在")
		return
	}
	if err != nil {
		response.Forbidden(c, "文件访问被拒绝")
		return
	}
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
	book, ok := h.loadBook(c, c.Param("id"))
	if !ok {
		return
	}
	book.Format = normalizeBookFormat(book.Format, book.Filename)

	c.Header("Cache-Control", "private, no-cache")
	if strings.TrimSpace(book.ContentHash) != "" {
		etag := renderManifestETag(book, nil)
		if checkIfNoneMatch(c, etag) {
			return
		}
		var openErr error
		raw, err := h.renderEngine.GetManifestJSON(c.Request.Context(), book, func() (*os.File, error) {
			file, _, err := h.openUploadFile(book.Filename)
			openErr = err
			return file, err
		})
		if err != nil {
			if openErr != nil {
				respondOpenUploadError(c, openErr)
				return
			}
			respondRenderError(c, err, "解析书籍目录失败")
			return
		}
		c.Header("ETag", etag)
		c.Data(http.StatusOK, "application/json; charset=utf-8", raw)
		return
	}

	file, info, ok := h.openBookUpload(c, book)
	if !ok {
		return
	}
	defer file.Close()

	etag := renderManifestETag(book, info)
	if checkIfNoneMatch(c, etag) {
		return
	}

	manifest, err := h.renderEngine.GetManifestWithOpener(c.Request.Context(), book, info, func() (*os.File, error) {
		f, _, err := h.openUploadFile(book.Filename)
		return f, err
	})
	if err != nil {
		respondRenderError(c, err, "解析书籍目录失败")
		return
	}

	result := *manifest
	result.Title = book.Title
	result.Author = book.Author
	c.Header("ETag", etag)
	c.PureJSON(http.StatusOK, result)
}

func (h *BooksHandler) GetSection(c *gin.Context) {
	index, err := strconv.Atoi(c.Param("index"))
	if err != nil || index < 0 {
		response.BadRequest(c, "章节序号无效")
		return
	}

	book, ok := h.loadBook(c, c.Param("id"))
	if !ok {
		return
	}
	book.Format = normalizeBookFormat(book.Format, book.Filename)

	h.setBookCache(c, bookFileCacheMaxAge)
	suffix := fmt.Sprintf("sec-%d-%s", index, bookrender.SchemaVersion())
	if strings.TrimSpace(book.ContentHash) != "" {
		etag := renderEntityETag(book, nil, suffix)
		if checkIfNoneMatch(c, etag) {
			return
		}
		var openErr error
		startedAt := time.Now()
		raw, err := h.renderEngine.GetSectionJSON(book, func() (*os.File, error) {
			file, _, err := h.openUploadFile(book.Filename)
			openErr = err
			return file, err
		}, index)
		telemetry.Observe("chapter_render", time.Since(startedAt), 1)
		if err != nil {
			if openErr != nil {
				respondOpenUploadError(c, openErr)
				return
			}
			respondRenderError(c, err, "渲染章节失败")
			return
		}
		c.Header("ETag", etag)
		c.Data(http.StatusOK, "application/json; charset=utf-8", raw)
		return
	}

	file, info, ok := h.openBookUpload(c, book)
	if !ok {
		return
	}
	defer file.Close()

	etag := renderEntityETag(book, info, suffix)
	if checkIfNoneMatch(c, etag) {
		return
	}

	startedAt := time.Now()
	section, err := h.renderEngine.GetSection(book, file, index)
	telemetry.Observe("chapter_render", time.Since(startedAt), 1)
	if err != nil {
		respondRenderError(c, err, "渲染章节失败")
		return
	}

	c.Header("ETag", etag)
	c.PureJSON(http.StatusOK, section)
}

func (h *BooksHandler) GetResource(c *gin.Context) {
	relPath := strings.TrimPrefix(c.Param("filepath"), "/")
	if strings.TrimSpace(relPath) == "" {
		response.BadRequest(c, "缺少资源路径")
		return
	}

	book, ok := h.loadBook(c, c.Param("id"))
	if !ok {
		return
	}
	book.Format = normalizeBookFormat(book.Format, book.Filename)

	h.setBookCache(c, bookCoverCacheMaxAge)
	c.Header("X-Content-Type-Options", "nosniff")
	c.Header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox")
	if strings.TrimSpace(book.ContentHash) != "" {
		expectedETag := bookrender.ResourceETag(book, nil, relPath)
		if checkIfNoneMatch(c, expectedETag) {
			return
		}
		res, err := h.renderEngine.GetResourceWithOpener(c.Request.Context(), book, func() (*os.File, error) {
			file, _, err := h.openUploadFile(book.Filename)
			if err != nil {
				return nil, uploadOpenError{err: err}
			}
			return file, nil
		}, relPath)
		if err != nil {
			if c.Request.Context().Err() != nil {
				return
			}
			var openErr uploadOpenError
			if errors.As(err, &openErr) {
				respondOpenUploadError(c, openErr.err)
				return
			}
			respondRenderError(c, err, "读取书籍资源失败")
			return
		}
		if res.ETag != "" {
			c.Header("ETag", res.ETag)
		} else {
			c.Header("ETag", expectedETag)
		}
		c.Data(http.StatusOK, res.ContentType, res.Data)
		return
	}

	file, info, ok := h.openBookUpload(c, book)
	if !ok {
		return
	}
	defer file.Close()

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
	book, ok := h.loadBook(c, c.Param("id"))
	if !ok {
		return nil, bookrender.PDFPageSource{}, false
	}
	book.Format = normalizeBookFormat(book.Format, book.Filename)

	filename := book.Filename
	if strings.TrimSpace(book.ContentHash) != "" {
		return book, bookrender.PDFPageSource{
			Open: func() (*os.File, error) {
				file, _, err := h.openUploadFile(filename)
				return file, err
			},
		}, true
	}

	file, info, ok := h.openBookUpload(c, book)
	if !ok {
		return nil, bookrender.PDFPageSource{}, false
	}
	_ = file.Close()

	return book, bookrender.PDFPageSource{
		Info: info,
		Open: func() (*os.File, error) {
			file, _, err := h.openUploadFile(filename)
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
	var expectedETag string
	if book.Format == "cbz" {
		expectedETag = bookrender.ResourceETag(book, source.Info, "cbz/"+strconv.Itoa(pageIdx))
	} else {
		expectedETag = bookrender.PDFImageETag(book, source.Info, pageIdx, requestedWidth)
	}
	if matchesIfNoneMatch(c, expectedETag) {
		if ctx.Err() != nil {
			return
		}
		h.setBookCache(c, bookCoverCacheMaxAge)
		writeRenderNotModified(c, expectedETag)
		return
	}

	var imgBytes []byte
	mime, etag := "image/png", expectedETag
	if book.Format == "cbz" {
		imgBytes, mime, etag, err = h.renderEngine.GetComicPageImage(ctx, book, source, pageIdx)
	} else {
		imgBytes, etag, err = h.renderEngine.GetPDFPageImage(ctx, book, source, pageIdx, requestedWidth)
		if err == nil {
			mime = bookrender.DetectImageContentType(imgBytes)
		}
	}
	if ctx.Err() != nil {
		return
	}
	if err != nil {
		if os.IsNotExist(err) {
			response.NotFound(c, "文件不存在")
			return
		}
		respondRenderError(c, err, "渲染页面失败")
		return
	}

	h.setBookCache(c, bookCoverCacheMaxAge)
	c.Header("ETag", etag)
	c.Data(http.StatusOK, mime, imgBytes)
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

	raw, etag, err := h.renderEngine.GetPDFPageTextJSON(ctx, book, source, pageIdx)
	if ctx.Err() != nil {
		return
	}
	if err != nil {
		if os.IsNotExist(err) {
			response.NotFound(c, "文件不存在")
			return
		}
		respondRenderError(c, err, "提取页面文本层失败")
		return
	}

	h.setBookCache(c, bookFileCacheMaxAge)
	c.Header("ETag", etag)
	c.Data(http.StatusOK, "application/json; charset=utf-8", raw)
}

func (h *BooksHandler) SearchBookContent(c *gin.Context) {
	query, ok := bookSearchQuery(c)
	if !ok {
		return
	}

	startedAt := time.Now()
	defer func() { telemetry.Observe("book_content_search", time.Since(startedAt), 1) }()

	if h.contentSearchSem != nil {
		select {
		case h.contentSearchSem <- struct{}{}:
			defer func() { <-h.contentSearchSem }()
		case <-c.Request.Context().Done():
			return
		}
	}

	if rc := http.NewResponseController(c.Writer); rc != nil {
		_ = rc.SetWriteDeadline(time.Now().Add(contentSearchTimeout + 30*time.Second))
	}

	book, file, info, ok := h.openBookForRender(c)
	if !ok {
		return
	}
	defer file.Close()

	ctx, cancel := context.WithTimeout(c.Request.Context(), contentSearchTimeout)
	defer cancel()
	// Pre-validate manifest before switching to streaming NDJSON headers so errors return proper HTTP status.
	manifest, err := h.renderEngine.GetManifestWithOpener(ctx, book, info, func() (*os.File, error) {
		f, _, err := h.openUploadFile(book.Filename)
		return f, err
	})
	if err != nil {
		respondRenderError(c, err, "搜索书籍内容失败")
		return
	}

	c.Header("Content-Type", "application/x-ndjson; charset=utf-8")
	c.Header("Cache-Control", "no-store")
	c.Header("X-Accel-Buffering", "no")
	c.Header("X-Content-Type-Options", "nosniff")
	c.Status(http.StatusOK)

	var (
		lineBuf           bytes.Buffer
		lastProgressFlush time.Time
	)
	enc := json.NewEncoder(&lineBuf)
	enc.SetEscapeHTML(false)
	err = h.renderEngine.SearchContentWithManifest(ctx, book, file, manifest, query, func(ev bookrender.ContentSearchEvent) error {
		lineBuf.Reset()
		if err := enc.Encode(ev); err != nil {
			return err
		}
		if _, err := c.Writer.Write(lineBuf.Bytes()); err != nil {
			return err
		}
		if ev.Type != "progress" {
			c.Writer.Flush()
			lastProgressFlush = time.Now()
			return nil
		}
		now := time.Now()
		if lastProgressFlush.IsZero() || now.Sub(lastProgressFlush) >= 50*time.Millisecond {
			c.Writer.Flush()
			lastProgressFlush = now
		}
		return nil
	})
	c.Writer.Flush()
	if err != nil && ctx.Err() == nil {
		logger.Warn("Book content search interrupted", "error", err)
	}
}
