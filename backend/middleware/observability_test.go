package middleware

import (
	"bytes"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"

	"z-reader/backend/logger"
	"z-reader/backend/telemetry"
)

func TestRequestIDAddsResponseHeaderAndContextValue(t *testing.T) {
	gin.SetMode(gin.TestMode)
	router := gin.New()
	router.Use(RequestID())
	router.GET("/check", func(c *gin.Context) {
		c.String(http.StatusOK, logger.RequestID(c.Request.Context()))
	})

	recorder := httptest.NewRecorder()
	router.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/check", nil))

	id := recorder.Header().Get(requestIDHeader)
	if len(id) != 32 || recorder.Body.String() != id {
		t.Fatalf("unexpected request ID response header=%q body=%q", id, recorder.Body.String())
	}
}

func TestMetricsHandlerReportsCompletedRoute(t *testing.T) {
	gin.SetMode(gin.TestMode)
	router := gin.New()
	router.Use(HTTPMetrics())
	router.GET("/books/:id", func(c *gin.Context) { c.Status(http.StatusNoContent) })
	router.GET("/metrics", MetricsHandler(nil))

	router.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/books/book-1", nil))
	recorder := httptest.NewRecorder()
	router.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/metrics", nil))

	if recorder.Code != http.StatusOK || !strings.Contains(recorder.Body.String(), `path="/books/:id"`) {
		t.Fatalf("expected route metrics, got status=%d body=%s", recorder.Code, recorder.Body.String())
	}
}

func TestHTTPMetricsGroupsExtensionMethods(t *testing.T) {
	gin.SetMode(gin.TestMode)
	previous := httpMetrics
	httpMetrics = &httpMetricsRegistry{requests: make(map[httpMetricKey]*httpMetric)}
	t.Cleanup(func() { httpMetrics = previous })

	router := gin.New()
	router.Use(HTTPMetrics())
	router.GET("/metrics", MetricsHandler(nil))
	for _, method := range []string{"PROPFIND", "MKCOL"} {
		req := httptest.NewRequest(method, "/", nil)
		router.ServeHTTP(httptest.NewRecorder(), req)
	}

	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/metrics", nil))
	body := rec.Body.String()
	want := `z_reader_http_requests_total{method="OTHER",path="unmatched",status="404"} 2` + "\n"
	if rec.Code != http.StatusOK || !strings.Contains(body, want) {
		t.Fatalf("expected one series for extension methods, got status=%d body=%s", rec.Code, body)
	}
	if strings.Contains(body, "PROPFIND") || strings.Contains(body, "MKCOL") {
		t.Fatal("metrics contain raw extension method labels")
	}
}

func TestMetricsHandlerReportsOperationHistogram(t *testing.T) {
	gin.SetMode(gin.TestMode)
	telemetry.Observe("book_search", 20*time.Millisecond, 4)
	router := gin.New()
	router.GET("/metrics", MetricsHandler(nil))
	recorder := httptest.NewRecorder()
	router.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/metrics", nil))

	body := recorder.Body.String()
	if recorder.Code != http.StatusOK ||
		!strings.Contains(body, `operation="book_search"`) ||
		!strings.Contains(body, "z_reader_operation_items_total") {
		t.Fatalf("expected operation metrics, got status=%d body=%s", recorder.Code, body)
	}
}

func TestMetricsHandlerDoesNotInitializeTTSRuntime(t *testing.T) {
	gin.SetMode(gin.TestMode)
	router := gin.New()
	router.GET("/metrics", MetricsHandler(nil))
	recorder := httptest.NewRecorder()
	router.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/metrics", nil))

	if strings.Contains(recorder.Body.String(), "z_reader_tts_queue_depth") {
		t.Fatalf("expected inactive TTS metrics to be omitted, got %s", recorder.Body.String())
	}
}

func TestMetricsHandlerReportsRateLimitRejections(t *testing.T) {
	previousClientIP := rateLimitRejectionsIP.Load()
	previousGlobal := rateLimitRejectionsGlobal.Load()
	rateLimitRejectionsIP.Store(0)
	rateLimitRejectionsGlobal.Store(0)
	t.Cleanup(func() {
		rateLimitRejectionsIP.Store(previousClientIP)
		rateLimitRejectionsGlobal.Store(previousGlobal)
	})

	rateLimitRejectionsIP.Add(1)
	rateLimitRejectionsGlobal.Add(2)
	gin.SetMode(gin.TestMode)
	router := gin.New()
	router.GET("/metrics", MetricsHandler(nil))
	recorder := httptest.NewRecorder()
	router.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/metrics", nil))

	body := recorder.Body.String()
	for _, want := range []string{
		`z_reader_rate_limit_rejections_total{scope="client_ip"} 1`,
		`z_reader_rate_limit_rejections_total{scope="global"} 2`,
	} {
		if !strings.Contains(body, want) {
			t.Fatalf("expected %q in metrics body, got %s", want, body)
		}
	}
}

func TestHTTPMetricsDecrementsInFlightOnUncaughtPanic(t *testing.T) {
	gin.SetMode(gin.TestMode)
	previous := httpMetrics
	httpMetrics = &httpMetricsRegistry{requests: make(map[httpMetricKey]*httpMetric)}
	t.Cleanup(func() { httpMetrics = previous })

	router := gin.New()
	router.Use(HTTPMetrics())
	router.GET("/panic", func(c *gin.Context) {
		panic("uncaught handler panic")
	})

	panicked := false
	func() {
		defer func() {
			if recover() != nil {
				panicked = true
			}
		}()
		router.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/panic", nil))
	}()

	if !panicked {
		t.Fatal("expected uncaught panic to propagate")
	}
	inFlight := httpMetrics.inFlight.Load()
	if inFlight != 0 {
		t.Fatalf("inFlight = %d after panic, want 0", inFlight)
	}
}

func TestRequestLoggerLogsMatchedAndUnmatchedRoutes(t *testing.T) {
	gin.SetMode(gin.TestMode)
	router := gin.New()
	router.Use(RequestID(), RequestLogger())
	router.GET("/ping", func(c *gin.Context) {
		c.String(http.StatusOK, "pong")
	})

	recMatched := httptest.NewRecorder()
	router.ServeHTTP(recMatched, httptest.NewRequest(http.MethodGet, "/ping", nil))
	if recMatched.Code != http.StatusOK || recMatched.Body.String() != "pong" {
		t.Fatalf("matched route got status=%d body=%q", recMatched.Code, recMatched.Body.String())
	}

	recUnmatched := httptest.NewRecorder()
	router.ServeHTTP(recUnmatched, httptest.NewRequest(http.MethodGet, "/missing", nil))
	if recUnmatched.Code != http.StatusNotFound {
		t.Fatalf("unmatched route got status=%d, want 404", recUnmatched.Code)
	}
}

func TestMetricsHandlerGroupsPrometheusFamiliesAndDisablesCache(t *testing.T) {
	gin.SetMode(gin.TestMode)
	previous := httpMetrics
	httpMetrics = &httpMetricsRegistry{requests: make(map[httpMetricKey]*httpMetric)}
	t.Cleanup(func() { httpMetrics = previous })

	router := gin.New()
	router.Use(HTTPMetrics())
	router.GET("/books/:id", func(c *gin.Context) { c.Status(http.StatusNoContent) })
	router.GET("/metrics", MetricsHandler(nil))

	router.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/books/1", nil))
	router.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/missing", nil))

	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/metrics", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
	if got := rec.Header().Get("Cache-Control"); got != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", got)
	}

	body := rec.Body.String()
	totalHelp := strings.Index(body, "# HELP z_reader_http_requests_total ")
	durHelp := strings.Index(body, "# HELP z_reader_http_request_duration_seconds ")
	durType := strings.Index(body, "# TYPE z_reader_http_request_duration_seconds ")
	lastTotal := strings.LastIndex(body, `z_reader_http_requests_total{`)
	firstDurSample := strings.Index(body, `z_reader_http_request_duration_seconds_sum{`)
	if totalHelp < 0 || durHelp <= totalHelp || durType <= durHelp ||
		lastTotal <= totalHelp || lastTotal >= durHelp || firstDurSample <= durType {
		t.Fatalf("HTTP metric families are not cleanly grouped:\n%s", body)
	}
}

func TestMetricsTaskBacklogPartialFailure(t *testing.T) {
	for _, err := range []error{nil, http.ErrServerClosed} {
		rec := httptest.NewRecorder()
		ctx, _ := gin.CreateTestContext(rec)
		MetricsHandler(func() (int, int, error) { return 7, 3, err })(ctx)
		body := rec.Body.String()
		if !strings.Contains(body, `z_reader_task_backlog{queue="preview"} 7`) ||
			strings.Contains(body, `z_reader_task_backlog{queue="reparse"} 3`) != (err == nil) {
			t.Fatalf("incorrect backlog with error %v: %s", err, body)
		}
	}
}

func TestHTTPMetricsClassifiesFrontendSPAStaticAndUnmatchedRoutes(t *testing.T) {
	gin.SetMode(gin.TestMode)
	previous := httpMetrics
	httpMetrics = &httpMetricsRegistry{requests: make(map[httpMetricKey]*httpMetric)}
	t.Cleanup(func() { httpMetrics = previous })

	router := gin.New()
	router.Use(HTTPMetrics())
	router.GET("/readyz", func(c *gin.Context) { c.Status(http.StatusOK) })
	router.GET("/metrics", MetricsHandler(nil))
	router.NoRoute(func(c *gin.Context) {
		switch c.Request.URL.Path {
		case "/", "/index.html", "/login", "/shelf", "/read/book-42":
			c.Data(http.StatusOK, "text/html; charset=utf-8", []byte("<html></html>"))
		case "/assets/index-Ab12_345.js", "/sw.js", "/manifest.json":
			c.Data(http.StatusOK, "text/javascript; charset=utf-8", []byte("export {};"))
		case "/boom":
			c.Status(http.StatusInternalServerError)
		default:
			c.Status(http.StatusNotFound)
		}
	})

	requests := []struct {
		method string
		target string
	}{
		{http.MethodGet, "/readyz"},
		{http.MethodGet, "/"},
		{http.MethodGet, "/index.html"},
		{http.MethodGet, "/login"},
		{http.MethodGet, "/shelf"},
		{http.MethodGet, "/read/book-42"},
		{http.MethodHead, "/assets/index-Ab12_345.js"},
		{http.MethodGet, "/sw.js"},
		{http.MethodGet, "/manifest.json"},
		{http.MethodGet, "/assets/missing.js"},
		{http.MethodGet, "/api/missing"},
		{http.MethodGet, "/boom"},
	}
	for _, tc := range requests {
		router.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(tc.method, tc.target, nil))
	}

	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/metrics", nil))
	body := rec.Body.String()

	for _, want := range []string{
		`z_reader_http_requests_total{method="GET",path="/readyz",status="200"} 1` + "\n",
		`z_reader_http_requests_total{method="GET",path="spa",status="200"} 5` + "\n",
		`z_reader_http_requests_total{method="HEAD",path="static",status="200"} 1` + "\n",
		`z_reader_http_requests_total{method="GET",path="static",status="200"} 2` + "\n",
		`z_reader_http_requests_total{method="GET",path="unmatched",status="404"} 2` + "\n",
		`z_reader_http_requests_total{method="GET",path="unmatched",status="500"} 1` + "\n",
	} {
		if !strings.Contains(body, want) {
			t.Fatalf("missing metric %q in:\n%s", want, body)
		}
	}
	for _, forbidden := range []string{"book-42", "index-Ab12_345.js", "/login", "/boom"} {
		if strings.Contains(body, forbidden) {
			t.Fatalf("metrics leaked high-cardinality path %q:\n%s", forbidden, body)
		}
	}
}

func TestRequestLoggerSkipsHealthProbesSPAAndStaticButLogsAPIAndErrors(t *testing.T) {
	gin.SetMode(gin.TestMode)
	var buf bytes.Buffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&buf, &slog.HandlerOptions{Level: slog.LevelInfo})))
	t.Cleanup(func() { slog.SetDefault(prev) })

	router := gin.New()
	router.Use(RequestID(), RequestLogger())
	router.GET("/readyz", func(c *gin.Context) { c.Status(http.StatusOK) })
	router.GET("/api/books", func(c *gin.Context) { c.Status(http.StatusOK) })
	router.NoRoute(func(c *gin.Context) {
		switch c.Request.URL.Path {
		case "/login":
			c.Data(http.StatusOK, "text/html; charset=utf-8", []byte("<html></html>"))
		case "/assets/index-Ab12_345.js", "/sw.js":
			c.Data(http.StatusOK, "text/javascript; charset=utf-8", []byte("export {};"))
		default:
			c.Status(http.StatusNotFound)
		}
	})

	for _, tc := range []struct {
		method string
		target string
	}{
		{http.MethodGet, "/readyz"},
		{http.MethodGet, "/login"},
		{http.MethodHead, "/assets/index-Ab12_345.js"},
		{http.MethodGet, "/sw.js"},
	} {
		router.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(tc.method, tc.target, nil))
	}
	if buf.Len() != 0 {
		t.Fatalf("expected probes/SPA/static 200s to be silent, got logs:\n%s", buf.String())
	}

	router.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/api/books", nil))
	router.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodGet, "/assets/missing.js", nil))
	logs := buf.String()
	if !strings.Contains(logs, `"path":"/api/books"`) {
		t.Fatalf("expected API request to be logged, got:\n%s", logs)
	}
	if !strings.Contains(logs, `"path":"unmatched"`) || !strings.Contains(logs, `"status":404`) {
		t.Fatalf("expected 404 request to be logged as unmatched, got:\n%s", logs)
	}
}

func TestClassifyUnmatchedPathEdgeCases(t *testing.T) {
	if got := classifyUnmatchedPath(nil, http.StatusOK); got != "unmatched" {
		t.Fatalf("nil request = %q, want unmatched", got)
	}

	cases := []struct {
		name   string
		method string
		rawURL string
		status int
		want   string
	}{
		{"reserved api path", http.MethodGet, "/api/custom", http.StatusOK, "unmatched"},
		{"dot segment", http.MethodGet, "/.vite/manifest.json", http.StatusOK, "unmatched"},
		{"backslash", http.MethodGet, "/read/book%5Cpart", http.StatusOK, "unmatched"},
		{"post on spa route", http.MethodPost, "/login", http.StatusOK, "unmatched"},
		{"escaped slash in read id", http.MethodGet, "/read/book%2F1/", http.StatusOK, "spa"},
		{"extra segment under read", http.MethodGet, "/read/book/extra", http.StatusOK, "static"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(tc.method, tc.rawURL, nil)
			if got := classifyUnmatchedPath(req, tc.status); got != tc.want {
				t.Fatalf("classifyUnmatchedPath(%s %s, %d) = %q, want %q",
					tc.method, tc.rawURL, tc.status, got, tc.want)
			}
		})
	}
	if isFrontendSPARoute("/%ZZ") {
		t.Fatal("invalid escape sequence should not match SPA route")
	}
}
