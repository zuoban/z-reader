package middleware

import (
	"cmp"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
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
	var raw [16]byte
	if _, err := rand.Read(raw[:]); err == nil {
		var dst [32]byte
		hex.Encode(dst[:], raw[:])
		return string(dst[:])
	}
	return strconv.FormatInt(time.Now().UnixNano(), 36)
}

// RequestLogger emits a single structured completion record for API and error
// requests, skipping high-frequency successful static assets, SPA shell pages,
// and health probes.
func RequestLogger() gin.HandlerFunc {
	return func(c *gin.Context) {
		startedAt := time.Now()
		c.Next()

		status := c.Writer.Status()
		path := requestRouteLabel(c, status)
		if status < http.StatusBadRequest {
			urlPath := c.Request.URL.Path
			if urlPath == "/healthz" || urlPath == "/readyz" ||
				strings.HasPrefix(urlPath, "/assets/") ||
				path == "static" || path == "spa" {
				return
			}
		}

		logger.Info(
			"HTTP request completed",
			"request_id", c.GetString("request_id"),
			"method", c.Request.Method,
			"path", path,
			"status", status,
			"latency_ms", time.Since(startedAt).Milliseconds(),
			"bytes", c.Writer.Size(),
			"client_ip", c.ClientIP(),
		)
	}
}

func requestRouteLabel(c *gin.Context, status int) string {
	if path := c.FullPath(); path != "" {
		return path
	}
	return classifyUnmatchedPath(c.Request, status)
}

func classifyUnmatchedPath(r *http.Request, status int) string {
	if r == nil || (r.Method != http.MethodGet && r.Method != http.MethodHead) {
		return "unmatched"
	}
	if status >= http.StatusBadRequest {
		return "unmatched"
	}
	name := strings.TrimPrefix(r.URL.Path, "/")
	if isReservedFrontendPath(name) {
		return "unmatched"
	}
	if name == "index.html" || isFrontendSPARoute(r.URL.EscapedPath()) {
		return "spa"
	}
	return "static"
}

func isReservedFrontendPath(name string) bool {
	if strings.ContainsAny(name, "\\\x00") {
		return true
	}
	first, _, _ := strings.Cut(name, "/")
	switch strings.ToLower(first) {
	case "api", "healthz", "readyz", "metrics", "debug":
		return true
	}
	for part := range strings.SplitSeq(name, "/") {
		if strings.HasPrefix(part, ".") {
			return true
		}
	}
	return false
}

func isFrontendSPARoute(escapedPath string) bool {
	name := strings.TrimRight(strings.TrimPrefix(escapedPath, "/"), "/")
	first, id, hasID := strings.Cut(name, "/")
	first, err := url.PathUnescape(first)
	if err != nil {
		return false
	}
	if hasID {
		return strings.EqualFold(first, "read") && id != "" && !strings.Contains(id, "/")
	}
	return first == "" || strings.EqualFold(first, "login") || strings.EqualFold(first, "shelf")
}

type httpMetric struct {
	count       uint64
	durationSec float64
}

type httpMetricKey struct {
	method string
	path   string
	status int
}

type httpMetricsRegistry struct {
	inFlight atomic.Int64
	mu       sync.Mutex
	requests map[httpMetricKey]*httpMetric
}

var httpMetrics = &httpMetricsRegistry{requests: make(map[httpMetricKey]*httpMetric)}

// HTTPMetrics records low-cardinality Prometheus-compatible request metrics.
func HTTPMetrics() gin.HandlerFunc {
	return func(c *gin.Context) {
		startedAt := time.Now()
		httpMetrics.inFlight.Add(1)

		completed := false
		defer func() {
			if !completed {
				httpMetrics.inFlight.Add(-1)
				return
			}
			status := c.Writer.Status()
			key := httpMetricKey{
				method: metricHTTPMethod(c.Request.Method),
				path:   requestRouteLabel(c, status),
				status: status,
			}
			duration := time.Since(startedAt).Seconds()
			httpMetrics.inFlight.Add(-1)
			httpMetrics.mu.Lock()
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
func MetricsHandler(tasks func() (preview, reparse int, err error)) gin.HandlerFunc {
	return func(c *gin.Context) {
		var output strings.Builder
		appendHTTPMetrics(&output)
		telemetry.AppendPrometheus(&output)
		appendRateLimitPrometheus(&output)
		services.AppendTTSPrometheus(&output)
		if tasks != nil {
			preview, reparse, err := tasks()
			output.WriteString("# HELP z_reader_task_backlog Unfinished books including active workers.\n")
			output.WriteString("# TYPE z_reader_task_backlog gauge\n")
			fmt.Fprintf(&output, "z_reader_task_backlog{queue=\"preview\"} %d\n", preview)
			if err == nil {
				fmt.Fprintf(&output, "z_reader_task_backlog{queue=\"reparse\"} %d\n", reparse)
			}
		}
		c.Header("Cache-Control", "no-store")
		c.Data(http.StatusOK, "text/plain; version=0.0.4; charset=utf-8", []byte(output.String()))
	}
}

func appendHTTPMetrics(output *strings.Builder) {
	type row struct {
		method string
		path   string
		status string
		metric httpMetric
	}

	inFlight := httpMetrics.inFlight.Load()
	httpMetrics.mu.Lock()
	rows := make([]row, 0, len(httpMetrics.requests))
	for key, metric := range httpMetrics.requests {
		rows = append(rows, row{
			method: key.method,
			path:   key.path,
			status: strconv.Itoa(key.status),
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

	output.WriteString("# HELP z_reader_http_requests_in_flight Current in-flight HTTP requests.\n")
	output.WriteString("# TYPE z_reader_http_requests_in_flight gauge\n")
	fmt.Fprintf(output, "z_reader_http_requests_in_flight %d\n", inFlight)
	output.WriteString("# HELP z_reader_http_requests_total Completed HTTP requests.\n")
	output.WriteString("# TYPE z_reader_http_requests_total counter\n")
	for _, row := range rows {
		labels := fmt.Sprintf(`method=%q,path=%q,status=%q`, row.method, row.path, row.status)
		fmt.Fprintf(output, "z_reader_http_requests_total{%s} %d\n", labels, row.metric.count)
	}
	output.WriteString("# HELP z_reader_http_request_duration_seconds Total HTTP request duration.\n")
	output.WriteString("# TYPE z_reader_http_request_duration_seconds summary\n")
	for _, row := range rows {
		labels := fmt.Sprintf(`method=%q,path=%q,status=%q`, row.method, row.path, row.status)
		fmt.Fprintf(output, "z_reader_http_request_duration_seconds_sum{%s} %.6f\n", labels, row.metric.durationSec)
		fmt.Fprintf(output, "z_reader_http_request_duration_seconds_count{%s} %d\n", labels, row.metric.count)
	}
}
