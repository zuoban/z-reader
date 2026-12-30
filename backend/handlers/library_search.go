package handlers

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/gin-gonic/gin"

	"z-reader/backend/bookrender"
	"z-reader/backend/models"
	"z-reader/backend/response"
	"z-reader/backend/storage"
	"z-reader/backend/telemetry"
)

const (
	librarySearchBatchSize   = 64
	librarySearchBookLimit   = 8
	librarySearchMatchLimit  = 5
	librarySearchBatchBudget = 750 * time.Millisecond
	librarySearchBookTimeout = 20 * time.Second
)

type libraryMatch struct {
	bookrender.SearchMatchItem
	SectionLabel string  `json:"section_label"`
	Progress     float64 `json:"progress"`
}

type libraryBookMatches struct {
	BookID    string         `json:"book_id"`
	Title     string         `json:"title"`
	Items     []libraryMatch `json:"items"`
	Truncated bool           `json:"truncated"`
}

type librarySearchPage struct {
	Books           []libraryBookMatches `json:"books"`
	Scanned         int                  `json:"scanned"`
	Failed          int                  `json:"failed"`
	TimedOut        int                  `json:"timed_out"`
	NoText          int                  `json:"no_text"`
	SkippedSections int                  `json:"skipped_sections"`
	NextCursor      string               `json:"next_cursor,omitempty"`
}

// SearchLibraryContent scans a bounded batch in stable ID order. Release the DB
// snapshot before rendering and share the single-book concurrency budget.
func (h *BooksHandler) SearchLibraryContent(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	query, ok := bookSearchQuery(c)
	if !ok {
		return
	}
	cursor := c.Query("cursor")
	if len(cursor) > 512 || !utf8.ValidString(cursor) || strings.ContainsRune(cursor, 0) {
		response.BadRequest(c, "搜索游标无效")
		return
	}
	limit := librarySearchBookLimit
	if raw, present := c.GetQuery("limit"); present {
		n, err := strconv.Atoi(raw)
		if err != nil || n < 1 || n > librarySearchBookLimit {
			response.BadRequest(c, fmt.Sprintf("每页匹配书籍数应在 1 到 %d 之间", librarySearchBookLimit))
			return
		}
		limit = n
	}
	ctx := c.Request.Context()
	if ctx.Err() != nil {
		return
	}
	if h.contentSearchSem != nil {
		select {
		case h.contentSearchSem <- struct{}{}:
			defer func() { <-h.contentSearchSem }()
		default:
			c.Header("Retry-After", "1")
			c.JSON(http.StatusTooManyRequests, gin.H{"error": "搜索繁忙，请稍后重试"})
			return
		}
	}
	startedAt := time.Now()
	defer func() { telemetry.Observe("library_content_search", time.Since(startedAt), 1) }()
	books, next, err := h.db.ListBooksByCursor(storage.PersonalLibrary, cursor, librarySearchBatchSize)
	if err != nil {
		response.InternalError(c, "获取书库失败")
		return
	}
	page := librarySearchPage{Books: []libraryBookMatches{}, NextCursor: next}
	// Never interrupt a healthy book just because this batch is due to be sent.
	deadline := time.Now().Add(librarySearchBatchBudget)
	for i := range books {
		if ctx.Err() != nil {
			return
		}
		if i > 0 && (len(page.Books) == limit || time.Now().After(deadline)) {
			page.NextCursor = books[i-1].ID
			break
		}
		h.searchLibraryBook(ctx, &books[i], query, &page)
		page.Scanned++
	}
	if ctx.Err() == nil {
		c.JSON(http.StatusOK, page)
	}
}

func (h *BooksHandler) searchLibraryBook(
	parent context.Context, book *models.Book, query string, page *librarySearchPage,
) {
	book.Format = normalizeBookFormat(book.Format, book.Filename)
	if book.Format == "cbz" {
		page.NoText++
		return
	}
	ctx, cancel := context.WithTimeout(parent, librarySearchBookTimeout)
	defer cancel()
	result := libraryBookMatches{BookID: book.ID, Title: book.Title}
	emit := func(event bookrender.ContentSearchEvent) error {
		switch event.Type {
		case "results":
			label := event.SectionLabel
			if strings.TrimSpace(label) == "" {
				label = fmt.Sprintf("第 %d 节", *event.Section+1)
			}
			for _, item := range event.Items {
				result.Items = append(result.Items, libraryMatch{
					SearchMatchItem: item, SectionLabel: label, Progress: item.Position,
				})
			}
		case "done":
			page.SkippedSections += event.Skipped
			if !event.HasText && event.Skipped == 0 {
				page.NoText++
			}
			result.Truncated = *event.Truncated
		}
		return ctx.Err()
	}
	err := h.renderEngine.SearchContentLimitedWithOpener(ctx, book, func() (*os.File, error) {
		f, _, openErr := h.openUploadFile(book.Filename)
		return f, openErr
	}, query, librarySearchMatchLimit, emit)
	if errors.Is(err, context.DeadlineExceeded) {
		page.TimedOut++
	} else if err != nil {
		page.Failed++
	}
	if len(result.Items) > 0 {
		page.Books = append(page.Books, result)
	}
}
