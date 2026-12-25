package handlers

import (
	"encoding/json"
	"net/http"
	"time"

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
	switch {
	case fields["reader_open"] != nil:
		var success *bool
		if json.Unmarshal(fields["reader_open"], &success) != nil || success == nil {
			response.BadRequest(c, invalid)
			return
		}
		telemetry.ObserveReaderOpen(*success)
	case fields["tts_first_audio_ms"] != nil:
		var ms *int
		if json.Unmarshal(fields["tts_first_audio_ms"], &ms) != nil || ms == nil || *ms < 0 || *ms > 180000 {
			response.BadRequest(c, invalid)
			return
		}
		telemetry.Observe("tts_first_audio", time.Duration(*ms)*time.Millisecond, 1)
	default:
		response.BadRequest(c, invalid)
		return
	}
	c.Status(http.StatusNoContent)
}
