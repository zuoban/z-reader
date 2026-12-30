package handlers

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/gin-gonic/gin"

	"z-reader/backend/logger"
	"z-reader/backend/models"
	"z-reader/backend/response"
	"z-reader/backend/storage"
	"z-reader/backend/telemetry"
)

func reparseMode(c *gin.Context, mode string) (string, bool) {
	if mode == "" {
		mode = storage.ReparseMissing
	}
	if !storage.ValidReparseMode(mode) {
		response.BadRequest(c, "元数据更新方式无效")
		return "", false
	}
	return mode, true
}

func canRefreshField(mode string, origin models.MetadataOrigin, edits uint64, missing bool) bool {
	if origin.Edits != edits {
		return false
	}
	return mode == storage.ReparseForce || (missing && !origin.Manual()) ||
		(mode == storage.ReparseAuto && origin.Automatic)
}

func canRefreshCover(book *models.Book, mode string, edits uint64) bool {
	// The legacy negative cache also represented user deletions. Only retry a
	// cached miss when its automatic origin is known.
	missing := book.CoverPath == "" && (!book.CoverMissing || book.CoverOrigin.Automatic)
	return canRefreshField(mode, book.CoverOrigin, edits, missing)
}

type reparseBookError struct {
	status  int
	message string
	err     error
}

func (e *reparseBookError) Error() string {
	return e.message
}

func (h *BooksHandler) ReparseMetadata(c *gin.Context) {
	id := c.Param("id")
	ctx := c.Request.Context()
	mode, ok := reparseMode(c, c.Query("mode"))
	if !ok {
		return
	}
	book, err := h.reparseBook(ctx, id, mode, nil)
	if err != nil {
		if ctx.Err() != nil {
			return
		}
		logger.Warn("Failed to reparse book metadata",
			slog.String("book_id", id),
			slog.Int("status", err.status),
			slog.String("reason", err.message),
			slog.Any("error", err.err),
		)
		switch err.status {
		case http.StatusNotFound:
			response.NotFound(c, err.message)
		case http.StatusForbidden:
			response.Forbidden(c, err.message)
		case http.StatusBadRequest:
			response.BadRequest(c, err.message)
		default:
			response.InternalError(c, err.message)
		}
		return
	}

	c.JSON(http.StatusOK, book)
}

func (h *BooksHandler) reparseBook(
	ctx context.Context, id, mode string, item *reparseItem,
) (*models.Book, *reparseBookError) {
	if err := ctx.Err(); err != nil {
		return nil, &reparseBookError{status: http.StatusRequestTimeout, message: "请求已取消", err: err}
	}

	book, err := h.db.GetBookForUser(id, storage.PersonalLibrary)
	if err != nil {
		return nil, &reparseBookError{status: http.StatusInternalServerError, message: "获取书籍失败"}
	}
	if book == nil {
		return nil, &reparseBookError{status: http.StatusNotFound, message: "书籍不存在"}
	}
	if err := ctx.Err(); err != nil {
		return nil, &reparseBookError{status: http.StatusRequestTimeout, message: "请求已取消", err: err}
	}

	format := normalizeBookFormat(book.Format, book.Filename)
	edits := book.MetadataEdits()
	if item != nil && mode == storage.ReparseForce {
		edits = item.job.Edits[item.index]
	}
	refreshCover := canRefreshCover(book, mode, edits.Cover)

	file, _, err := h.openUploadFile(book.Filename)
	if os.IsNotExist(err) {
		return nil, &reparseBookError{status: http.StatusNotFound, message: "书籍文件不存在"}
	}
	if err != nil {
		return nil, &reparseBookError{status: http.StatusForbidden, message: "文件访问被拒绝"}
	}

	extractFn := h.extractBookPreviewFn
	if extractFn == nil {
		extractFn = extractBookPreview
	}

	startedAt := time.Now()
	metadata, coverData, contentType, extractErr := extractFn(file, format)
	if refreshCover && extractErr == nil && h.extractBookPreviewFn == nil && format == "pdf" && len(coverData) == 0 {
		coverData, contentType = h.extractPDFCover(ctx, file)
	}
	file.Close()
	telemetry.Observe("book_reparse", time.Since(startedAt), 1)
	if extractErr != nil {
		return nil, &reparseBookError{status: http.StatusBadRequest, message: "解析书籍元数据失败", err: extractErr}
	}
	if metadata == nil {
		metadata = &epubMetadata{}
	}
	if err := ctx.Err(); err != nil {
		return nil, &reparseBookError{status: http.StatusRequestTimeout, message: "请求已取消", err: err}
	}

	title := sanitizeExtractedMetadataValue(metadata.Title, maxBookTitleRunes)
	author := sanitizeExtractedMetadataValue(metadata.Author, maxBookAuthorRunes)

	var cover bookCover
	if refreshCover && len(coverData) > 0 {
		var coverErr error
		cover, coverErr = h.prepareExtractedCoverContext(ctx, book.ID, coverData, contentType)
		if coverErr != nil {
			if err := ctx.Err(); err != nil {
				return nil, &reparseBookError{status: http.StatusRequestTimeout, message: "请求已取消", err: err}
			}
			return nil, &reparseBookError{status: http.StatusInternalServerError, message: "保存封面失败"}
		}
		if err := ctx.Err(); err != nil {
			h.removeUploadFiles(cover.path, cover.thumb)
			return nil, &reparseBookError{status: http.StatusRequestTimeout, message: "请求已取消", err: err}
		}
	}

	var previous bookCover
	merge := func(current *models.Book) bool {
		if current.Filename != book.Filename || ctx.Err() != nil {
			return false
		}
		if title != "" && current.Title == book.Title && canRefreshField(
			mode, current.TitleOrigin, edits.Title, strings.TrimSpace(current.Title) == "",
		) {
			current.Title = title
			current.TitleOrigin.Automatic = true
			current.PendingTitleEdited = false
		}
		if author != "" && current.Author == book.Author && canRefreshField(
			mode, current.AuthorOrigin, edits.Author, strings.TrimSpace(current.Author) == "",
		) {
			current.Author = author
			current.AuthorOrigin.Automatic = true
			current.PendingAuthorEdited = false
		}
		if refreshCover && current.CoverPath == book.CoverPath && canRefreshCover(current, mode, edits.Cover) {
			if cover.path != "" {
				previous = bookCover{path: current.CoverPath, thumb: current.CoverThumbPath}
				cover.apply(current)
			} else if current.CoverPath == "" && !current.CoverMissing && supportsExtractedCoverFormat(format) {
				current.CoverMissing = true
				current.CoverOrigin.Automatic = true
			}
		}
		// Let the initial upload finish processing its fallback title and render cache.
		if current.ProcessingState != models.BookProcessingPending {
			current.ProcessingState = models.BookProcessingReady
			current.PendingTitleEdited = false
			current.PendingAuthorEdited = false
		}
		current.Format = normalizeBookFormat(current.Format, current.Filename)
		return true
	}
	var updated *models.Book
	var updateErr error
	if item == nil {
		updated, updateErr = h.db.UpdateBook(book.ID, storage.PersonalLibrary, merge)
	} else {
		updated, updateErr = h.db.FinishReparseItem(item.job.ID, item.index, merge)
	}

	h.cleanupCoverCommit(cover, previous, updated, updateErr)

	if errors.Is(updateErr, storage.ErrNotFound) {
		return nil, &reparseBookError{status: http.StatusNotFound, message: "书籍不存在"}
	}
	if updateErr != nil {
		return nil, &reparseBookError{status: http.StatusInternalServerError, message: "保存书籍失败"}
	}

	if updated.Format != book.Format || updated.Filename != book.Filename {
		_ = h.renderEngine.PurgeBook(book.ID)
	}
	return updated, nil
}
