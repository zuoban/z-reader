package middleware

import (
	"cmp"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gin-gonic/gin"

	"z-reader/backend/logger"
	"z-reader/backend/services"
	"z-reader/backend/telemetry"
)

const requestIDHeader = "X-Request-ID"

// RequestID assigns a server-generated correlation ID to every request. Client
// supplied IDs are intentionally ignored to prevent log-forging and collisions.
func RequestID() gin.HandlerFunc {
	return func(c *gin.Context) {
		id := newRequestID()
		c.Set("request_id", id)
		c.Header(requestIDHeader, id)
		c.Request = c.Request.WithContext(logger.WithRequestID(c.Request.Context(), id))
		c.Next()
	}
}

func newRequestID() string {
	buffer := make([]byte, 16)
	if _, err := rand.Read(buffer); err == nil {
		return hex.EncodeToString(buffer)
	}
	return strconv.FormatInt(time.Now().UnixNano(), 36)
}

// RequestLogger emits a single structured completion record for every request.
func RequestLogger() gin.HandlerFunc {
	return func(c *gin.Context) {
		startedAt := time.Now()
		c.Next()

		path := c.FullPath()
		if path == "" {
			path = "unmatched"
		}
		logger.Info(
			"HTTP request completed",
			"request_id", c.GetString("request_id"),
			"method", c.Request.Method,
			"path", path,
			"status", c.Writer.Status(),
			"latency_ms", time.Since(startedAt).Milliseconds(),
			"bytes", c.Writer.Size(),
			"client_ip", c.ClientIP(),
		)
	}
}

type httpMetric struct {
	count       uint64
	durationSec float64
}

type httpMetricsRegistry struct {
	mu       sync.Mutex
	inFlight int64
	requests map[string]*httpMetric
}

var httpMetrics = &httpMetricsRegistry{requests: make(map[string]*httpMetric)}

// HTTPMetrics records low-cardinality Prometheus-compatible request metrics.
func HTTPMetrics() gin.HandlerFunc {
	return func(c *gin.Context) {
		startedAt := time.Now()
		httpMetrics.mu.Lock()
		httpMetrics.inFlight++
		httpMetrics.mu.Unlock()

		completed := false
		defer func() {
			if !completed {
				httpMetrics.mu.Lock()
				httpMetrics.inFlight--
				httpMetrics.mu.Unlock()
				return
			}
			path := c.FullPath()
			if path == "" {
				path = "unmatched"
			}
			method := metricHTTPMethod(c.Request.Method)
			key := strings.Join([]string{method, path, strconv.Itoa(c.Writer.Status())}, "\x00")
			duration := time.Since(startedAt).Seconds()
			httpMetrics.mu.Lock()
			httpMetrics.inFlight--
			metric := httpMetrics.requests[key]
			if metric == nil {
				metric = &httpMetric{}
				httpMetrics.requests[key] = metric
			}
			metric.count++
			metric.durationSec += duration
			httpMetrics.mu.Unlock()
		}()

		c.Next()
		completed = true
	}
}

// metricHTTPMethod keeps extension methods from creating unbounded metric labels.
func metricHTTPMethod(method string) string {
	switch method {
	case http.MethodGet, http.MethodHead, http.MethodPost, http.MethodPut,
		http.MethodPatch, http.MethodDelete, http.MethodConnect, http.MethodOptions, http.MethodTrace:
		return method
	default:
		return "OTHER"
	}
}

// MetricsHandler exposes an intentionally small, dependency-free Prometheus
// endpoint. It contains no user identifiers, paths with IDs, or request data.
func MetricsHandler(c *gin.Context) {
	type row struct {
		method string
		path   string
		status string
		metric httpMetric
	}

	httpMetrics.mu.Lock()
	inFlight := httpMetrics.inFlight
	rows := make([]row, 0, len(httpMetrics.requests))
	for key, metric := range httpMetrics.requests {
		method, rest, _ := strings.Cut(key, "\x00")
		path, status, _ := strings.Cut(rest, "\x00")
		rows = append(rows, row{
			method: method,
			path:   path,
			status: status,
			metric: *metric,
		})
	}
	httpMetrics.mu.Unlock()

	slices.SortFunc(rows, func(a, b row) int {
		return cmp.Or(
			cmp.Compare(a.method, b.method),
			cmp.Compare(a.path, b.path),
			cmp.Compare(a.status, b.status),
		)
	})

	var output strings.Builder
	output.WriteString("# HELP z_reader_http_requests_in_flight Current in-flight HTTP requests.\n")
	output.WriteString("# TYPE z_reader_http_requests_in_flight gauge\n")
	fmt.Fprintf(&output, "z_reader_http_requests_in_flight %d\n", inFlight)
	output.WriteString("# HELP z_reader_http_requests_total Completed HTTP requests.\n")
	output.WriteString("# TYPE z_reader_http_requests_total counter\n")
	for _, row := range rows {
		labels := fmt.Sprintf(`method=%q,path=%q,status=%q`, row.method, row.path, row.status)
		fmt.Fprintf(&output, "z_reader_http_requests_total{%s} %d\n", labels, row.metric.count)
	}
	output.WriteString("# HELP z_reader_http_request_duration_seconds Total HTTP request duration.\n")
	output.WriteString("# TYPE z_reader_http_request_duration_seconds summary\n")
	for _, row := range rows {
		labels := fmt.Sprintf(`method=%q,path=%q,status=%q`, row.method, row.path, row.status)
		fmt.Fprintf(&output, "z_reader_http_request_duration_seconds_sum{%s} %.6f\n", labels, row.metric.durationSec)
		fmt.Fprintf(&output, "z_reader_http_request_duration_seconds_count{%s} %d\n", labels, row.metric.count)
	}
	telemetry.AppendPrometheus(&output)
	appendRateLimitPrometheus(&output)
	services.AppendTTSPrometheus(&output)

	c.Header("Cache-Control", "no-store")
	c.Data(http.StatusOK, "text/plain; version=0.0.4; charset=utf-8", []byte(output.String()))
}
