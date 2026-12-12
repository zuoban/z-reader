package handlers

import (
	"net/http"
	"strings"
	"unicode/utf8"

	"github.com/gin-gonic/gin"

	"z-reader/backend/response"
	"z-reader/backend/storage"
)

func bookSearchQuery(c *gin.Context) (string, bool) {
	query := strings.TrimSpace(c.Query("q"))
	switch {
	case query == "":
		response.BadRequest(c, "搜索关键词不能为空")
	case !utf8.ValidString(query) || strings.ContainsRune(query, 0):
		response.BadRequest(c, "搜索关键词无效")
	case utf8.RuneCountInString(query) > maxBookSearchQueryRunes:
		response.BadRequest(c, "搜索关键词过长")
	default:
		return query, true
	}
	return "", false
}

func requestedBookCategory(c *gin.Context) *string {
	if category := strings.TrimSpace(c.Query("category")); category != "" {
		return &category
	}
	if c.Query("uncategorized") == "true" {
		empty := ""
		return &empty
	}
	return nil
}

// Status batches processing refreshes without one HTTP request per pending book.
func (h *BooksHandler) Status(c *gin.Context) {
	ids := uniqueTrimmed(strings.SplitSeq(c.Query("book_ids"), ","), maxBatchBookIDs+1)
	if len(ids) == 0 || len(ids) > maxBatchBookIDs {
		response.BadRequest(c, "book_ids 必须包含 1 到 500 个图书 ID")
		return
	}
	books, err := h.db.ListBooksForIDs(storage.PersonalLibrary, ids)
	if err != nil {
		response.InternalError(c, "获取书籍状态失败")
		return
	}
	normalizeBookFormats(books)
	c.JSON(http.StatusOK, gin.H{"books": books})
}

// RenameCategory renames or removes a complete category, including unloaded pages.
func (h *BooksHandler) RenameCategory(c *gin.Context) {
	var req struct {
		From string         `json:"from"`
		To   optionalString `json:"to"`
	}
	if !bindJSON(c, &req, "请求内容无效") {
		return
	}
	req.From = strings.TrimSpace(req.From)
	if req.From == "" || utf8.RuneCountInString(req.From) > maxCategoryRunes {
		response.BadRequest(c, "来源分类必须包含 1 到 50 个字符")
		return
	}
	if !req.To.Set {
		response.BadRequest(c, "缺少目标分类")
		return
	}
	if !req.To.normalizeCategory(c) {
		return
	}
	category := req.To.Value
	ids, err := h.db.RenameBookCategory(storage.PersonalLibrary, req.From, category)
	if err != nil {
		response.InternalError(c, "更新分类失败")
		return
	}
	c.JSON(http.StatusOK, struct {
		UpdatedIDs []string `json:"updated_ids"`
		Category   *string  `json:"category,omitempty"`
	}{UpdatedIDs: ids, Category: category})
}
