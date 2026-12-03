package handlers

import (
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
		"index.html":          {Data: []byte(shell)},
		"assets/entry-v1.js":  {Data: []byte("export {};")},
		"sw.js":               {Data: []byte("// service worker")},
		".vite/manifest.json": {Data: []byte("{}")},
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
		{"GET", "/assets/entry-v1.js", "export {};", "public, max-age=31536000, immutable", 200},
		{"GET", "/sw.js", "// service worker", "no-cache", 200},
		{"GET", "/healthz", "healthy", "", 200},
		{"GET", "/api/unknown", "404 page not found", "", 404},
		{"GET", "/API/unknown/", "404 page not found", "", 404},
		{"GET", "/metrics", "404 page not found", "", 404},
		{"GET", "/debug/pprof/", "404 page not found", "", 404},
		{"GET", "/.vite/manifest.json", "404 page not found", "", 404},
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
