package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/gin-gonic/gin"

	"z-reader/backend/config"
	"z-reader/backend/handlers"
	"z-reader/backend/models"
	"z-reader/backend/storage"
)

func setupTestRouter(t *testing.T, maxRequestBodyBytes int64) (*gin.Engine, *storage.DB) {
	t.Helper()
	return setupConfiguredRouter(t, maxRequestBodyBytes, false, "")
}

func setupConfiguredRouter(t *testing.T, maxRequestBodyBytes int64, metrics bool, password string) (*gin.Engine, *storage.DB) {
	t.Helper()
	return setupRouterWithSpeech(t, maxRequestBodyBytes, metrics, password, false)
}

func setupRouterWithSpeech(t *testing.T, maxRequestBodyBytes int64, metrics bool, password string, ttsDisabled bool) (*gin.Engine, *storage.DB) {
	t.Helper()
	gin.SetMode(gin.TestMode)

	tmpDir := t.TempDir()
	db, err := storage.Open(filepath.Join(tmpDir, "test.db"))
	if err != nil {
		t.Fatalf("storage.Open failed: %v", err)
	}
	t.Cleanup(func() {
		if err := db.Close(); err != nil {
			t.Errorf("db.Close failed: %v", err)
		}
	})

	cfg := &config.Config{
		TTSDisabled:         ttsDisabled,
		MetricsEnabled:      metrics,
		AccessPassword:      password,
		UploadDir:           tmpDir,
		MaxUploadBytes:      10 * 1024 * 1024,
		MaxRequestBodyBytes: maxRequestBodyBytes,
		AllowedOrigins:      []string{"http://localhost:3000"},
		TrustedProxies:      []string{"127.0.0.1", "::1"},
	}

	booksHandler := handlers.NewBooksHandler(cfg, db)
	ttsHandler := handlers.NewTTSHandler()
	t.Cleanup(func() {
		if err := booksHandler.Close(context.Background()); err != nil {
			t.Errorf("booksHandler.Close failed: %v", err)
		}
		if err := ttsHandler.Close(context.Background()); err != nil {
			t.Errorf("ttsHandler.Close failed: %v", err)
		}
	})

	router, err := newRouter(cfg, db, booksHandler, ttsHandler)
	if err != nil {
		t.Fatalf("newRouter failed: %v", err)
	}
	return router, db
}

func headerContainsToken(values []string, want string) bool {
	for _, value := range values {
		for _, token := range strings.Split(value, ",") {
			if strings.EqualFold(strings.TrimSpace(token), want) {
				return true
			}
		}
	}
	return false
}

func TestClientMetricsOptIn(t *testing.T) {
	const path = "/api/client-metrics"
	request := func(router *gin.Engine, method, url, body string, status int) *httptest.ResponseRecorder {
		t.Helper()
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(method, url, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		router.ServeHTTP(rec, req)
		if rec.Code != status {
			t.Fatalf("%s status = %d, want %d, body = %s", url, rec.Code, status, rec.Body)
		}
		return rec
	}
	off, _ := setupTestRouter(t, 1024)
	request(off, http.MethodPost, path, `{}`, http.StatusNotFound)
	if request(off, http.MethodGet, "/api/auth/verify", "", 200).Header().Get("X-Reader-Metrics") != "" {
		t.Fatal("advertised disabled metrics")
	}
	locked, _ := setupConfiguredRouter(t, 1024, true, "secret")
	request(locked, http.MethodPost, path, `{"reader_open":true}`, http.StatusUnauthorized)
	on, _ := setupConfiguredRouter(t, 1024, true, "")
	if request(on, http.MethodGet, "/api/auth/verify", "", 200).Header().Get("X-Reader-Metrics") != "1" {
		t.Fatal("missing client metrics opt-in")
	}
	for range 60 {
		request(on, http.MethodPost, path, `{"reader_open":true}`, http.StatusNoContent)
	}
	request(on, http.MethodPost, path, `{"reader_open":true}`, http.StatusTooManyRequests)
	body := request(on, http.MethodGet, "/metrics", "", http.StatusOK).Body.String()
	for _, want := range []string{`z_reader_task_backlog{queue="preview"} 0`, `z_reader_task_backlog{queue="reparse"} 0`} {
		if !strings.Contains(body, want) {
			t.Fatalf("missing gauge %s", want)
		}
	}
}

func TestBatchReparseJobRoutes(t *testing.T) {
	router, _ := setupTestRouter(t, 1024)
	const path = "/api/books/batch/reparse"
	request := func(method, suffix, body string, want int) string {
		t.Helper()
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(method, path+suffix, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		router.ServeHTTP(rec, req)
		if rec.Code != want {
			t.Fatalf("%s %s = %d %s", method, suffix, rec.Code, rec.Body)
		}
		return rec.Body.String()
	}
	if got := request(http.MethodGet, "", "", http.StatusOK); got != "null" {
		t.Fatalf("empty job = %s", got)
	}
	body := request(http.MethodPost, "", `{"ids":["absent"]}`, http.StatusAccepted)
	var job struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal([]byte(body), &job); err != nil || job.ID == "" {
		t.Fatalf("submit response: %s, %v", body, err)
	}
	request(http.MethodGet, "/"+job.ID, "", http.StatusOK)
	request(http.MethodPost, "/"+job.ID+"/cancel", "", http.StatusOK)
	request(http.MethodGet, "/stale", "", http.StatusNotFound)
}

func TestHealthAndReadySupportHeadAndSecurityHeaders(t *testing.T) {
	router, _ := setupTestRouter(t, 1024)

	for _, path := range []string{"/healthz", "/readyz"} {
		for _, method := range []string{http.MethodGet, http.MethodHead} {
			rec := httptest.NewRecorder()
			req := httptest.NewRequest(method, path, nil)
			router.ServeHTTP(rec, req)

			if rec.Code != http.StatusOK {
				t.Fatalf("%s %s status = %d, want 200", method, path, rec.Code)
			}
			if got := rec.Header().Get("X-Content-Type-Options"); got != "nosniff" {
				t.Fatalf("%s %s X-Content-Type-Options = %q, want nosniff", method, path, got)
			}
			if got := rec.Header().Get("X-Frame-Options"); got != "DENY" {
				t.Fatalf("%s %s X-Frame-Options = %q, want DENY", method, path, got)
			}
			if got := rec.Header().Get("Referrer-Policy"); got != "strict-origin-when-cross-origin" {
				t.Fatalf("%s %s Referrer-Policy = %q, want strict-origin-when-cross-origin", method, path, got)
			}
		}
	}
}

func TestRouterCORSMiddlewareOrdering(t *testing.T) {
	router, db := setupTestRouter(t, 64)

	// Seed a book with a long title so GET /api/books exceeds the gzip threshold.
	longTitle := strings.Repeat("compressible-book-title-", 100)
	if err := db.CreateBook(&models.Book{
		ID:        "cors-gzip-book",
		UserID:    storage.PersonalLibrary,
		Title:     longTitle,
		Author:    "Author",
		Filename:  "cors-gzip-book.epub",
		Format:    "epub",
		CreatedAt: time.Now().UTC(),
	}); err != nil {
		t.Fatalf("CreateBook failed: %v", err)
	}

	t.Run("cross-origin response preserves CORS headers and Vary Origin", func(t *testing.T) {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, "/api/books", nil)
		req.Header.Set("Origin", "http://localhost:3000")
		router.ServeHTTP(rec, req)

		if rec.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200 (body=%s)", rec.Code, rec.Body.String())
		}
		if got := rec.Header().Get("Access-Control-Allow-Origin"); got != "http://localhost:3000" {
			t.Fatalf("Access-Control-Allow-Origin = %q, want http://localhost:3000", got)
		}
		vary := rec.Header().Values("Vary")
		if !headerContainsToken(vary, "Origin") {
			t.Fatalf("Vary headers %v missing Origin", vary)
		}
		if !strings.Contains(rec.Body.String(), longTitle) {
			t.Fatal("expected response to contain seeded book title")
		}
	})

	t.Run("cross-origin 413 response includes CORS headers", func(t *testing.T) {
		oversizedBody := strings.NewReader(`{"error":"` + strings.Repeat("x", 256) + `"}`)
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/api/client-errors", oversizedBody)
		req.Header.Set("Origin", "http://localhost:3000")
		req.Header.Set("Content-Type", "application/json")
		router.ServeHTTP(rec, req)

		if rec.Code != http.StatusRequestEntityTooLarge {
			t.Fatalf("status = %d, want 413 (body=%s)", rec.Code, rec.Body.String())
		}
		if got := rec.Header().Get("Access-Control-Allow-Origin"); got != "http://localhost:3000" {
			t.Fatalf("Access-Control-Allow-Origin = %q, want http://localhost:3000", got)
		}
		if got := rec.Header().Get("X-Content-Type-Options"); got != "nosniff" {
			t.Fatalf("X-Content-Type-Options = %q, want nosniff", got)
		}
	})

	t.Run("same-origin request through trusted proxy X-Forwarded-Host is allowed", func(t *testing.T) {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, "/api/books", nil)
		req.RemoteAddr = "127.0.0.1:54321"
		req.Header.Set("Origin", "http://10.144.144.3:3000")
		req.Header.Set("X-Forwarded-Host", "10.144.144.3:3000")
		req.Header.Set("X-Forwarded-Proto", "http")
		router.ServeHTTP(rec, req)

		if rec.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200 (body=%s)", rec.Code, rec.Body.String())
		}
		if got := rec.Header().Get("Access-Control-Allow-Origin"); got != "http://10.144.144.3:3000" {
			t.Fatalf("Access-Control-Allow-Origin = %q, want http://10.144.144.3:3000", got)
		}
	})

	t.Run("cross-origin request through trusted proxy is still rejected", func(t *testing.T) {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/api/client-errors", strings.NewReader(`{}`))
		req.RemoteAddr = "127.0.0.1:54321"
		req.Header.Set("Origin", "https://evil.example")
		req.Header.Set("X-Forwarded-Host", "10.144.144.3:3000")
		req.Header.Set("X-Forwarded-Proto", "http")
		router.ServeHTTP(rec, req)

		if rec.Code != http.StatusForbidden {
			t.Fatalf("status = %d, want 403", rec.Code)
		}
	})

	t.Run("spoofed X-Forwarded-Host from untrusted peer is rejected", func(t *testing.T) {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/api/client-errors", strings.NewReader(`{}`))
		req.RemoteAddr = "203.0.113.9:4321"
		req.Header.Set("Origin", "http://evil.example:3000")
		req.Header.Set("X-Forwarded-Host", "evil.example:3000")
		req.Header.Set("X-Forwarded-Proto", "http")
		router.ServeHTTP(rec, req)

		if rec.Code != http.StatusForbidden {
			t.Fatalf("status = %d, want 403", rec.Code)
		}
	})

	t.Run("spoofed leftmost X-Forwarded-Host is overridden by trusted rightmost value", func(t *testing.T) {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/api/client-errors", strings.NewReader(`{}`))
		req.RemoteAddr = "127.0.0.1:54321"
		req.Header.Set("Origin", "http://evil.example:3000")
		req.Header.Set("X-Forwarded-Host", "evil.example:3000, 10.144.144.3:3000")
		req.Header.Set("X-Forwarded-Proto", "http")
		router.ServeHTTP(rec, req)

		if rec.Code != http.StatusForbidden {
			t.Fatalf("status = %d, want 403", rec.Code)
		}
	})
}

func TestRegisterPprofRoutesServesGoroutineProfile(t *testing.T) {
	gin.SetMode(gin.TestMode)
	router := gin.New()
	registerPprofRoutes(router)

	recorder := httptest.NewRecorder()
	router.ServeHTTP(
		recorder,
		httptest.NewRequest(http.MethodGet, "/debug/pprof/goroutine?debug=1", nil),
	)

	if recorder.Code != http.StatusOK || !strings.Contains(recorder.Body.String(), "goroutine profile") {
		t.Fatalf("expected goroutine profile, got status=%d body=%s", recorder.Code, recorder.Body.String())
	}
}

func TestLoginRateLimiterRunsPerIPBeforeGlobal(t *testing.T) {
	router, _ := setupTestRouter(t, 1024)

	// One noisy IP hits the per-IP limit (5 / 5m) and keeps hammering past it.
	for i := range 65 {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/api/login", strings.NewReader(`{"password":"wrong"}`))
		req.Header.Set("Content-Type", "application/json")
		req.RemoteAddr = "203.0.113.10:12345"
		router.ServeHTTP(rec, req)
		if i >= 5 && rec.Code != http.StatusTooManyRequests {
			t.Fatalf("request %d from abusive IP got %d, want 429", i, rec.Code)
		}
	}

	// A separate IP must NOT be locked out by the global bucket drained by the abusive IP.
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/login", strings.NewReader(`{"password":"wrong"}`))
	req.Header.Set("Content-Type", "application/json")
	req.RemoteAddr = "203.0.113.20:12345"
	router.ServeHTTP(rec, req)
	if rec.Code == http.StatusTooManyRequests {
		t.Fatalf("legitimate second IP was locked out with 429")
	}
}

func TestDisabledSpeechAndLibraryPrivacy(t *testing.T) {
	t.Setenv("TTS_ENABLED", "false")
	cfg, err := config.Load()
	if err != nil || !cfg.TTSDisabled {
		t.Fatalf("TTS_ENABLED=false: %v, %v", cfg, err)
	}
	router, _ := setupRouterWithSpeech(t, 1024, false, "", cfg.TTSDisabled)
	for path, method := range map[string]string{
		"/api/voices": "GET", "/api/tts": "GET", "/api/ssml": "POST",
		"/api/tts/boundaries": "GET", "/api/tts/warmup": "POST",
	} {
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequest(method, path, nil))
		if rec.Code != 404 {
			t.Errorf("%s returned %d", path, rec.Code)
		}
	}
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest("GET", "/api/auth/verify", nil))
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"tts_provider":"disabled"`) ||
		!strings.Contains(rec.Body.String(), `"backup":`) {
		t.Fatalf("unexpected status: %s", rec.Body)
	}
	locked, _ := setupConfiguredRouter(t, 1024, false, "secret")
	rec = httptest.NewRecorder()
	locked.ServeHTTP(rec, httptest.NewRequest("DELETE", "/api/library/tts-cache", nil))
	if rec.Code != 401 {
		t.Fatalf("cache deletion without login: %d", rec.Code)
	}
}

func TestHealthcheckFlowMetricsAndHeadEntryAsset(t *testing.T) {
	router, _ := setupConfiguredRouter(t, 1024, true, "")
	frontend, err := handlers.Frontend(fstest.MapFS{
		"index.html":               {Data: []byte(`<!doctype html><script type="module" src="/assets/index-Ab12_345.js"></script>`)},
		"assets/index-Ab12_345.js": {Data: []byte("console.log('ready');")},
	})
	if err != nil {
		t.Fatalf("handlers.Frontend failed: %v", err)
	}
	router.NoRoute(frontend)

	readyRec := httptest.NewRecorder()
	router.ServeHTTP(readyRec, httptest.NewRequest(http.MethodGet, "/readyz", nil))
	if readyRec.Code != http.StatusOK {
		t.Fatalf("GET /readyz = %d, want 200", readyRec.Code)
	}

	loginRec := httptest.NewRecorder()
	router.ServeHTTP(loginRec, httptest.NewRequest(http.MethodGet, "/login", nil))
	if loginRec.Code != http.StatusOK {
		t.Fatalf("GET /login = %d, want 200", loginRec.Code)
	}

	entryRec := httptest.NewRecorder()
	router.ServeHTTP(entryRec, httptest.NewRequest(http.MethodHead, "/assets/index-Ab12_345.js", nil))
	if entryRec.Code != http.StatusOK {
		t.Fatalf("HEAD /assets/index-Ab12_345.js = %d, want 200", entryRec.Code)
	}
	if entryRec.Body.Len() != 0 {
		t.Fatalf("HEAD /assets/index-Ab12_345.js wrote %d body bytes, want 0", entryRec.Body.Len())
	}
	if got := entryRec.Header().Get("Content-Length"); got != "21" {
		t.Fatalf("HEAD /assets/index-Ab12_345.js Content-Length = %q, want 21", got)
	}
	if ct := entryRec.Header().Get("Content-Type"); !strings.HasPrefix(ct, "text/javascript") && !strings.HasPrefix(ct, "application/javascript") {
		t.Fatalf("HEAD /assets/index-Ab12_345.js Content-Type = %q, want JavaScript", ct)
	}

	metricsRec := httptest.NewRecorder()
	router.ServeHTTP(metricsRec, httptest.NewRequest(http.MethodGet, "/metrics", nil))
	metricsBody := metricsRec.Body.String()
	for _, want := range []string{
		`z_reader_http_requests_total{method="GET",path="/readyz",status="200"}`,
		`z_reader_http_requests_total{method="GET",path="spa",status="200"}`,
		`z_reader_http_requests_total{method="HEAD",path="static",status="200"}`,
	} {
		if !strings.Contains(metricsBody, want) {
			t.Fatalf("metrics missing %q:\n%s", want, metricsBody)
		}
	}
	if strings.Contains(metricsBody, `path="unmatched",status="200"`) {
		t.Fatalf("healthcheck requests leaked into unmatched 200 metrics:\n%s", metricsBody)
	}
}
