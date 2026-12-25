package handlers

import (
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"

	"z-reader/backend/models"
	"z-reader/backend/response"
	"z-reader/backend/storage"
)

const (
	maxBookmarkCFIRunes     = 16 * 1024
	maxBookmarkChapterRunes = 500
	maxBookmarkNoteRunes    = 10 * 1024
	maxBookmarkQuoteRunes   = 32 * 1024
)

type BookmarksHandler struct {
	db *storage.DB
}

func NewBookmarksHandler(db *storage.DB) *BookmarksHandler {
	return &BookmarksHandler{db: db}
}

type BookmarkRequest struct {
	CFI        string  `json:"cfi"`
	Percentage float64 `json:"percentage"`
	Chapter    string  `json:"chapter"`
	Quote      string  `json:"quote"`
	Mark       string  `json:"mark"`
	Note       string  `json:"note"`
}

type BookmarkUpdateRequest struct {
	Note *string `json:"note" binding:"required"`
	Mark string  `json:"mark"`
}

func validMark(mark string) bool {
	switch mark {
	case "yellow", "green", "blue", "pink", "underline":
		return true
	}
	return false
}

// Only selection bookmarks require a canonical, nonempty source range. Old bookmarks
// can still use position locators or legacy EPUB CFIs.
var selectionRange = regexp.MustCompile(`^zr:v1:(sec|page)=(\d+)&blk=(\d+)&off=(\d+)` +
	`(&src=1)?(?:&epage=(\d+))?&eblk=(\d+)&eoff=(\d+)$`)

func validSelectionRange(cfi string) bool {
	parts := selectionRange.FindStringSubmatch(cfi)
	if parts == nil || (parts[1] == "sec") != (parts[5] != "") {
		return false
	}
	if parts[6] != "" && parts[1] != "page" {
		return false
	}
	if parts[6] == "" {
		parts[6] = parts[2]
	}
	var points [6]uint64
	for i, part := range []int{2, 3, 4, 6, 7, 8} {
		n, err := strconv.ParseUint(parts[part], 10, 53)
		if err != nil {
			return false
		}
		points[i] = n
	}
	for i := range 3 {
		if points[i] != points[i+3] {
			return points[i] < points[i+3]
		}
	}
	return false
}

func validBookmarkNote(c *gin.Context, note string) bool {
	if utf8.RuneCountInString(note) > maxBookmarkNoteRunes {
		response.BadRequest(c, "书签备注过长")
		return false
	}
	return true
}

func (h *BookmarksHandler) List(c *gin.Context) {
	bookID := c.Param("id")

	bookmarks, err := h.db.ListBookmarks(bookID, storage.PersonalLibrary)
	if respondStorageError(c, err, "书籍不存在", "获取书签失败") {
		return
	}

	c.JSON(http.StatusOK, bookmarks)
}

func (h *BookmarksHandler) Create(c *gin.Context) {
	bookID := c.Param("id")

	var req BookmarkRequest
	if !bindJSON(c, &req, "请求内容无效") {
		return
	}

	req.CFI = strings.TrimSpace(req.CFI)
	req.Chapter = strings.TrimSpace(req.Chapter)
	req.Note = strings.TrimSpace(req.Note)
	if req.CFI == "" {
		response.BadRequest(c, "缺少书签位置")
		return
	}
	if utf8.RuneCountInString(req.CFI) > maxBookmarkCFIRunes {
		response.BadRequest(c, "书签位置过长")
		return
	}
	if utf8.RuneCountInString(req.Chapter) > maxBookmarkChapterRunes {
		response.BadRequest(c, "章节名称过长")
		return
	}
	if req.Mark != "" || req.Quote != "" {
		req.Quote = strings.TrimSpace(req.Quote)
		if !validMark(req.Mark) || req.Quote == "" || !validSelectionRange(req.CFI) {
			response.BadRequest(c, "标注内容、样式或位置无效")
			return
		}
		if utf8.RuneCountInString(req.Quote) > maxBookmarkQuoteRunes {
			response.BadRequest(c, "选中文字过长，请缩短选区")
			return
		}
	}
	if !validBookmarkNote(c, req.Note) {
		return
	}
	if req.Percentage < 0 || req.Percentage > 100 {
		response.BadRequest(c, "书签进度必须在 0 到 100 之间")
		return
	}

	now := time.Now().UTC()
	bookmark := &models.Bookmark{
		ID:         uuid.New().String(),
		BookID:     bookID,
		UserID:     storage.PersonalLibrary,
		CFI:        req.CFI,
		Percentage: req.Percentage,
		Chapter:    req.Chapter,
		Quote:      req.Quote,
		Mark:       req.Mark,
		Note:       req.Note,
		CreatedAt:  now,
	}

	if respondStorageError(c, h.db.SaveBookmark(bookmark, storage.PersonalLibrary), "书籍不存在", "保存书签失败") {
		return
	}

	c.JSON(http.StatusCreated, bookmark)
}

func (h *BookmarksHandler) Update(c *gin.Context) {
	bookID := c.Param("id")
	bookmarkID := c.Param("bookmarkID")

	var req BookmarkUpdateRequest
	if !bindJSON(c, &req, "请求内容无效") {
		return
	}

	note := strings.TrimSpace(*req.Note)
	if !validBookmarkNote(c, note) {
		return
	}

	if req.Mark != "" && !validMark(req.Mark) {
		response.BadRequest(c, "标注样式无效")
		return
	}
	bookmark, err := h.db.UpdateBookmark(bookID, bookmarkID, storage.PersonalLibrary, note, req.Mark)
	if err == storage.ErrNotAnnotation {
		response.BadRequest(c, "普通书签没有标注样式")
		return
	}
	if respondStorageError(c, err, "书签不存在", "更新书签失败") {
		return
	}

	c.JSON(http.StatusOK, bookmark)
}

func (h *BookmarksHandler) Delete(c *gin.Context) {
	bookID := c.Param("id")
	bookmarkID := c.Param("bookmarkID")

	if respondStorageError(c, h.db.DeleteBookmark(bookID, bookmarkID, storage.PersonalLibrary), "书签不存在", "删除书签失败") {
		return
	}

	c.Status(http.StatusNoContent)
	c.Writer.WriteHeaderNow()
}
