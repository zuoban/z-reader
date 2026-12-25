package handlers

import (
	"errors"
	"math"
	"mime"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/gin-gonic/gin/binding"

	"z-reader/backend/models"
	"z-reader/backend/response"
	"z-reader/backend/storage"
	"z-reader/backend/telemetry"
)

const (
	maxProgressCFIRunes    = 16 * 1024
	maxProgressDeviceRunes = 256
	maxProgressBookIDs     = 100
)

type ProgressHandler struct {
	db *storage.DB
}

func NewProgressHandler(db *storage.DB) *ProgressHandler {
	return &ProgressHandler{db: db}
}

type ProgressRequest struct {
	CFI               string     `json:"cfi" form:"cfi"`
	Percentage        float64    `json:"percentage" form:"percentage"`
	DeviceID          string     `json:"device_id" form:"device_id"`
	ExpectedUpdatedAt *time.Time `json:"expected_updated_at" form:"expected_updated_at"`
	CreateOnly        bool       `json:"create_only" form:"create_only"`
}

func (h *ProgressHandler) List(c *gin.Context) {
	bookIDs, hasBookIDs := c.GetQuery("book_ids")
	updatedSince, hasUpdatedSince := c.GetQuery("updated_since")
	if hasBookIDs && hasUpdatedSince {
		response.BadRequest(c, "book_ids 和 updated_since 不能同时使用")
		return
	}

	var (
		progress []models.Progress
		err      error
	)
	switch {
	case hasBookIDs:
		if strings.Count(bookIDs, ",") >= maxProgressBookIDs {
			response.BadRequest(c, "每次最多查询 100 本图书的进度")
			return
		}
		ids := uniqueTrimmed(strings.SplitSeq(bookIDs, ","), maxProgressBookIDs)
		if len(ids) == 0 {
			response.BadRequest(c, "book_ids 不能为空")
			return
		}
		progress, err = h.db.ListProgressForBooks(storage.PersonalLibrary, ids)
	case hasUpdatedSince:
		since, parseErr := time.Parse(time.RFC3339Nano, updatedSince)
		if parseErr != nil {
			response.BadRequest(c, "updated_since 必须是 RFC3339 时间")
			return
		}
		progress, err = h.db.ListProgressUpdatedSince(storage.PersonalLibrary, since)
	default:
		progress, err = h.db.ListProgress(storage.PersonalLibrary)
	}
	if err != nil {
		response.InternalError(c, "获取阅读进度失败")
		return
	}

	c.JSON(http.StatusOK, progress)
}

func (h *ProgressHandler) Get(c *gin.Context) {
	id := c.Param("id")

	progress, err := h.db.GetProgressForBook(id, storage.PersonalLibrary)
	if respondStorageError(c, err, "书籍不存在", "获取阅读进度失败") {
		return
	}

	if progress == nil {
		c.JSON(http.StatusOK, gin.H{
			"book_id":    id,
			"cfi":        "",
			"percentage": 0,
		})
		return
	}

	c.JSON(http.StatusOK, progress)
}

func bindProgress(c *gin.Context, req *ProgressRequest) bool {
	const invalid = "请求内容无效"
	mediaType, _, err := mime.ParseMediaType(c.GetHeader("Content-Type"))
	if !acceptRequest(c, err, invalid) {
		return false
	}
	switch mediaType {
	case gin.MIMEJSON:
		return bindJSON(c, req, invalid)
	case gin.MIMEPOSTForm:
		if !acceptRequest(c, c.Request.ParseForm(), invalid) {
			return false
		}
		for name, values := range c.Request.PostForm {
			if !utf8.ValidString(name) || len(values) != 1 || !utf8.ValidString(values[0]) {
				response.BadRequest(c, invalid)
				return false
			}
		}
		return acceptRequest(c, c.ShouldBindWith(req, binding.FormPost), invalid)
	default:
		response.BadRequest(c, invalid)
		return false
	}
}

func (h *ProgressHandler) Save(c *gin.Context) {
	id := c.Param("id")
	var req ProgressRequest
	if !bindProgress(c, &req) {
		return
	}

	req.CFI = strings.TrimSpace(req.CFI)
	req.DeviceID = strings.TrimSpace(req.DeviceID)
	if req.CFI == "" {
		response.BadRequest(c, "缺少阅读位置")
		return
	}
	if utf8.RuneCountInString(req.CFI) > maxProgressCFIRunes {
		response.BadRequest(c, "阅读位置过长")
		return
	}
	if utf8.RuneCountInString(req.DeviceID) > maxProgressDeviceRunes {
		response.BadRequest(c, "设备标识过长")
		return
	}

	if math.IsNaN(req.Percentage) || math.IsInf(req.Percentage, 0) || req.Percentage < 0 || req.Percentage > 100 {
		response.BadRequest(c, "阅读进度必须在 0 到 100 之间")
		return
	}

	if req.CreateOnly && req.ExpectedUpdatedAt != nil {
		response.BadRequest(c, "不能同时指定仅创建和预期版本")
		return
	}

	progress := &models.Progress{
		BookID:     id,
		UserID:     storage.PersonalLibrary,
		CFI:        req.CFI,
		Percentage: req.Percentage,
		DeviceID:   req.DeviceID,
	}

	writeStartedAt := time.Now()
	var err error
	if req.CreateOnly {
		err = h.db.CreateProgress(progress, storage.PersonalLibrary)
	} else {
		err = h.db.SaveProgressIfCurrent(progress, storage.PersonalLibrary, req.ExpectedUpdatedAt)
	}
	if errors.Is(err, storage.ErrProgressConflict) {
		telemetry.ObserveProgressWrite(true)
		current, getErr := h.db.GetProgress(id, storage.PersonalLibrary)
		if getErr != nil {
			response.InternalError(c, "获取最新阅读进度失败")
			return
		}
		c.JSON(http.StatusConflict, gin.H{
			"error":    "阅读进度已在其他设备更新",
			"progress": current,
		})
		return
	}
	if respondStorageError(c, err, "书籍不存在", "保存阅读进度失败") {
		return
	}
	telemetry.ObserveProgressWrite(false)
	telemetry.Observe("progress_save", time.Since(writeStartedAt), 1)

	c.JSON(http.StatusOK, progress)
}
