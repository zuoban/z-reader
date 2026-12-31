package middleware

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
)

func gunzipBody(t *testing.T, raw []byte) string {
	t.Helper()
	gr, err := gzip.NewReader(bytes.NewReader(raw))
	if err != nil {
		t.Fatalf("gzip.NewReader failed: %v", err)
	}
	defer gr.Close()
	decoded, err := io.ReadAll(gr)
	if err != nil {
		t.Fatalf("read gzip body failed: %v", err)
	}
	return string(decoded)
}

func TestAcceptsGzipAndContentTypes(t *testing.T) {
	for _, tc := range []struct {
		headers []string
		want    bool
	}{
		{nil, false},
		{[]string{""}, false},
		{[]string{"br, deflate"}, false},
		{[]string{"gzip"}, true},
		{[]string{"br, , GZIP"}, true},
		{[]string{"gzip;q=0.5"}, true},
		{[]string{"gzip;q=0"}, false},
		{[]string{"gzip;q=0.0, br"}, false},
		{[]string{"gzip;q=0", "deflate, gzip;level=1;q=0.8"}, true},
	} {
		if got := acceptsGzip(tc.headers); got != tc.want {
			t.Errorf("acceptsGzip(%v) = %v, want %v", tc.headers, got, tc.want)
		}
	}

	for _, ct := range []string{
		"application/json",
		"application/json; charset=utf-8",
		"application/javascript",
		"text/javascript; charset=utf-8",
		"text/html",
		"text/css",
		"text/plain",
		"text/xml",
		"application/xml",
		"application/atom+xml",
		"application/opensearchdescription+xml",
		"application/manifest+json",
		"image/svg+xml",
	} {
		if !isCompressibleContentType(ct) {
			t.Errorf("expected %q to be compressible", ct)
		}
	}
	for _, ct := range []string{"", "image/png", "application/octet-stream", "application/x-ndjson"} {
		if isCompressibleContentType(ct) {
			t.Errorf("expected %q not to be compressible", ct)
		}
	}
	if !headerContainsToken([]string{"Accept, Accept-Encoding"}, "accept-encoding") {
		t.Error("expected headerContainsToken to match case-insensitively")
	}
	if headerContainsToken([]string{"Accept"}, "Accept-Encoding") {
		t.Error("expected headerContainsToken not to match missing token")
	}
}

func TestGzipMiddlewareCompressionAndPassthrough(t *testing.T) {
	gin.SetMode(gin.TestMode)
	largeJSON := `{"payload":"` + strings.Repeat("compressible-reader-content-", 80) + `"}`

	router := gin.New()
	router.Use(Gzip())
	router.GET("/large", func(c *gin.Context) {
		c.Header("Content-Type", "application/json; charset=utf-8")
		c.Header("Content-Length", "99999")
		if c.Writer.Status() != http.StatusOK || c.Writer.Written() {
			t.Errorf("unexpected initial writer state: status=%d written=%v", c.Writer.Status(), c.Writer.Written())
		}
		c.Writer.WriteHeader(http.StatusCreated)
		if _, err := c.Writer.Write(nil); err != nil {
			t.Fatalf("empty write failed: %v", err)
		}
		c.Writer.WriteHeaderNow()
		// Split across multiple writes so buffered bytes flush into gzip on threshold crossing.
		if _, err := c.Writer.WriteString(largeJSON[:600]); err != nil {
			t.Fatalf("first write failed: %v", err)
		}
		if c.Writer.Size() != 600 {
			t.Errorf("buffered size = %d, want 600", c.Writer.Size())
		}
		if _, err := c.Writer.Write([]byte(largeJSON[600:1200])); err != nil {
			t.Fatalf("second write failed: %v", err)
		}
		// WriteHeader after decision is a no-op; subsequent WriteHeaderNow and Write stay compressed.
		c.Writer.WriteHeader(http.StatusAccepted)
		c.Writer.WriteHeaderNow()
		if _, err := c.Writer.Write([]byte(largeJSON[1200:])); err != nil {
			t.Fatalf("third write failed: %v", err)
		}
		c.Writer.Flush()
		if c.Writer.Status() != http.StatusCreated {
			t.Errorf("decided status = %d, want 201", c.Writer.Status())
		}
		if c.Writer.Size() != len(largeJSON) {
			t.Errorf("compressed size = %d, want %d", c.Writer.Size(), len(largeJSON))
		}
	})
	router.GET("/small", func(c *gin.Context) {
		c.String(http.StatusOK, "short body")
	})
	router.GET("/binary", func(c *gin.Context) {
		c.Data(http.StatusOK, "application/octet-stream", bytes.Repeat([]byte{0x01, 0x02}, 1024))
	})
	router.GET("/preencoded", func(c *gin.Context) {
		c.Header("Content-Encoding", "br")
		c.Header("Content-Type", "text/plain")
		c.String(http.StatusOK, strings.Repeat("a", 2048))
	})
	router.GET("/small-cl", func(c *gin.Context) {
		c.Header("Content-Type", "text/plain")
		c.Header("Content-Length", "100")
		_, _ = c.Writer.Write([]byte(strings.Repeat("x", 100)))
	})
	router.GET("/stream", func(c *gin.Context) {
		c.Header("Content-Type", "application/x-ndjson")
		c.Writer.WriteHeaderNow()
		_, _ = c.Writer.WriteString(`{"event":"progress"}` + "\n")
		_, _ = c.Writer.WriteString(`{"event":"done"}` + "\n")
		c.Writer.Flush()
	})
	router.GET("/flush-early", func(c *gin.Context) {
		c.Header("Content-Type", "text/plain")
		_, _ = c.Writer.WriteString("chunk-1")
		c.Writer.Flush()
		_, _ = c.Writer.WriteString(strings.Repeat("z", 2048))
		if c.Writer.Size() == 0 {
			t.Error("expected non-zero size after early flush passthrough")
		}
	})
	router.GET("/detect", func(c *gin.Context) {
		c.Header("Vary", "Accept-Encoding")
		_, _ = c.Writer.Write([]byte("<!doctype html><html><body>" + strings.Repeat("hello world ", 120) + "</body></html>"))
	})
	router.GET("/nocontent", func(c *gin.Context) {
		c.Status(http.StatusNoContent)
	})
	router.GET("/empty", func(c *gin.Context) {
		// Returns without writing headers or body.
	})
	router.HEAD("/large", func(c *gin.Context) {
		c.Header("Content-Type", "application/json")
		c.Status(http.StatusOK)
	})

	// 1. Large compressible JSON is gzip-encoded with Vary and no Content-Length.
	req := httptest.NewRequest(http.MethodGet, "/large", nil)
	req.Header.Set("Accept-Encoding", "gzip, deflate")
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("/large status = %d, want 201", rec.Code)
	}
	if rec.Header().Get("Content-Encoding") != "gzip" {
		t.Fatalf("/large Content-Encoding = %q, want gzip", rec.Header().Get("Content-Encoding"))
	}
	if rec.Header().Get("Content-Length") != "" {
		t.Fatalf("/large Content-Length = %q, want empty", rec.Header().Get("Content-Length"))
	}
	if !headerContainsToken(rec.Header().Values("Vary"), "Accept-Encoding") {
		t.Fatalf("/large Vary = %v, want Accept-Encoding", rec.Header().Values("Vary"))
	}
	if got := gunzipBody(t, rec.Body.Bytes()); got != largeJSON {
		t.Fatalf("gunzipped body mismatch: len %d vs %d", len(got), len(largeJSON))
	}

	// 2. Auto-detected HTML with pre-existing Vary avoids duplicate Vary header.
	req = httptest.NewRequest(http.MethodGet, "/detect", nil)
	req.Header.Set("Accept-Encoding", "gzip")
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Header().Get("Content-Encoding") != "gzip" {
		t.Fatalf("/detect Content-Encoding = %q, want gzip", rec.Header().Get("Content-Encoding"))
	}
	if got := rec.Header().Values("Vary"); len(got) != 1 {
		t.Fatalf("/detect Vary duplicated: %v", got)
	}
	if body := gunzipBody(t, rec.Body.Bytes()); !strings.Contains(body, "hello world") {
		t.Fatalf("unexpected /detect gunzipped body: %q", body)
	}

	// 3. Passthrough cases: small body, binary, pre-encoded, small Content-Length, NDJSON stream,
	// early flush, 204 No Content, empty handler, HEAD, Range, Upgrade, no Accept-Encoding.
	for _, tc := range []struct {
		name   string
		method string
		path   string
		hdrs   map[string]string
		status int
		wantCE string
	}{
		{"small", http.MethodGet, "/small", map[string]string{"Accept-Encoding": "gzip"}, http.StatusOK, ""},
		{"binary", http.MethodGet, "/binary", map[string]string{"Accept-Encoding": "gzip"}, http.StatusOK, ""},
		{"preencoded", http.MethodGet, "/preencoded", map[string]string{"Accept-Encoding": "gzip"}, http.StatusOK, "br"},
		{"small-cl", http.MethodGet, "/small-cl", map[string]string{"Accept-Encoding": "gzip"}, http.StatusOK, ""},
		{"stream", http.MethodGet, "/stream", map[string]string{"Accept-Encoding": "gzip"}, http.StatusOK, ""},
		{"flush-early", http.MethodGet, "/flush-early", map[string]string{"Accept-Encoding": "gzip"}, http.StatusOK, ""},
		{"nocontent", http.MethodGet, "/nocontent", map[string]string{"Accept-Encoding": "gzip"}, http.StatusNoContent, ""},
		{"empty", http.MethodGet, "/empty", map[string]string{"Accept-Encoding": "gzip"}, http.StatusOK, ""},
		{"head", http.MethodHead, "/large", map[string]string{"Accept-Encoding": "gzip"}, http.StatusOK, ""},
		{"range", http.MethodGet, "/large", map[string]string{"Accept-Encoding": "gzip", "Range": "bytes=0-10"}, http.StatusCreated, ""},
		{"upgrade", http.MethodGet, "/large", map[string]string{"Accept-Encoding": "gzip", "Upgrade": "websocket"}, http.StatusCreated, ""},
		{"no-ae", http.MethodGet, "/large", nil, http.StatusCreated, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := httptest.NewRequest(tc.method, tc.path, nil)
			for k, v := range tc.hdrs {
				r.Header.Set(k, v)
			}
			w := httptest.NewRecorder()
			router.ServeHTTP(w, r)
			if w.Code != tc.status {
				t.Fatalf("status = %d, want %d", w.Code, tc.status)
			}
			if got := w.Header().Get("Content-Encoding"); got != tc.wantCE {
				t.Fatalf("Content-Encoding = %q, want %q", got, tc.wantCE)
			}
		})
	}
}

type hijackStubResponseWriter struct {
	gin.ResponseWriter
	hijackErr error
}

func (w *hijackStubResponseWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	return nil, nil, w.hijackErr
}

func TestGzipResponseWriterUnwrapHijackAndIdempotence(t *testing.T) {
	gin.SetMode(gin.TestMode)
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	wantErr := errors.New("hijack unsupported")
	stub := &hijackStubResponseWriter{ResponseWriter: c.Writer, hijackErr: wantErr}

	gw := &gzipResponseWriter{ResponseWriter: stub, status: http.StatusOK}
	if gw.Unwrap() != stub {
		t.Fatal("Unwrap did not return underlying ResponseWriter")
	}
	if _, _, err := gw.Hijack(); !errors.Is(err, wantErr) {
		t.Fatalf("Hijack err = %v, want %v", err, wantErr)
	}

	// Idempotence checks on passThrough and startGzip after already decided.
	gw.passThrough()
	gw.passThrough()
	gw.startGzip()
	if gw.compressing {
		t.Fatal("startGzip must be a no-op after passThrough")
	}
}
