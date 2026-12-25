package handlers

import (
	"encoding/json"
	"net/http"

	"github.com/gin-gonic/gin"

	"z-reader/backend/response"
	"z-reader/backend/telemetry"
)

// ReportClientMetric accepts one scalar per POST. Never forward a client key as a label.
func ReportClientMetric(c *gin.Context) {
	const invalid = "指标无效"
	if c.ContentType() != "application/json" {
		response.BadRequest(c, invalid)
		return
	}
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 128)
	var fields map[string]json.RawMessage
	if !bindJSON(c, &fields, invalid) {
		return
	}
	if len(fields) != 1 {
		response.BadRequest(c, invalid)
		return
	}
	for field, raw := range fields {
		if field != "reader_open" {
			var ms *int
			if json.Unmarshal(raw, &ms) != nil || ms == nil || !telemetry.ObserveClientDuration(field, *ms) {
				response.BadRequest(c, invalid)
				return
			}
			break
		}
		var success *bool
		if json.Unmarshal(raw, &success) != nil || success == nil {
			response.BadRequest(c, invalid)
			return
		}
		telemetry.ObserveReaderOpen(*success)
	}
	c.Status(http.StatusNoContent)
}
