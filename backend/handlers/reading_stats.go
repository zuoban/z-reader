package handlers

import (
	"errors"
	"net/http"
	"time"

	"github.com/gin-gonic/gin"

	"z-reader/backend/response"
	"z-reader/backend/storage"
)

// RegisterReadingStats mounts both endpoints under the authenticated API group.
func RegisterReadingStats(api *gin.RouterGroup, db *storage.DB) {
	api.GET("/reading-stats", func(c *gin.Context) {
		stats, err := db.ReadingStats(time.Now())
		if err != nil {
			response.InternalError(c, "获取阅读统计失败")
			return
		}
		c.JSON(http.StatusOK, stats)
	})
	api.POST("/reading-stats", func(c *gin.Context) {
		var request struct {
			Checkpoints []storage.ReadingCheckpoint `json:"checkpoints" binding:"min=1,max=64"`
		}
		c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 64<<10)
		if !bindJSON(c, &request, "阅读记录无效") {
			return
		}
		err := db.RecordReadingTime(request.Checkpoints, time.Now())
		if errors.Is(err, storage.ErrInvalidReadingTime) {
			response.BadRequest(c, "阅读记录无效")
			return
		}
		if err != nil {
			response.InternalError(c, "保存阅读统计失败")
			return
		}
		c.Status(http.StatusNoContent)
	})
}
