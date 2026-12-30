package handlers

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"image"
	"image/color"
	_ "image/gif"
	"image/jpeg"
	_ "image/png"
	"io"
	"log/slog"
	"mime/multipart"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"

	"z-reader/backend/logger"
	"z-reader/backend/models"
	"z-reader/backend/response"
	"z-reader/backend/storage"
	"z-reader/backend/telemetry"
)

type extractedCoverResult struct {
	data        []byte
	contentType string
	status      int
	message     string
}

func (h *BooksHandler) GetCover(c *gin.Context) {
	book, ok := h.loadBook(c, c.Param("id"))
	if !ok {
		return
	}
	thumbnailRequested := c.Query("size") == "thumb"
	if thumbnailRequested && book.CoverThumbPath == "" && !book.CoverThumbChecked && book.CoverPath != "" {
		reqCtx := context.Background()
		if c.Request != nil {
			reqCtx = c.Request.Context()
		}
		latest, err := h.cacheCoverThumbnail(reqCtx, book)
		if errors.Is(err, storage.ErrNotFound) {
			response.NotFound(c, "书籍不存在")
			return
		}
		if err != nil {
			logger.Warn("Failed to persist cover thumbnail path",
				slog.String("book_id", book.ID),
				slog.Any("error", err),
			)
		} else if latest != nil {
			book = latest
		}
	}
	book.Format = normalizeBookFormat(book.Format, book.Filename)
	if thumbnailRequested && book.CoverThumbPath != "" {
		h.serveCover(c, book.CoverThumbPath)
		return
	}
	if book.CoverPath != "" {
		h.serveCover(c, book.CoverPath)
		return
	}

	if book.CoverMissing || !supportsExtractedCoverFormat(book.Format) {
		response.NotFound(c, "封面不存在")
		return
	}

	extracted, flightErr := h.coverExtractFlights.Do(book.ID+":"+book.Filename, func() (extractedCoverResult, error) {
		file, _, openErr := h.openUploadFile(book.Filename)
		if os.IsNotExist(openErr) {
			return extractedCoverResult{status: http.StatusNotFound, message: "封面不存在"}, nil
		}
		if openErr != nil {
			return extractedCoverResult{status: http.StatusForbidden, message: "文件访问被拒绝"}, nil
		}
		defer file.Close()

		coverData, contentType, extractErr := extractBookCover(file, book.Format)
		if extractErr != nil {
			h.markCoverMissing(book)
			return extractedCoverResult{status: http.StatusNotFound, message: "封面不存在"}, nil
		}

		h.enqueueCoverCache(book, coverData, contentType)
		return extractedCoverResult{
			data:        coverData,
			contentType: contentType,
			status:      http.StatusOK,
		}, nil
	})
	if flightErr != nil {
		response.InternalError(c, "获取封面失败")
		return
	}
	if extracted.status != http.StatusOK {
		if extracted.status == http.StatusForbidden {
			response.Forbidden(c, extracted.message)
			return
		}
		response.NotFound(c, extracted.message)
		return
	}

	h.setBookCache(c, bookCoverCacheMaxAge)
	c.Header("Content-Security-Policy", "default-src 'none'; sandbox")
	c.Header("Content-Type", extracted.contentType)
	serveContentWithETag(c, "", time.Time{}, hashBytes(extracted.data), bytes.NewReader(extracted.data))
}

func supportsExtractedCoverFormat(format string) bool {
	switch format {
	case "epub", "mobi", "azw3", "cbz":
		return true
	default:
		return false
	}
}

func extractBookCover(file *os.File, format string) ([]byte, string, error) {
	switch format {
	case "epub":
		return extractEPUBCover(file)
	case "cbz":
		_, cover, mime, err := extractBookPreview(file, format)
		return cover, mime, err
	case "mobi", "azw3":
		return extractMOBICover(file)
	default:
		return nil, "", fmt.Errorf("封面不存在")
	}
}

func (h *BooksHandler) serveCover(c *gin.Context, name string) {
	if !validUploadName(name) {
		response.Forbidden(c, "封面访问被拒绝")
		return
	}
	cleaned := filepath.Clean(name)
	var (
		file        *os.File
		info        os.FileInfo
		rawETag     string
		notModified bool
	)
	err := h.withUploadRoot(func(root *os.Root) error {
		stat, err := root.Lstat(cleaned)
		if err != nil {
			return err
		}
		if !stat.Mode().IsRegular() {
			return fmt.Errorf("upload is not a regular file")
		}
		var etagBuf [256]byte
		buf := append(etagBuf[:0], name...)
		buf = append(buf, ':')
		buf = strconv.AppendInt(buf, stat.Size(), 10)
		buf = append(buf, ':')
		buf = strconv.AppendInt(buf, stat.ModTime().UnixNano(), 10)
		sum := sha256.Sum256(buf)
		rawETag = hex.EncodeToString(sum[:])

		c.Header("Content-Security-Policy", "default-src 'none'; sandbox")
		h.setBookCache(c, bookCoverCacheMaxAge)
		if checkIfNoneMatch(c, `"`+rawETag+`"`) {
			notModified = true
			return nil
		}
		opened, err := root.Open(cleaned)
		if err != nil {
			return err
		}
		current, err := opened.Stat()
		if err != nil || !os.SameFile(stat, current) {
			opened.Close()
			return fmt.Errorf("upload changed while opening file")
		}
		file = opened
		info = current
		return nil
	})
	if os.IsNotExist(err) {
		response.NotFound(c, "封面不存在")
		return
	}
	if err != nil {
		response.Forbidden(c, "封面访问被拒绝")
		return
	}
	if notModified {
		return
	}
	defer file.Close()
	serveContentWithETag(c, info.Name(), info.ModTime(), rawETag, file)
}

func (h *BooksHandler) UploadCover(c *gin.Context) {
	id := c.Param("id")
	book, ok := h.loadBook(c, id)
	if !ok {
		return
	}

	coverUploadLimit := h.cfg.MaxUploadBytes
	if coverUploadLimit <= 0 || coverUploadLimit > maxCoverUploadBytes {
		coverUploadLimit = maxCoverUploadBytes
	}
	file, ok := readUploadedFormFile(c, coverUploadLimit)
	if !ok {
		return
	}

	ext := strings.ToLower(filepath.Ext(file.Filename))
	if ext == "" {
		switch strings.ToLower(file.Header.Get("Content-Type")) {
		case "image/jpeg":
			ext = ".jpg"
		case "image/png":
			ext = ".png"
		case "image/webp":
			ext = ".webp"
		default:
			ext = ".png"
		}
	}
	switch ext {
	case ".jpg", ".jpeg", ".png", ".webp":
	default:
		response.BadRequest(c, "不支持的封面格式")
		return
	}
	if err := validateUploadedCover(file, ext); err != nil {
		response.BadRequest(c, err.Error())
		return
	}

	source, err := file.Open()
	if err != nil {
		response.InternalError(c, "保存封面失败")
		return
	}
	defer source.Close()
	reqCtx := context.Background()
	if c.Request != nil {
		reqCtx = c.Request.Context()
	}
	cover, err := h.prepareCoverContext(reqCtx, id, ext, source)
	if err != nil {
		if reqCtx.Err() != nil {
			return
		}
		response.InternalError(c, "保存封面失败")
		return
	}
	if reqCtx.Err() != nil {
		h.removeUploadFiles(cover.path, cover.thumb)
		return
	}

	book, err = h.commitCover(book, cover, true)
	if respondStorageError(c, err, "书籍不存在", "保存书籍失败") {
		return
	}

	c.JSON(http.StatusOK, book)
}

func (h *BooksHandler) DeleteCover(c *gin.Context) {
	id := c.Param("id")

	var previous bookCover
	book, err := h.db.UpdateBook(id, storage.PersonalLibrary, func(book *models.Book) bool {
		book.CoverOrigin.MarkEdited()
		previous = bookCover{path: book.CoverPath, thumb: book.CoverThumbPath}
		book.CoverPath = ""
		book.CoverThumbPath = ""
		book.CoverThumbChecked = false
		book.CoverMissing = true
		book.Format = normalizeBookFormat(book.Format, book.Filename)
		return true
	})
	if respondStorageError(c, err, "书籍不存在", "保存书籍失败") {
		return
	}

	if previous.path != "" || previous.thumb != "" {
		h.removePublishedUploadFiles(previous.path, previous.thumb)
	}
	book.Format = normalizeBookFormat(book.Format, book.Filename)
	c.JSON(http.StatusOK, book)
}

func validateUploadedCover(file *multipart.FileHeader, ext string) error {
	header, err := readUploadedFileHeader(file, 512)
	if err != nil {
		return fmt.Errorf("读取上传文件失败")
	}

	contentType := http.DetectContentType(header)
	switch ext {
	case ".jpg", ".jpeg":
		if contentType != "image/jpeg" {
			return fmt.Errorf("上传封面与 JPEG 格式不匹配")
		}
	case ".png":
		if contentType != "image/png" {
			return fmt.Errorf("上传封面与 PNG 格式不匹配")
		}
	case ".webp":
		if contentType != "image/webp" {
			return fmt.Errorf("上传封面与 WEBP 格式不匹配")
		}
	}

	return nil
}

type bookCover struct {
	path         string
	thumb        string
	thumbChecked bool
	missing      bool
}

func (cover bookCover) apply(book *models.Book) {
	book.CoverPath = cover.path
	book.CoverThumbPath = cover.thumb
	book.CoverThumbChecked = cover.thumbChecked
	if cover.path != "" {
		book.CoverMissing = false
		book.CoverOrigin.Automatic = true
	}
}

func (h *BooksHandler) markCoverMissing(snapshot *models.Book) {
	_, err := h.db.UpdateBook(snapshot.ID, snapshot.UserID, func(book *models.Book) bool {
		if book.CoverPath != "" || book.Filename != snapshot.Filename || book.CoverMissing {
			return false
		}
		book.CoverMissing = true
		book.CoverOrigin.Automatic = true
		book.Format = normalizeBookFormat(book.Format, book.Filename)
		return true
	})
	if err != nil && !errors.Is(err, storage.ErrNotFound) {
		logger.Warn("Failed to persist missing cover state",
			slog.String("book_id", snapshot.ID),
			slog.Any("error", err),
		)
	}
}

func (h *BooksHandler) ensureCoverCacheLocked() (chan struct{}, chan struct{}) {
	if h.coverCacheSem == nil {
		h.coverCacheSem = make(chan struct{}, coverCacheMaxConcurrency)
	}
	if h.coverCacheStop == nil {
		h.coverCacheStop = make(chan struct{})
	}
	return h.coverCacheSem, h.coverCacheStop
}

func (h *BooksHandler) enqueueCoverCache(book *models.Book, coverData []byte, contentType string) bool {
	if book == nil || len(coverData) == 0 {
		return false
	}
	return h.enqueueCoverCacheTask(func() {
		h.cacheExtractedCoverWithSlot(book, coverData, contentType, true)
	})
}

func (h *BooksHandler) enqueueCoverCacheTask(task func()) bool {
	if task == nil {
		return false
	}
	h.coverCacheMu.Lock()
	if h.coverCacheClosed {
		h.coverCacheMu.Unlock()
		return false
	}
	sem, _ := h.ensureCoverCacheLocked()
	select {
	case sem <- struct{}{}:
	default:
		h.coverCacheMu.Unlock()
		return false
	}
	h.coverCacheWG.Add(1)
	h.coverCacheMu.Unlock()

	go func() {
		defer func() {
			<-sem
			h.coverCacheWG.Done()
		}()
		task()
	}()
	return true
}

func (h *BooksHandler) isCoverCacheClosed() bool {
	h.coverCacheMu.Lock()
	closed := h.coverCacheClosed
	h.coverCacheMu.Unlock()
	return closed
}

func (h *BooksHandler) acquireCoverCacheSlot(ctx context.Context) (func(), bool) {
	if ctx == nil {
		ctx = context.Background()
	}
	if ctx.Err() != nil {
		return nil, false
	}

	h.coverCacheMu.Lock()
	if h.coverCacheClosed {
		h.coverCacheMu.Unlock()
		return nil, false
	}
	sem, stop := h.ensureCoverCacheLocked()
	h.coverCacheMu.Unlock()

	select {
	case sem <- struct{}{}:
	case <-ctx.Done():
		return nil, false
	case <-stop:
		return nil, false
	}

	if ctx.Err() != nil {
		<-sem
		return nil, false
	}

	h.coverCacheMu.Lock()
	if h.coverCacheClosed {
		h.coverCacheMu.Unlock()
		<-sem
		return nil, false
	}
	h.coverCacheWG.Add(1)
	h.coverCacheMu.Unlock()

	var releaseOnce sync.Once
	return func() {
		releaseOnce.Do(func() {
			<-sem
			h.coverCacheWG.Done()
		})
	}, true
}

func (h *BooksHandler) stopCoverCache() <-chan struct{} {
	h.coverCacheMu.Lock()
	if !h.coverCacheClosed {
		h.coverCacheClosed = true
		if h.coverCacheStop != nil {
			close(h.coverCacheStop)
		}
	}
	if h.coverCacheDone == nil {
		done := make(chan struct{})
		h.coverCacheDone = done
		go func() {
			h.coverCacheWG.Wait()
			h.coverThumbFlights.Close()
			close(done)
		}()
	}
	done := h.coverCacheDone
	h.coverCacheMu.Unlock()
	return done
}

func (h *BooksHandler) cacheExtractedCover(book *models.Book, coverData []byte, contentType string) {
	h.cacheExtractedCoverWithSlot(book, coverData, contentType, false)
}

func (h *BooksHandler) cacheExtractedCoverWithSlot(book *models.Book, coverData []byte, contentType string, slotHeld bool) {
	var (
		cover bookCover
		err   error
	)
	if slotHeld {
		cover, err = h.prepareExtractedCoverWithSlot(book.ID, coverData, contentType)
	} else {
		cover, err = h.prepareExtractedCover(book.ID, coverData, contentType)
	}
	if err == nil {
		_, err = h.commitCover(book, cover, false)
	}
	if err != nil && !errors.Is(err, storage.ErrNotFound) {
		logger.Warn("Failed to cache extracted cover",
			slog.String("book_id", book.ID),
			slog.Any("error", err),
		)
	}
}

func (h *BooksHandler) commitCover(snapshot *models.Book, cover bookCover, replace bool) (*models.Book, error) {
	var previous bookCover
	book, err := h.db.UpdateBook(snapshot.ID, snapshot.UserID, func(book *models.Book) bool {
		if !replace && (book.CoverPath != "" || book.CoverMissing || book.Filename != snapshot.Filename) {
			return false
		}
		previous = bookCover{path: book.CoverPath, thumb: book.CoverThumbPath}
		cover.apply(book)
		if replace {
			book.CoverOrigin.MarkEdited()
		}
		book.Format = normalizeBookFormat(book.Format, book.Filename)
		return true
	})
	h.cleanupCoverCommit(cover, previous, book, err)
	return book, err
}

func (h *BooksHandler) cleanupCoverCommit(candidate, previous bookCover, updated *models.Book, err error) {
	if candidate.path == "" {
		return
	}
	// The candidate's unique path identifies whether the transaction published it.
	if err != nil || updated == nil || updated.CoverPath != candidate.path {
		h.removeUploadFiles(candidate.path, candidate.thumb)
		return
	}

	var obsolete []string
	for _, name := range []string{previous.path, previous.thumb} {
		if name != "" && name != updated.CoverPath && name != updated.CoverThumbPath &&
			!slices.Contains(obsolete, name) {
			obsolete = append(obsolete, name)
		}
	}
	if len(obsolete) > 0 {
		h.removePublishedUploadFiles(obsolete...)
	}
}

func (h *BooksHandler) cacheCoverThumbnail(ctx context.Context, snapshot *models.Book) (*models.Book, error) {
	if snapshot == nil {
		return nil, nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if ctx.Err() != nil || h.isCoverCacheClosed() {
		return snapshot, nil
	}
	book, _, completed, err := h.coverThumbFlights.DoContext(ctx, snapshot.ID+":"+snapshot.CoverPath, 0, func(flightCtx context.Context) (*models.Book, error) {
		release, ok := h.acquireCoverCacheSlot(flightCtx)
		if !ok {
			return snapshot, nil
		}
		defer release()

		thumb, ok := h.prepareCoverThumbnailChecked(snapshot.ID, snapshot.CoverPath)
		if !ok {
			return snapshot, nil
		}
		return h.commitCoverThumbnail(snapshot, thumb)
	})
	if !completed {
		return snapshot, nil
	}
	return book, err
}

func (h *BooksHandler) commitCoverThumbnail(snapshot *models.Book, thumb string) (*models.Book, error) {
	book, err := h.db.UpdateBook(snapshot.ID, snapshot.UserID, func(book *models.Book) bool {
		if book.CoverPath != snapshot.CoverPath || book.CoverThumbPath != "" || (thumb == "" && book.CoverThumbChecked) {
			return false
		}
		book.CoverThumbPath = thumb
		book.CoverThumbChecked = true
		book.Format = normalizeBookFormat(book.Format, book.Filename)
		return true
	})
	if thumb != "" && (err != nil || book == nil || book.CoverThumbPath != thumb) {
		h.removeUploadFiles(thumb)
	}
	return book, err
}

func coverExtForContentType(contentType string) string {
	switch contentType {
	case "image/png":
		return ".png"
	case "image/webp":
		return ".webp"
	case "image/gif":
		return ".gif"
	default:
		return ".jpg"
	}
}

func (h *BooksHandler) prepareExtractedCover(bookID string, data []byte, contentType string) (bookCover, error) {
	return h.prepareExtractedCoverContext(context.Background(), bookID, data, contentType)
}

func (h *BooksHandler) prepareExtractedCoverContext(ctx context.Context, bookID string, data []byte, contentType string) (bookCover, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return bookCover{}, err
	}
	ext := coverExtForContentType(contentType)
	filename, err := h.writeCoverFile(bookID, ext, func(target io.Writer) error {
		_, err := target.Write(data)
		return err
	})
	if err != nil {
		return bookCover{}, err
	}
	release, ok := h.acquireCoverCacheSlot(ctx)
	if !ok {
		if err := ctx.Err(); err != nil {
			h.removeUploadFiles(filename)
			return bookCover{}, err
		}
		return bookCover{path: filename}, nil
	}
	defer release()
	thumb, thumbChecked := h.prepareCoverThumbnailFromBytesChecked(bookID, data)
	return bookCover{path: filename, thumb: thumb, thumbChecked: thumbChecked}, nil
}

func (h *BooksHandler) prepareExtractedCoverWithSlot(bookID string, data []byte, contentType string) (bookCover, error) {
	ext := coverExtForContentType(contentType)
	filename, err := h.writeCoverFile(bookID, ext, func(target io.Writer) error {
		_, err := target.Write(data)
		return err
	})
	if err != nil {
		return bookCover{}, err
	}
	thumb, thumbChecked := h.prepareCoverThumbnailFromBytesChecked(bookID, data)
	return bookCover{path: filename, thumb: thumb, thumbChecked: thumbChecked}, nil
}

func (h *BooksHandler) prepareCover(bookID, ext string, source io.Reader) (bookCover, error) {
	return h.prepareCoverContext(context.Background(), bookID, ext, source)
}

func (h *BooksHandler) prepareCoverContext(ctx context.Context, bookID, ext string, source io.Reader) (bookCover, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return bookCover{}, err
	}
	filename, err := h.writeCoverFile(bookID, ext, func(target io.Writer) error {
		_, err := io.Copy(target, source)
		return err
	})
	if err != nil {
		return bookCover{}, err
	}
	release, ok := h.acquireCoverCacheSlot(ctx)
	if !ok {
		if err := ctx.Err(); err != nil {
			h.removeUploadFiles(filename)
			return bookCover{}, err
		}
		return bookCover{path: filename}, nil
	}
	defer release()
	thumb, thumbChecked := h.prepareCoverThumbnailChecked(bookID, filename)
	return bookCover{path: filename, thumb: thumb, thumbChecked: thumbChecked}, nil
}

func (h *BooksHandler) prepareCoverWithSlot(bookID, ext string, source io.Reader) (bookCover, error) {
	filename, err := h.writeCoverFile(bookID, ext, func(target io.Writer) error {
		_, err := io.Copy(target, source)
		return err
	})
	if err != nil {
		return bookCover{}, err
	}
	thumb, thumbChecked := h.prepareCoverThumbnailChecked(bookID, filename)
	return bookCover{path: filename, thumb: thumb, thumbChecked: thumbChecked}, nil
}

// Each candidate owns its files until a transaction publishes their paths.
// Other requests can safely remove replaced files without reusing those paths.
func (h *BooksHandler) writeCoverFile(bookID, suffix string, write func(io.Writer) error) (string, error) {
	filename := bookID + "." + uuid.NewString() + ".cover" + suffix
	if !validUploadName(filename) {
		return "", fmt.Errorf("invalid cover path")
	}
	cleaned := filepath.Clean(filename)
	err := h.withUploadRoot(func(root *os.Root) error {
		target, err := root.OpenFile(cleaned, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
		if err != nil {
			return err
		}
		bw := bufio.NewWriterSize(target, 32*1024)
		writeErr := write(bw)
		flushErr := bw.Flush()
		var syncErr error
		if writeErr == nil && flushErr == nil {
			syncErr = target.Sync()
		}
		closeErr := target.Close()
		if writeErr != nil || flushErr != nil || syncErr != nil || closeErr != nil {
			return errors.Join(writeErr, flushErr, syncErr, closeErr, root.Remove(cleaned))
		}
		return nil
	})
	if err != nil {
		return "", err
	}
	return filename, nil
}

func (h *BooksHandler) createCoverThumbnail(bookID, coverFilename string) (string, error) {
	source, _, err := h.openUploadFile(coverFilename)
	if err != nil {
		return "", err
	}
	defer source.Close()
	reader := bufio.NewReaderSize(source, 32*1024)
	config, _, err := image.DecodeConfig(reader)
	if err != nil {
		// WebP is intentionally served as-is until a thumbnail encoder is
		// configured; a failed optimization must not reject a valid cover.
		return "", nil
	}
	if config.Width <= coverThumbnailMaxWidth || config.Width <= 0 || config.Height <= 0 {
		return "", nil
	}
	if int64(config.Width)*int64(config.Height) > coverThumbnailMaxPixels {
		return "", nil
	}

	if _, err := source.Seek(0, io.SeekStart); err != nil {
		return "", err
	}
	reader.Reset(source)
	decoded, _, err := image.Decode(reader)
	if err != nil {
		return "", nil
	}
	bounds := decoded.Bounds()
	if bounds.Dx() <= 0 || bounds.Dy() <= 0 {
		return "", nil
	}
	thumbnailHeight := max(1, bounds.Dy()*coverThumbnailMaxWidth/bounds.Dx())
	thumbnail := resizeCoverThumbnail(decoded, coverThumbnailMaxWidth, thumbnailHeight)

	return h.writeCoverFile(bookID, ".thumb.jpg", func(target io.Writer) error {
		return jpeg.Encode(target, thumbnail, &jpeg.Options{Quality: 82})
	})
}

func sampleAxis(dstSize, srcSize, offset int) (p0, p1, w []int) {
	p0 = make([]int, dstSize)
	p1 = make([]int, dstSize)
	w = make([]int, dstSize)
	maxPos := int64(srcSize-1) * 256
	for i := 0; i < dstSize; i++ {
		// Fixed-point 8-bit fractional coordinates mapping destination centers to source centers.
		pos := int(max(0, min(maxPos, (int64(2*i+1)*int64(srcSize)*256)/int64(2*dstSize)-128)))
		ix := pos >> 8
		p0[i] = offset + ix
		p1[i] = offset + min(ix+1, srcSize-1)
		w[i] = pos & 0xff
	}
	return p0, p1, w
}

func blendChannel(c00, c10, c01, c11, fx, fy int) uint8 {
	invX, invY := 256-fx, 256-fy
	top := c00*invX + c10*fx
	bot := c01*invX + c11*fx
	return uint8((top*invY + bot*fy + 32768) >> 16)
}

func flattenRGBAOverWhite(pix []uint8, off int, premultiplied bool) (int, int, int) {
	r, g, b, a := int(pix[off]), int(pix[off+1]), int(pix[off+2]), int(pix[off+3])
	if a == 255 {
		return r, g, b
	}
	if premultiplied {
		invA := 255 - a
		return min(255, r+invA), min(255, g+invA), min(255, b+invA)
	}
	invA := 255*(255-a) + 127
	return (r*a + invA) / 255, (g*a + invA) / 255, (b*a + invA) / 255
}

func resizeCoverRGBA4(dst *image.RGBA, pix []uint8, stride int, minX, minY int, x0, x1, wx, y0, y1, wy []int, premultiplied bool) {
	for y, sy0 := range y0 {
		sy1, fy := y1[y], wy[y]
		row0 := (sy0 - minY) * stride
		row1 := (sy1 - minY) * stride
		dstRow := dst.Pix[y*dst.Stride:]
		for x, sx0 := range x0 {
			cx0, cx1, fx := (sx0-minX)*4, (x1[x]-minX)*4, wx[x]
			r00, g00, b00 := flattenRGBAOverWhite(pix, row0+cx0, premultiplied)
			r10, g10, b10 := flattenRGBAOverWhite(pix, row0+cx1, premultiplied)
			r01, g01, b01 := flattenRGBAOverWhite(pix, row1+cx0, premultiplied)
			r11, g11, b11 := flattenRGBAOverWhite(pix, row1+cx1, premultiplied)
			off := x * 4
			dstRow[off] = blendChannel(r00, r10, r01, r11, fx, fy)
			dstRow[off+1] = blendChannel(g00, g10, g01, g11, fx, fy)
			dstRow[off+2] = blendChannel(b00, b10, b01, b11, fx, fy)
			dstRow[off+3] = 255
		}
	}
}

func resizeCoverThumbnail(src image.Image, dstWidth, dstHeight int) *image.RGBA {
	bounds := src.Bounds()
	srcWidth := bounds.Dx()
	srcHeight := bounds.Dy()
	dst := image.NewRGBA(image.Rect(0, 0, dstWidth, dstHeight))
	if srcWidth <= 0 || srcHeight <= 0 || dstWidth <= 0 || dstHeight <= 0 {
		return dst
	}

	x0, x1, wx := sampleAxis(dstWidth, srcWidth, bounds.Min.X)
	y0, y1, wy := sampleAxis(dstHeight, srcHeight, bounds.Min.Y)

	switch img := src.(type) {
	case *image.YCbCr:
		for y, sy0 := range y0 {
			sy1, fy := y1[y], wy[y]
			dstRow := dst.Pix[y*dst.Stride:]
			for x, sx0 := range x0 {
				sx1, fx := x1[x], wx[x]
				r00, g00, b00 := ycbcrPixel(img, sx0, sy0)
				r10, g10, b10 := ycbcrPixel(img, sx1, sy0)
				r01, g01, b01 := ycbcrPixel(img, sx0, sy1)
				r11, g11, b11 := ycbcrPixel(img, sx1, sy1)
				off := x * 4
				dstRow[off] = blendChannel(r00, r10, r01, r11, fx, fy)
				dstRow[off+1] = blendChannel(g00, g10, g01, g11, fx, fy)
				dstRow[off+2] = blendChannel(b00, b10, b01, b11, fx, fy)
				dstRow[off+3] = 255
			}
		}
	case *image.RGBA:
		resizeCoverRGBA4(dst, img.Pix, img.Stride, img.Rect.Min.X, img.Rect.Min.Y, x0, x1, wx, y0, y1, wy, true)
	case *image.NRGBA:
		resizeCoverRGBA4(dst, img.Pix, img.Stride, img.Rect.Min.X, img.Rect.Min.Y, x0, x1, wx, y0, y1, wy, false)
	default:
		for y := 0; y < dstHeight; y++ {
			sourceY := bounds.Min.Y + y*srcHeight/dstHeight
			dstRow := dst.Pix[y*dst.Stride:]
			for x := 0; x < dstWidth; x++ {
				sourceX := bounds.Min.X + x*srcWidth/dstWidth
				r, g, b, a := src.At(sourceX, sourceY).RGBA()
				invA := uint32(0xffff) - min(a, 0xffff)
				off := x * 4
				dstRow[off] = uint8(min(0xffff, r+invA) >> 8)
				dstRow[off+1] = uint8(min(0xffff, g+invA) >> 8)
				dstRow[off+2] = uint8(min(0xffff, b+invA) >> 8)
				dstRow[off+3] = 255
			}
		}
	}

	return dst
}

func ycbcrPixel(img *image.YCbCr, x, y int) (int, int, int) {
	yi := img.YOffset(x, y)
	ci := img.COffset(x, y)
	r, g, b := color.YCbCrToRGB(img.Y[yi], img.Cb[ci], img.Cr[ci])
	return int(r), int(g), int(b)
}

func (h *BooksHandler) createCoverThumbnailFromBytes(bookID string, data []byte) (string, error) {
	if len(data) == 0 {
		return "", nil
	}
	config, _, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil {
		return "", nil
	}
	if config.Width <= coverThumbnailMaxWidth || config.Width <= 0 || config.Height <= 0 {
		return "", nil
	}
	if int64(config.Width)*int64(config.Height) > coverThumbnailMaxPixels {
		return "", nil
	}
	decoded, _, err := image.Decode(bytes.NewReader(data))
	if err != nil {
		return "", nil
	}
	bounds := decoded.Bounds()
	if bounds.Dx() <= 0 || bounds.Dy() <= 0 {
		return "", nil
	}
	thumbnailHeight := max(1, bounds.Dy()*coverThumbnailMaxWidth/bounds.Dx())
	thumbnail := resizeCoverThumbnail(decoded, coverThumbnailMaxWidth, thumbnailHeight)
	return h.writeCoverFile(bookID, ".thumb.jpg", func(target io.Writer) error {
		return jpeg.Encode(target, thumbnail, &jpeg.Options{Quality: 82})
	})
}

func (h *BooksHandler) prepareCoverThumbnailFromBytesChecked(bookID string, data []byte) (string, bool) {
	startedAt := time.Now()
	thumbnailPath, err := h.createCoverThumbnailFromBytes(bookID, data)
	telemetry.Observe("cover_thumbnail", time.Since(startedAt), 1)
	if err != nil {
		logger.Warn("Failed to create cover thumbnail",
			slog.String("book_id", bookID),
			slog.Any("error", err),
		)
		return "", false
	}
	return thumbnailPath, true
}

func (h *BooksHandler) prepareCoverThumbnailChecked(bookID, coverPath string) (string, bool) {
	startedAt := time.Now()
	thumbnailPath, err := h.createCoverThumbnail(bookID, coverPath)
	telemetry.Observe("cover_thumbnail", time.Since(startedAt), 1)
	if err != nil {
		logger.Warn("Failed to create cover thumbnail",
			slog.String("book_id", bookID),
			slog.Any("error", err),
		)
		return "", false
	}
	return thumbnailPath, true
}
