package handlers

import (
	"archive/zip"
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"

	"z-reader/backend/bookrender"
	"z-reader/backend/models"
	"z-reader/backend/response"
	"z-reader/backend/storage"
	"z-reader/backend/telemetry"
)

func (h *BooksHandler) Upload(c *gin.Context) {
	if rc := http.NewResponseController(c.Writer); rc != nil {
		_ = rc.SetReadDeadline(time.Now().Add(longRequestTimeout))
		_ = rc.SetWriteDeadline(time.Now().Add(longRequestTimeout))
	}
	file, ok := readUploadedFormFile(c, h.cfg.MaxUploadBytes)
	if !ok {
		return
	}

	maxExpandedBytes := maxEPUBExpansionLimit(h.cfg.MaxUploadBytes)
	format, ext, ok := inferUploadedBookFormat(file, maxExpandedBytes)
	if !ok {
		response.BadRequest(c, "支持的格式：EPUB、MOBI、AZW3、PDF、CBZ")
		return
	}
	src, err := file.Open()
	if err != nil {
		response.BadRequest(c, "读取上传文件失败")
		return
	}
	defer src.Close()

	epubArchive, epubRoot, err := validateUploadedBookStream(src, file.Size, format, maxExpandedBytes)
	if err != nil {
		response.BadRequest(c, err.Error())
		return
	}

	bookID := uuid.New().String()
	filename := bookID + ext
	var dst *os.File
	err = h.withUploadRoot(func(root *os.Root) error {
		opened, openErr := root.OpenFile(filename, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if openErr != nil {
			return openErr
		}
		dst = opened
		return nil
	})
	if err != nil {
		response.InternalError(c, "保存文件失败")
		return
	}

	writeStartedAt := time.Now()
	contentHash, writtenSize, err := saveUploadedBookStream(src, epubArchive, epubRoot, dst, maxExpandedBytes)
	telemetry.Observe("book_upload_write", time.Since(writeStartedAt), 1)
	if err != nil {
		h.removeUploadFiles(filename)
		response.InternalError(c, "保存文件失败")
		return
	}

	existing, err := h.findDuplicateBook(c.Request.Context(), contentHash)
	if err != nil {
		h.removeUploadFiles(filename)
		response.InternalError(c, "检查重复图书失败")
		return
	}
	if existing != nil {
		h.removeUploadFiles(filename)
		respondDuplicateBook(c, existing)
		return
	}

	book := &models.Book{
		ID:          bookID,
		UserID:      storage.PersonalLibrary,
		Filename:    filename,
		Format:      format,
		Size:        writtenSize,
		ContentHash: contentHash,
		CreatedAt:   time.Now(),
	}
	book.Title = fallbackBookTitle(file.Filename)
	book.TitleOrigin.Automatic = true
	book.ProcessingState = models.BookProcessingPending

	if err := h.db.CreateBook(book); err != nil {
		h.removeUploadFiles(filename)
		if errors.Is(err, storage.ErrDuplicateBookContent) {
			existing, findErr := h.findDuplicateBook(c.Request.Context(), contentHash)
			if findErr == nil && existing != nil {
				respondDuplicateBook(c, existing)
				return
			}
			response.Conflict(c, "这本书已在书架中，请勿重复上传")
			return
		}
		response.InternalError(c, "保存书籍失败")
		return
	}

	h.enqueueBookProcessing(book)
	c.JSON(http.StatusOK, book)
}

func inferUploadedBookFormat(file *multipart.FileHeader, maxExpandedBytes int64) (string, string, bool) {
	ext := strings.ToLower(filepath.Ext(file.Filename))
	if format, ok := supportedBookFormats[ext]; ok {
		return format, ext, true
	}

	if format, ext, ok := inferBookFormatFromContentType(file.Header.Get("Content-Type")); ok {
		return format, ext, true
	}

	header, err := readUploadedFileHeader(file, 512)
	if err != nil {
		return "", "", false
	}
	if bytes.HasPrefix(header, []byte("%PDF-")) {
		return "pdf", ".pdf", true
	}
	if hasMobiSignature(header) {
		return "mobi", ".mobi", true
	}
	if isValidEPUBFile(file, maxExpandedBytes) {
		return "epub", ".epub", true
	}

	return "", "", false
}

func inferBookFormatFromContentType(contentType string) (string, string, bool) {
	mediaType, _, _ := strings.Cut(contentType, ";")
	switch strings.ToLower(strings.TrimSpace(mediaType)) {
	case "application/epub+zip":
		return "epub", ".epub", true
	case "application/pdf":
		return "pdf", ".pdf", true
	case "application/vnd.comicbook+zip", "application/x-cbz":
		return "cbz", ".cbz", true
	case "application/x-mobipocket-ebook":
		return "mobi", ".mobi", true
	default:
		return "", "", false
	}
}

func validateUploadedBookStream(
	src multipart.File, size int64, format string, maxExpandedBytes int64,
) (*zip.Reader, string, error) {
	if format == "epub" {
		return openValidatedEPUB(src, size, maxExpandedBytes)
	}
	if format == "cbz" {
		if err := bookrender.ValidateCBZ(src, size, maxExpandedBytes); err != nil {
			return nil, "", fmt.Errorf("CBZ 文件无效、图片损坏或超过大小限制")
		}
		return nil, "", nil
	}

	header, err := readStreamHeader(src, 512)
	if err != nil {
		return nil, "", fmt.Errorf("读取上传文件失败")
	}

	switch format {
	case "pdf":
		if !bytes.HasPrefix(header, []byte("%PDF-")) {
			return nil, "", fmt.Errorf("上传文件与 PDF 格式不匹配")
		}
	case "mobi", "azw3":
		if !hasMobiSignature(header) {
			return nil, "", fmt.Errorf("上传文件与 %s 格式不匹配", strings.ToUpper(format))
		}
	}

	return nil, "", nil
}

func readUploadedFileHeader(file *multipart.FileHeader, maxBytes int) ([]byte, error) {
	src, err := file.Open()
	if err != nil {
		return nil, err
	}
	defer src.Close()

	return readStreamHeader(src, maxBytes)
}

func fallbackBookTitle(filename string) string {
	trimmed := strings.TrimSpace(filename)
	title := strings.TrimSpace(strings.TrimSuffix(trimmed, filepath.Ext(trimmed)))
	runes := []rune(title)
	if len(runes) > maxBookTitleRunes {
		return strings.TrimSpace(string(runes[:maxBookTitleRunes]))
	}
	return title
}

func readStreamHeader(src io.Reader, maxBytes int) ([]byte, error) {
	buf := make([]byte, maxBytes)
	n, err := io.ReadFull(src, buf)
	if err != nil && !errors.Is(err, io.EOF) && !errors.Is(err, io.ErrUnexpectedEOF) {
		return nil, err
	}

	return buf[:n], nil
}

func hashBook(src io.Reader) (string, error) {
	hash := sha256.New()
	if _, err := io.Copy(hash, src); err != nil {
		return "", err
	}
	return hex.EncodeToString(hash.Sum(nil)), nil
}

type countingWriter struct {
	n int64
}

func (w *countingWriter) Write(p []byte) (int, error) {
	w.n += int64(len(p))
	return len(p), nil
}

func saveUploadedBookStream(
	src multipart.File, archive *zip.Reader, packageRoot string, dst *os.File, expandedLimit int64,
) (string, int64, error) {
	buffered := bufio.NewWriterSize(dst, 64*1024)
	hash := sha256.New()
	var written countingWriter
	output := io.MultiWriter(buffered, hash, &written)
	var err error
	if packageRoot != "" {
		err = writeNormalizedEPUBZip(archive, packageRoot, output, expandedLimit)
	} else {
		if _, seekErr := src.Seek(0, io.SeekStart); seekErr != nil {
			err = seekErr
		} else {
			_, err = io.Copy(output, src)
		}
	}
	if err == nil {
		err = buffered.Flush()
	}
	if err == nil {
		err = dst.Sync()
	}
	if err := errors.Join(err, dst.Close()); err != nil {
		return "", 0, err
	}
	return hex.EncodeToString(hash.Sum(nil)), written.n, nil
}

func readUploadedFormFile(c *gin.Context, maxBytes int64) (*multipart.FileHeader, bool) {
	limitUploadBody(c, maxBytes)
	file, err := c.FormFile("file")
	if err != nil {
		if isRequestBodyTooLarge(err) {
			c.JSON(http.StatusRequestEntityTooLarge, gin.H{"error": "文件超过上传大小限制"})
			return nil, false
		}
		response.BadRequest(c, "请选择文件")
		return nil, false
	}
	if file.Size <= 0 {
		response.BadRequest(c, "文件为空")
		return nil, false
	}
	if maxBytes > 0 && file.Size > maxBytes {
		c.JSON(http.StatusRequestEntityTooLarge, gin.H{"error": "文件超过上传大小限制"})
		return nil, false
	}
	return file, true
}

func (h *BooksHandler) findDuplicateBook(ctx context.Context, contentHash string) (*models.Book, error) {
	existing, err := h.db.FindBookByContentHash(storage.PersonalLibrary, contentHash)
	if err != nil || existing != nil {
		return existing, err
	}
	// A legacy backlog must be checked before accepting new content. File I/O
	// belongs to the bounded worker; indexed libraries require no legacy scan.
	if err := h.legacyHashes.catchUpForUpload(ctx, storage.PersonalLibrary); err != nil {
		return nil, err
	}
	return h.db.FindBookByContentHash(storage.PersonalLibrary, contentHash)
}

func duplicateBookMessage(book *models.Book) string {
	if strings.TrimSpace(book.Title) == "" {
		return "这本书已在书架中，请勿重复上传"
	}
	return fmt.Sprintf("《%s》已在书架中，请勿重复上传", book.Title)
}

func respondDuplicateBook(c *gin.Context, book *models.Book) {
	c.JSON(http.StatusConflict, gin.H{
		"code":    "conflict",
		"message": duplicateBookMessage(book),
		"book":    book,
	})
}

func hasMobiSignature(header []byte) bool {
	return len(header) >= 68 && string(header[60:68]) == "BOOKMOBI"
}
