package handlers

import (
	"bytes"
	"compress/gzip"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/gin-gonic/gin"
)

func TestFrontendRouting(t *testing.T) {
	const shell = "<!doctype html><title>Z Reader</title>"
	site, err := Frontend(fstest.MapFS{
		"index.html":                 {Data: []byte(shell)},
		"assets/entry-v1.js":         {Data: []byte("export {};")},
		"assets/app-aB_012-3.js":     {Data: []byte("versioned")},
		"assets/sub/app-12345678.js": {Data: []byte("unmanaged")},
		"read/book-1":                {Data: []byte("unrelated")},
		"shelf":                      {Data: []byte("unrelated")},
		"sw.js":                      {Data: []byte("// service worker")},
		".vite/manifest.json":        {Data: []byte("{}")},
	})
	if err != nil {
		t.Fatal(err)
	}
	router := gin.New()
	router.GET("/healthz", func(c *gin.Context) { c.String(http.StatusOK, "healthy") })
	router.NoRoute(site)

	for _, tc := range []struct {
		method, path, body, cache string
		status                    int
	}{
		{"GET", "/", shell, "no-cache", 200},
		{"GET", "/login", shell, "no-cache", 200},
		{"GET", "/shelf", shell, "no-cache", 200},
		{"GET", "/LOGin///", shell, "no-cache", 200},
		{"GET", "/%53heLF/", shell, "no-cache", 200},
		{"GET", "/read/book-1?layout=native", shell, "no-cache", 200},
		{"GET", "/ReAd/book%2Fpart//", shell, "no-cache", 200},
		{"HEAD", "/READ/book-1/", "", "no-cache", 200},
		{"GET", "/read/book/extra/", shell, "no-cache", 404},
		{"GET", "/read%2Fbook", shell, "no-cache", 404},
		{"GET", "/somewhere", shell, "no-cache", 404},
		{"GET", "/assets/entry-v1.js", "export {};", "no-cache", 200},
		{"GET", "/assets/app-aB_012-3.js", "versioned", "public, max-age=31536000, immutable", 200},
		{"GET", "/assets/sub/app-12345678.js", "unmanaged", "no-cache", 200},
		{"GET", "/sw.js", "// service worker", "no-cache", 200},
		{"GET", "/healthz", "healthy", "", 200},
		{"GET", "/api/unknown", "404 page not found", "", 404},
		{"GET", "/API/unknown/", "404 page not found", "", 404},
		{"GET", "/metrics", "404 page not found", "", 404},
		{"GET", "/debug/pprof/", "404 page not found", "", 404},
		{"GET", "/.vite/manifest.json", "404 page not found", "", 404},
		{"GET", "/read/book%5Cpart", "404 page not found", "", 404},
		{"GET", "/read/book%00part", "404 page not found", "", 404},
		{"GET", "/missing.js/", "404 page not found", "no-cache", 404},
		{"GET", "/assets/missing.js", "404 page not found", "", 404},
		{"GET", "/ASSETS/missing", "404 page not found", "", 404},
		{"POST", "/shelf", "404 page not found", "", 404},
	} {
		t.Run(tc.method+" "+tc.path, func(t *testing.T) {
			request := httptest.NewRequest(tc.method, tc.path, nil)
			request.Header.Set("Accept", "text/html")
			response := httptest.NewRecorder()
			router.ServeHTTP(response, request)
			if response.Code != tc.status || response.Body.String() != tc.body {
				t.Fatalf("got HTTP %d %q, want %d %q", response.Code, response.Body, tc.status, tc.body)
			}
			if got := response.Header().Get("Cache-Control"); tc.cache != "" && got != tc.cache {
				t.Errorf("Cache-Control = %q, want %q", got, tc.cache)
			}
			if strings.HasPrefix(tc.path, "/api/") && strings.Contains(response.Header().Get("Content-Type"), "text/html") {
				t.Error("API miss returned HTML")
			}
		})
	}
}

func TestFrontendFallbackNegotiation(t *testing.T) {
	site, err := Frontend(fstest.MapFS{"index.html": {Data: []byte("shell")}})
	if err != nil {
		t.Fatal(err)
	}
	router := gin.New()
	router.NoRoute(site)
	for _, test := range []struct {
		accept string
		html   bool
	}{
		{"TEXT/HTML; charset=utf-8", true},
		{"text/plain, text/html;q=0.5", true},
		{"text/html;q=0", false},
		{"text/html;q=NaN", false},
		{"text/html;q=2", false},
		{"text/html;q=oops", false},
		{"text/html-extra", false},
		{"application/json; profile=\"text/html\"", false},
		{"*/*", false},
	} {
		for _, method := range []string{"GET", "HEAD"} {
			request := httptest.NewRequest(method, "/unknown/", nil)
			request.Header.Add("Accept", "application/json")
			request.Header.Add("Accept", test.accept)
			response := httptest.NewRecorder()
			router.ServeHTTP(response, request)
			headers := response.Header()
			if response.Code != 404 || headers.Get("Vary") != "Accept" ||
				strings.HasPrefix(headers.Get("Content-Type"), "text/html") != test.html {
				t.Fatalf("%s %q: status %d, headers %v", method, test.accept, response.Code, headers)
			}
			if test.html && (headers.Get("Content-Length") != "5" ||
				(method == "HEAD" && response.Body.Len() != 0)) {
				t.Fatalf("unexpected %s response: %v %q", method, headers, response.Body)
			}
		}
	}
}

func TestFrontendIndexETag(t *testing.T) {
	site, err := Frontend(fstest.MapFS{
		"index.html": {Data: []byte("<!doctype html><title>Z Reader</title>")},
	})
	if err != nil {
		t.Fatal(err)
	}
	router := gin.New()
	router.NoRoute(site)

	first := httptest.NewRecorder()
	router.ServeHTTP(first, httptest.NewRequest(http.MethodGet, "/", nil))
	etag := first.Header().Get("ETag")
	if first.Code != http.StatusOK || etag == "" {
		t.Fatalf("GET / status=%d ETag=%q", first.Code, etag)
	}

	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.Header.Set("If-None-Match", etag)
	cached := httptest.NewRecorder()
	router.ServeHTTP(cached, req)
	if cached.Code != http.StatusNotModified {
		t.Fatalf("conditional GET / status=%d, want 304", cached.Code)
	}

	notFoundReq := httptest.NewRequest(http.MethodGet, "/somewhere", nil)
	notFoundReq.Header.Set("Accept", "text/html")
	notFound := httptest.NewRecorder()
	router.ServeHTTP(notFound, notFoundReq)
	if notFound.Code != http.StatusNotFound || notFound.Header().Get("ETag") != "" {
		t.Fatalf("404 route status=%d ETag=%q, want 404 with empty ETag",
			notFound.Code, notFound.Header().Get("ETag"))
	}
}

func TestFrontendPrecompressedGzipAndFallbackAssets(t *testing.T) {
	largeJS := "export const message = `" + strings.Repeat("precompressed-frontend-asset-", 40) + "`;"
	largeCSS := "body{" + strings.Repeat("margin:0;padding:0;", 40) + "}"
	fontBytes := []byte("wOF2-fake-font-payload")

	site, err := Frontend(fstest.MapFS{
		"index.html":                 {Data: []byte("<!doctype html>" + strings.Repeat("<!--pad-->", 80))},
		"assets/app-12345678.js":     {Data: []byte(largeJS)},
		"assets/app-12345678.css":    {Data: []byte(largeCSS)},
		"assets/font-12345678.woff2": {Data: fontBytes},
		"manifest.json":              {Data: []byte(`{"name":"Z Reader"}`)},
		"icons/icon.png":             {Data: []byte{0x89, 0x50, 0x4e, 0x47}},
		".hidden/secret.js":          {Data: []byte("hidden")},
	})
	if err != nil {
		t.Fatal(err)
	}
	router := gin.New()
	router.NoRoute(site)

	// Gzip-capable GET receives precompressed bytes, Vary, and -gz ETag.
	req := httptest.NewRequest(http.MethodGet, "/assets/app-12345678.js", nil)
	req.Header.Set("Accept-Encoding", "br, gzip;q=0.8")
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET gzip JS status = %d, want 200", rec.Code)
	}
	if rec.Header().Get("Content-Encoding") != "gzip" {
		t.Fatalf("Content-Encoding = %q, want gzip", rec.Header().Get("Content-Encoding"))
	}
	if !strings.HasSuffix(rec.Header().Get("ETag"), `-gz"`) {
		t.Fatalf("ETag = %q, want -gz suffix", rec.Header().Get("ETag"))
	}
	gr, err := gzip.NewReader(bytes.NewReader(rec.Body.Bytes()))
	if err != nil {
		t.Fatalf("gzip.NewReader error: %v", err)
	}
	decoded, err := io.ReadAll(gr)
	_ = gr.Close()
	if err != nil || string(decoded) != largeJS {
		t.Fatalf("decoded JS mismatch: err=%v len=%d", err, len(decoded))
	}

	// Conditional GET with -gz ETag returns 304 Not Modified.
	condReq := httptest.NewRequest(http.MethodGet, "/assets/app-12345678.js", nil)
	condReq.Header.Set("Accept-Encoding", "gzip")
	condReq.Header.Set("If-None-Match", rec.Header().Get("ETag"))
	condRec := httptest.NewRecorder()
	router.ServeHTTP(condRec, condReq)
	if condRec.Code != http.StatusNotModified {
		t.Fatalf("conditional gzip GET status = %d, want 304", condRec.Code)
	}

	// gzip;q=0, HEAD, and Range fall back to raw bytes without Content-Encoding.
	for _, tc := range []struct {
		name   string
		method string
		ae     string
		rng    string
		status int
	}{
		{"q-zero", http.MethodGet, "gzip;q=0", "", http.StatusOK},
		{"head", http.MethodHead, "gzip", "", http.StatusOK},
		{"range", http.MethodGet, "gzip", "bytes=0-15", http.StatusPartialContent},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := httptest.NewRequest(tc.method, "/assets/app-12345678.css", nil)
			r.Header.Set("Accept-Encoding", tc.ae)
			if tc.rng != "" {
				r.Header.Set("Range", tc.rng)
			}
			w := httptest.NewRecorder()
			router.ServeHTTP(w, r)
			if w.Code != tc.status || w.Header().Get("Content-Encoding") != "" {
				t.Fatalf("status=%d ce=%q, want %d empty", w.Code, w.Header().Get("Content-Encoding"), tc.status)
			}
		})
	}

	// Non-preloaded asset (.woff2) is served via serveFrontendFile with immutable cache header.
	fontReq := httptest.NewRequest(http.MethodGet, "/assets/font-12345678.woff2", nil)
	fontRec := httptest.NewRecorder()
	router.ServeHTTP(fontRec, fontReq)
	if fontRec.Code != http.StatusOK || !bytes.Equal(fontRec.Body.Bytes(), fontBytes) {
		t.Fatalf("font response status=%d body=%q", fontRec.Code, fontRec.Body.String())
	}
	if cc := fontRec.Header().Get("Cache-Control"); cc != "public, max-age=31536000, immutable" {
		t.Fatalf("font Cache-Control = %q", cc)
	}

	if !clientAcceptsGzip([]string{"deflate, gzip"}) || clientAcceptsGzip([]string{"br, gzip;q=0"}) {
		t.Fatal("unexpected clientAcceptsGzip result")
	}
}
