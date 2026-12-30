package handlers

import (
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"sync"
	"time"

	"github.com/gin-gonic/gin"

	"z-reader/backend/response"
	"z-reader/backend/storage"
)

// RegisterReadingStats mounts both endpoints under the authenticated API group.
func RegisterReadingStats(api *gin.RouterGroup, db *storage.DB) {
	var (
		cacheMu   sync.RWMutex
		cacheRev  uint64
		cacheDay  string
		cacheETag string
		cacheJSON []byte
	)
	api.GET("/reading-stats", func(c *gin.Context) {
		now := time.Now()
		day := now.UTC().Format(time.DateOnly)
		rev := db.StatsRevision()

		var (
			etag    string
			payload []byte
		)
		if rev > 0 {
			cacheMu.RLock()
			if cacheRev == rev && cacheDay == day && len(cacheJSON) > 0 {
				etag = cacheETag
				payload = cacheJSON
			}
			cacheMu.RUnlock()
		}
		if payload == nil {
			stats, err := db.ReadingStats(now)
			if err != nil {
				response.InternalError(c, "获取阅读统计失败")
				return
			}
			encoded, err := json.Marshal(stats)
			if err != nil {
				response.InternalError(c, "获取阅读统计失败")
				return
			}
			payload = encoded
			etag = `"stats-` + day + `-` + strconv.FormatUint(rev, 16) + `-` + hashBytes(encoded)[:16] + `"`
			if rev > 0 && db.StatsRevision() == rev {
				cacheMu.Lock()
				if db.StatsRevision() == rev {
					cacheRev = rev
					cacheDay = day
					cacheETag = etag
					cacheJSON = encoded
				}
				cacheMu.Unlock()
			}
		}
		c.Header("Cache-Control", "private, no-cache")
		c.Header("ETag", etag)
		if checkIfNoneMatch(c, etag) {
			return
		}
		c.Data(http.StatusOK, "application/json; charset=utf-8", payload)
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
