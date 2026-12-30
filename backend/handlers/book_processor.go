package handlers

import (
	"context"
	"errors"
	"log/slog"
	"os"
	"sync"
	"time"

	"z-reader/backend/bookrender"
	"z-reader/backend/logger"
	"z-reader/backend/models"
	"z-reader/backend/storage"
	"z-reader/backend/telemetry"
)

const (
	bookProcessingWorkers     = 2
	bookProcessingQueueSize   = 32
	bookRecoveryScanBatchSize = 64
)

type bookProcessingJob struct {
	bookID       string
	userID       string
	initialTitle string
}

// bookProcessor bounds CPU and disk intensive EPUB preview extraction so an
// upload request only needs to persist the book and its content hash.
type bookProcessor struct {
	handler      *BooksHandler
	jobs         chan bookProcessingJob
	mu           sync.Mutex
	overflow     []bookProcessingJob
	pendingSet   map[string]struct{}
	closed       bool
	runCtx       context.Context
	cancelRun    context.CancelFunc
	notify       chan struct{}
	stopFeeder   chan struct{}
	stopRecovery chan struct{}
	done         chan struct{}
	recoveryWG   sync.WaitGroup
	feederWG     sync.WaitGroup
	workerWG     sync.WaitGroup
	closeOnce    sync.Once
}

func newBookProcessor(handler *BooksHandler) *bookProcessor {
	runCtx, cancelRun := context.WithCancel(context.Background())
	return &bookProcessor{
		handler:      handler,
		jobs:         make(chan bookProcessingJob, bookProcessingQueueSize),
		pendingSet:   make(map[string]struct{}),
		runCtx:       runCtx,
		cancelRun:    cancelRun,
		notify:       make(chan struct{}, 1),
		stopFeeder:   make(chan struct{}),
		stopRecovery: make(chan struct{}),
		done:         make(chan struct{}),
	}
}

func (processor *bookProcessor) start() {
	processor.workerWG.Add(bookProcessingWorkers)
	for range bookProcessingWorkers {
		go func() {
			defer processor.workerWG.Done()
			for job := range processor.jobs {
				if processor.isClosed() {
					processor.mu.Lock()
					delete(processor.pendingSet, job.bookID)
					processor.mu.Unlock()
					continue
				}
				processor.handler.processBookPreview(job)
				processor.mu.Lock()
				delete(processor.pendingSet, job.bookID)
				processor.mu.Unlock()
			}
		}()
	}

	processor.feederWG.Add(1)
	go processor.runFeeder()

	if processor.handler.db != nil {
		processor.recoveryWG.Add(1)
		go processor.recoverPendingBooks()
	}
}

func (p *bookProcessor) isClosed() bool {
	p.mu.Lock()
	closed := p.closed
	p.mu.Unlock()
	return closed
}

func (p *bookProcessor) signalFeeder() {
	select {
	case p.notify <- struct{}{}:
	default:
	}
}

func (p *bookProcessor) enqueue(job bookProcessingJob) {
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return
	}
	if job.bookID != "" {
		if _, exists := p.pendingSet[job.bookID]; exists {
			p.mu.Unlock()
			return
		}
		p.pendingSet[job.bookID] = struct{}{}
	}
	if len(p.overflow) == 0 {
		select {
		case p.jobs <- job:
			p.mu.Unlock()
			return
		default:
		}
	}
	p.overflow = append(p.overflow, job)
	p.mu.Unlock()
	p.signalFeeder()
}

func (p *bookProcessor) runFeeder() {
	defer p.feederWG.Done()
	defer close(p.jobs)
	for {
		p.mu.Lock()
		if p.closed {
			// Leave unstarted overflow jobs in pending state for startup recovery
			// so graceful shutdown finishes quickly instead of hitting SIGKILL.
			for i := range p.overflow {
				delete(p.pendingSet, p.overflow[i].bookID)
			}
			p.overflow = nil
			p.mu.Unlock()
			return
		}
		if len(p.overflow) == 0 {
			p.mu.Unlock()
			select {
			case <-p.notify:
			case <-p.stopFeeder:
				return
			}
			continue
		}
		job := p.overflow[0]
		p.overflow[0] = bookProcessingJob{}
		p.overflow = p.overflow[1:]
		if len(p.overflow) == 0 {
			p.overflow = nil
		}
		p.mu.Unlock()

		select {
		case p.jobs <- job:
		case <-p.stopFeeder:
			p.mu.Lock()
			delete(p.pendingSet, job.bookID)
			p.mu.Unlock()
			return
		}
	}
}

func (p *bookProcessor) recoverPendingBooks() {
	defer p.recoveryWG.Done()
	cursor := ""
	for {
		select {
		case <-p.stopRecovery:
			return
		default:
		}
		books, nextCursor, err := p.handler.db.ListBooksByCursor(
			storage.PersonalLibrary, cursor, bookRecoveryScanBatchSize,
		)
		if err != nil {
			logger.Warn("Failed to scan pending books for startup recovery",
				slog.Any("error", err),
			)
			return
		}
		for i := range books {
			select {
			case <-p.stopRecovery:
				return
			default:
			}
			if books[i].ProcessingState == models.BookProcessingPending {
				p.enqueue(bookProcessingJob{
					bookID:       books[i].ID,
					userID:       books[i].UserID,
					initialTitle: books[i].Title,
				})
			}
		}
		if nextCursor == "" {
			return
		}
		cursor = nextCursor
	}
}

func (p *bookProcessor) stopAsync() <-chan struct{} {
	p.closeOnce.Do(func() {
		close(p.stopRecovery)

		p.mu.Lock()
		p.closed = true
		p.mu.Unlock()
		if p.cancelRun != nil {
			p.cancelRun()
		}
		close(p.stopFeeder)
		p.signalFeeder()

		go func() {
			p.recoveryWG.Wait()
			p.feederWG.Wait()
			p.workerWG.Wait()
			close(p.done)
		}()
	})
	return p.done
}

// TaskBacklog counts unfinished books, including active workers. pendingSet covers
// the channel, overflow and any job in transit between the feeder and workers.
func (h *BooksHandler) TaskBacklog() (preview, reparse int, err error) {
	p := h.processor
	p.mu.Lock()
	preview = len(p.pendingSet)
	p.mu.Unlock()

	// Only one bounded reparse job is retained. Read its committed state so
	// cancellations and restart recovery appear without maintaining a shadow queue.
	job, err := h.db.GetReparseJob()
	if err == nil && job != nil && job.Active() {
		for _, result := range job.Results {
			if result == storage.ReparsePending {
				reparse++
			}
		}
	}
	return preview, reparse, err
}

func (h *BooksHandler) enqueueBookProcessing(book *models.Book) {
	if h.processor == nil || book == nil {
		return
	}
	h.processor.enqueue(bookProcessingJob{
		bookID:       book.ID,
		userID:       book.UserID,
		initialTitle: book.Title,
	})
}

// Close drains accepted background jobs bounded by ctx. Call it after the HTTP
// server has stopped accepting requests and before closing the database.
func (h *BooksHandler) Close(ctx context.Context) error {
	if ctx == nil {
		ctx = context.Background()
	}

	var legacyDone <-chan struct{}
	if h.legacyHashes != nil {
		legacyDone = h.legacyHashes.stopAsync()
	}
	var processorDone <-chan struct{}
	if h.processor != nil {
		processorDone = h.processor.stopAsync()
	}
	var reparseDone <-chan struct{}
	if h.reparseQueue != nil {
		h.reparseQueue.stop()
		reparseDone = h.reparseQueue.done
	}
	coverDone := h.stopCoverCache()

	for _, done := range []<-chan struct{}{legacyDone, processorDone, reparseDone, coverDone} {
		if done == nil {
			continue
		}
		select {
		case <-done:
			continue
		default:
		}
		select {
		case <-done:
		case <-ctx.Done():
			return ctx.Err()
		}
	}

	if h.renderEngine == nil {
		h.closeUploadRoot()
		return nil
	}
	closeDone := make(chan error, 1)
	go func() {
		h.renderCloseOnce.Do(func() {
			h.renderCloseErr = h.renderEngine.Close()
			h.closeUploadRoot()
		})
		closeDone <- h.renderCloseErr
	}()
	select {
	case err := <-closeDone:
		return err
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (h *BooksHandler) processBookPreview(job bookProcessingJob) {
	book, err := h.db.GetBookForUser(job.bookID, job.userID)
	if err != nil {
		logger.Error("Failed to load book for background processing",
			slog.String("book_id", job.bookID),
			slog.Any("error", err),
		)
		return
	}
	if book == nil || book.ProcessingState != models.BookProcessingPending {
		return
	}

	file, info, err := h.openUploadFile(book.Filename)
	if err != nil {
		h.markBookProcessingFailed(job, err)
		return
	}
	defer file.Close()

	startedAt := time.Now()
	format := normalizeBookFormat(book.Format, book.Filename)
	metadata, coverData, contentType, err := extractBookPreview(file, format)
	if err == nil && (h.processor == nil || !h.processor.isClosed()) {
		procCtx := h.processorContext()
		needPDFCover := format == "pdf" && len(coverData) == 0 && book.CoverPath == "" && !book.CoverMissing
		if h.renderEngine != nil && h.cfg != nil && h.cfg.RenderCacheDir != "" {
			bookCopy := *book
			bookCopy.Format = format
			// Use the same metadata as the pending update so the first reader can
			// reuse the warmed manifest without scanning the archive again.
			applyPreviewMetadata(&bookCopy, job.initialTitle, *metadata)
			if format == "pdf" {
				_, pdfCover, coverErr := h.renderEngine.PreparePDFUpload(procCtx, &bookCopy, file, needPDFCover)
				if needPDFCover && len(pdfCover) > 0 {
					coverData = pdfCover
					contentType = bookrender.DetectImageContentType(pdfCover)
				} else if needPDFCover && coverErr != nil && procCtx.Err() == nil {
					logger.Warn("Failed to render first PDF page as cover", slog.Any("error", coverErr))
				}
			} else {
				_, _ = h.renderEngine.GetManifestWithOpener(procCtx, &bookCopy, info, func() (*os.File, error) {
					f, _, openErr := h.openUploadFile(book.Filename)
					return f, openErr
				})
			}
		} else if needPDFCover {
			coverData, contentType = h.extractPDFCover(procCtx, file)
		}
	}
	telemetry.Observe("book_preview", time.Since(startedAt), 1)
	if err != nil {
		h.markBookProcessingFailed(job, err)
		return
	}
	procCtx := h.processorContext()
	if (h.processor != nil && h.processor.isClosed()) || procCtx.Err() != nil {
		return
	}

	var cover bookCover
	if len(coverData) > 0 && book.CoverPath == "" && !book.CoverMissing {
		cover, err = h.prepareExtractedCoverContext(procCtx, book.ID, coverData, contentType)
		if err != nil {
			if (h.processor != nil && h.processor.isClosed()) || procCtx.Err() != nil {
				return
			}
			logger.Warn("Failed to cache book cover during background processing",
				slog.String("book_id", book.ID),
				slog.Any("error", err),
			)
		}
	} else if len(coverData) == 0 && book.CoverPath == "" && supportsExtractedCoverFormat(format) {
		cover.missing = true
	}
	if (h.processor != nil && h.processor.isClosed()) || procCtx.Err() != nil {
		if cover.path != "" || cover.thumb != "" {
			h.removeUploadFiles(cover.path, cover.thumb)
		}
		return
	}
	completed := h.completeBookPreview(job, book.Filename, *metadata, cover)
	if completed != nil && h.renderEngine != nil &&
		completed.ContentHash != "" && format != "cbz" &&
		(h.processor == nil || !h.processor.isClosed()) && procCtx.Err() == nil {
		indexedBook := *completed
		indexedBook.Format = format
		filename := indexedBook.Filename
		if idxErr := h.renderEngine.IndexBookForLibrarySearch(procCtx, &indexedBook, func() (*os.File, error) {
			f, _, openErr := h.openUploadFile(filename)
			return f, openErr
		}); idxErr == nil && procCtx.Err() == nil {
			if existing, getErr := h.db.GetBookForUser(indexedBook.ID, indexedBook.UserID); getErr == nil && existing == nil {
				_ = h.renderEngine.PurgeBook(indexedBook.ID)
			}
		}
	}
}

func (h *BooksHandler) processorContext() context.Context {
	if h != nil && h.processor != nil && h.processor.runCtx != nil {
		return h.processor.runCtx
	}
	return context.Background()
}

func (h *BooksHandler) extractPDFCover(ctx context.Context, file *os.File) ([]byte, string) {
	if h.renderEngine == nil || file == nil {
		return nil, ""
	}
	info, err := file.Stat()
	if err != nil {
		return nil, ""
	}
	if ctx == nil {
		ctx = context.Background()
	}

	data, err := h.renderEngine.RenderPDFCover(ctx, file, info.Size())
	if err != nil || len(data) == 0 {
		if err != nil && ctx.Err() == nil {
			logger.Warn("Failed to render first PDF page as cover", slog.Any("error", err))
		}
		return nil, ""
	}
	return data, bookrender.DetectImageContentType(data)
}

func applyPreviewMetadata(book *models.Book, initialTitle string, metadata epubMetadata) {
	title := sanitizeExtractedMetadataValue(metadata.Title, maxBookTitleRunes)
	author := sanitizeExtractedMetadataValue(metadata.Author, maxBookAuthorRunes)
	if title != "" && !book.TitleOrigin.Manual() && book.Title == initialTitle {
		book.Title = title
		book.TitleOrigin.Automatic = true
	}
	if author != "" && !book.AuthorOrigin.Manual() && book.Author == "" {
		book.Author = author
		book.AuthorOrigin.Automatic = true
	}
}

func (h *BooksHandler) completeBookPreview(job bookProcessingJob, filename string, metadata epubMetadata, cover bookCover) *models.Book {
	var previous bookCover
	book, err := h.db.UpdateBook(job.bookID, job.userID, func(book *models.Book) bool {
		if book.ProcessingState != models.BookProcessingPending || book.Filename != filename {
			return false
		}
		applyPreviewMetadata(book, job.initialTitle, metadata)
		if cover.path != "" && book.CoverPath == "" && !book.CoverMissing {
			previous.thumb = book.CoverThumbPath
			cover.apply(book)
		} else if cover.missing && book.CoverPath == "" && !book.CoverMissing {
			book.CoverMissing = true
			book.CoverOrigin.Automatic = true
		}
		book.ProcessingState = models.BookProcessingReady
		book.PendingTitleEdited = false
		book.PendingAuthorEdited = false
		book.Format = normalizeBookFormat(book.Format, book.Filename)
		return true
	})
	h.cleanupCoverCommit(cover, previous, book, err)
	if err != nil {
		if !errors.Is(err, storage.ErrNotFound) {
			logger.Error("Failed to save processed book preview",
				slog.String("book_id", job.bookID),
				slog.Any("error", err),
			)
		}
		return nil
	}
	if book == nil || book.ProcessingState != models.BookProcessingReady || book.Filename != filename {
		return nil
	}
	return book
}

func (h *BooksHandler) markBookProcessingFailed(job bookProcessingJob, processingErr error) {
	logger.Warn("Failed to process uploaded book",
		slog.String("book_id", job.bookID),
		slog.Any("error", processingErr),
	)

	_, err := h.db.UpdateBook(job.bookID, job.userID, func(book *models.Book) bool {
		if book.ProcessingState != models.BookProcessingPending {
			return false
		}
		book.ProcessingState = models.BookProcessingFailed
		book.PendingTitleEdited = false
		book.PendingAuthorEdited = false
		return true
	})
	if err != nil && !errors.Is(err, storage.ErrNotFound) {
		logger.Error("Failed to save book processing status",
			slog.String("book_id", job.bookID),
			slog.Any("error", err),
		)
	}
}
