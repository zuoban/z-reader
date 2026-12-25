package handlers

import (
	"context"
	"errors"
	"net/http"
	"sync"

	"github.com/gin-gonic/gin"

	"z-reader/backend/logger"
	"z-reader/backend/response"
	"z-reader/backend/storage"
)

const batchReparseMaxWorkers = 4

type batchReparseRequest struct {
	IDs  []string `json:"ids"`
	Mode string   `json:"mode"`
}

type batchReparseResponse struct {
	ID         string   `json:"id"`
	Mode       string   `json:"mode"`
	Status     string   `json:"status"`
	IDs        []string `json:"ids"`
	UpdatedIDs []string `json:"updated_ids"`
	FailedIDs  []string `json:"failed_ids"`
	Error      string   `json:"error,omitempty"`
}

func respondReparseJob(c *gin.Context, status int, job *storage.ReparseJob) {
	c.Header("Cache-Control", "no-store")
	if job == nil {
		c.JSON(status, nil)
		return
	}
	result := batchReparseResponse{
		ID: job.ID, Mode: job.Mode, Status: job.Status, IDs: job.IDs, Error: job.Error,
		UpdatedIDs: []string{}, FailedIDs: []string{},
	}
	for i, outcome := range job.Results {
		switch outcome {
		case storage.ReparseUpdated:
			result.UpdatedIDs = append(result.UpdatedIDs, job.IDs[i])
		case storage.ReparseItemFailed:
			result.FailedIDs = append(result.FailedIDs, job.IDs[i])
		}
	}
	c.JSON(status, result)
}

func (h *BooksHandler) BatchReparseMetadata(c *gin.Context) {
	var req batchReparseRequest
	if !bindJSON(c, &req, "请求内容无效") {
		return
	}
	ids, ok := validateBatchBookIDs(c, req.IDs, "请选择要重新解析的图书")
	if !ok {
		return
	}
	mode, ok := reparseMode(c, req.Mode)
	if !ok || c.Request.Context().Err() != nil {
		return
	}
	job, err := h.db.CreateReparseJob(ids, mode)
	if errors.Is(err, storage.ErrReparseBusy) {
		response.Conflict(c, "已有元数据更新任务正在进行")
		return
	}
	if err != nil {
		response.InternalError(c, "创建元数据更新任务失败")
		return
	}
	h.reparseQueue.signal()
	respondReparseJob(c, http.StatusAccepted, job)
}

func (h *BooksHandler) GetBatchReparse(c *gin.Context) {
	job, err := h.db.GetReparseJob()
	if err != nil {
		response.InternalError(c, "读取元数据更新任务失败")
		return
	}
	if id := c.Param("jobID"); id != "" && (job == nil || job.ID != id) {
		response.NotFound(c, "元数据更新任务不存在")
		return
	}
	respondReparseJob(c, http.StatusOK, job)
}

func (h *BooksHandler) CancelBatchReparse(c *gin.Context) {
	job, err := h.reparseQueue.cancelJob(c.Param("jobID"))
	if respondStorageError(c, err, "元数据更新任务不存在", "取消元数据更新任务失败") {
		return
	}
	respondReparseJob(c, http.StatusOK, job)
}

type reparseItem struct {
	job   *storage.ReparseJob
	index int
}

// A single dispatcher waits for all workers from a cancelled job to exit before
// starting the next one. Repeated cancel/submit cannot grow the worker pool.
type reparseQueue struct {
	handler *BooksHandler
	wake    chan struct{}
	done    chan struct{}
	stop    context.CancelFunc

	mu       sync.Mutex
	activeID string
	cancel   context.CancelFunc
}

func newReparseQueue(h *BooksHandler) *reparseQueue {
	ctx, stop := context.WithCancel(context.Background())
	q := &reparseQueue{
		handler: h, stop: stop, wake: make(chan struct{}, 1), done: make(chan struct{}),
	}
	q.signal() // Resume queued or interrupted work on startup.
	go q.run(ctx)
	return q
}

func (q *reparseQueue) signal() {
	select {
	case q.wake <- struct{}{}:
	default:
	}
}

func (q *reparseQueue) cancelJob(id string) (*storage.ReparseJob, error) {
	q.mu.Lock()
	defer q.mu.Unlock()
	job, err := q.handler.db.SetReparseStatus(id, storage.ReparseCancelled, "")
	if err == nil && q.activeID == id {
		q.cancel()
	}
	return job, err
}

func (q *reparseQueue) run(ctx context.Context) {
	defer close(q.done)
	for {
		select {
		case <-ctx.Done():
			return
		case <-q.wake:
		}
		job, err := q.handler.db.GetReparseJob()
		if err != nil {
			logger.Error("Failed to read metadata refresh job", "error", err)
			continue
		}
		if job == nil || !job.Active() || ctx.Err() != nil {
			continue
		}
		if err := q.process(ctx, job.ID); err != nil && !errors.Is(err, storage.ErrNotFound) {
			logger.Error("Metadata refresh failed", "job_id", job.ID, "error", err)
			if _, saveErr := q.handler.db.SetReparseStatus(job.ID, storage.ReparseFailed, "保存任务进度失败"); saveErr != nil {
				logger.Error("Failed to save metadata refresh error", "error", saveErr)
			}
		}
	}
}

func (q *reparseQueue) process(parent context.Context, id string) error {
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	q.mu.Lock()
	q.activeID, q.cancel = id, cancel
	q.mu.Unlock()
	job, err := q.handler.db.SetReparseStatus(id, storage.ReparseRunning, "")
	if err != nil || !job.Active() {
		return err
	}
	pending := make(chan int, len(job.IDs))
	for i, result := range job.Results {
		if result == storage.ReparsePending {
			pending <- i
		}
	}
	close(pending)

	var workers sync.WaitGroup
	var failOnce sync.Once
	var failure error
	for range min(batchReparseMaxWorkers, len(pending)) {
		workers.Go(func() {
			for index := range pending {
				if ctx.Err() != nil {
					return
				}
				item := reparseItem{job: job, index: index}
				_, parseErr := q.handler.reparseBook(ctx, job.IDs[index], job.Mode, &item)
				if parseErr == nil || ctx.Err() != nil {
					continue
				}
				logger.Warn("Failed to refresh book metadata", "book_id", job.IDs[index],
					"reason", parseErr.message, "error", parseErr.err)
				if _, err := q.handler.db.FinishReparseItem(id, index, nil); err != nil {
					failOnce.Do(func() {
						failure = err
						cancel()
					})
					return
				}
			}
		})
	}
	workers.Wait()
	return failure
}
