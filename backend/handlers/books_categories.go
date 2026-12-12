package handlers

import (
	"net/http"

	"github.com/gin-gonic/gin"

	"z-reader/backend/models"
	"z-reader/backend/response"
	"z-reader/backend/storage"
)

const maxCategoryRunes = 50

func (h *BooksHandler) BatchUpdateCategory(c *gin.Context) {
	var req batchBookCategoryRequest
	if !bindJSON(c, &req, "请求内容无效") {
		return
	}
	ids, ok := validateBatchBookIDs(c, req.IDs, "请选择要设置分类的图书")
	if !ok {
		return
	}
	if !req.Category.Set {
		response.BadRequest(c, "缺少分类字段")
		return
	}

	if !req.Category.normalizeCategory(c) {
		return
	}

	books, err := h.db.UpdateBooksCategory(ids, storage.PersonalLibrary, req.Category.Value)
	if respondStorageError(c, err, "部分图书不存在", "设置分类失败") {
		return
	}

	normalizeBookFormats(books)

	c.JSON(http.StatusOK, gin.H{"books": books})
}

func (h *BooksHandler) RemoveCategory(c *gin.Context) {
	id := c.Param("id")

	book, err := h.db.UpdateBook(id, storage.PersonalLibrary, func(book *models.Book) bool {
		book.Category = nil
		book.Format = normalizeBookFormat(book.Format, book.Filename)
		return true
	})
	if respondStorageError(c, err, "书籍不存在", "保存书籍失败") {
		return
	}

	c.JSON(http.StatusOK, book)
}

func (field *optionalString) normalizeCategory(c *gin.Context) bool {
	if !field.trimAndValidate(c, maxCategoryRunes, "分类") {
		return false
	}
	if field.Value != nil && *field.Value == "" {
		field.Value = nil
	}
	return true
}
