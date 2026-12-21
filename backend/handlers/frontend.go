package handlers

import (
	"bytes"
	"crypto/sha256"
	"fmt"
	"io"
	"io/fs"
	"mime"
	"net/http"
	"net/url"
	"path"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
)

var immutableBundle = regexp.MustCompile(`^assets/[\w.-]+-[\w-]{8}\.(?:js|css|woff2)$`)

// Frontend serves the compiled SPA through Gin's NoRoute handler. Registered
// endpoints retain their middleware, and missing API endpoints keep Gin's 404.
func Frontend(dist fs.FS) (gin.HandlerFunc, error) {
	index, err := fs.ReadFile(dist, "index.html")
	if err != nil {
		return nil, fmt.Errorf("load frontend index.html: %w", err)
	}
	sum := sha256.Sum256(index)
	indexETag := fmt.Sprintf(`"%x"`, sum[:16])

	return func(c *gin.Context) {
		r := c.Request
		name := strings.TrimPrefix(r.URL.Path, "/")
		trimmedName := strings.TrimRight(name, "/")
		if (r.Method != http.MethodGet && r.Method != http.MethodHead) ||
			reservedFrontendPath(name) || (trimmedName != "" && !fs.ValidPath(trimmedName)) {
			return
		}

		c.Header("Cache-Control", "no-cache")
		if name == "index.html" || isFrontendRoute(r.URL.EscapedPath()) {
			c.Header("ETag", indexETag)
			http.ServeContent(c.Writer, r, "index.html", time.Time{}, bytes.NewReader(index))
			return
		}
		if serveFrontendFile(c, dist, name) || isFrontendAssetPath(name) || path.Ext(trimmedName) != "" {
			return
		}
		c.Writer.Header().Add("Vary", "Accept")
		if acceptsHTML(r.Header.Values("Accept")) {
			// Use the app's existing 404 screen for unknown document routes.
			c.Status(http.StatusNotFound)
			c.Header("Content-Type", "text/html; charset=utf-8")
			c.Header("Content-Length", strconv.Itoa(len(index)))
			c.Writer.WriteHeaderNow()
			if r.Method == http.MethodGet {
				_, _ = c.Writer.Write(index)
			}
		}
	}, nil
}

func acceptsHTML(headers []string) bool {
	for _, header := range headers {
		for item := range strings.SplitSeq(header, ",") {
			mediaType, params, err := mime.ParseMediaType(item)
			if err != nil || mediaType != "text/html" {
				continue
			}
			quality, present := params["q"]
			if !present {
				return true
			}
			if value, err := strconv.ParseFloat(quality, 64); err == nil && value > 0 && value <= 1 {
				return true
			}
		}
	}
	return false
}

func reservedFrontendPath(name string) bool {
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

func isFrontendAssetPath(name string) bool {
	first, _, _ := strings.Cut(name, "/")
	return strings.EqualFold(first, "assets")
}

func isFrontendRoute(escapedPath string) bool {
	name := strings.TrimRight(strings.TrimPrefix(escapedPath, "/"), "/")
	// React Router decodes segments individually, so an escaped slash can be part of an ID.
	first, id, hasID := strings.Cut(name, "/")
	first, err := url.PathUnescape(first)
	if err != nil {
		return false
	}
	if hasID {
		return equalASCIIFold(first, "read") && id != "" && !strings.Contains(id, "/")
	}
	return first == "" || equalASCIIFold(first, "login") || equalASCIIFold(first, "shelf")
}

func equalASCIIFold(a, b string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := 0; i < len(a); i++ {
		c := a[i]
		if 'A' <= c && c <= 'Z' {
			c += 'a' - 'A'
		}
		if c != b[i] {
			return false
		}
	}
	return true
}

func serveFrontendFile(c *gin.Context, dist fs.FS, name string) bool {
	file, err := dist.Open(name)
	if err != nil {
		return false
	}
	defer file.Close()
	info, err := file.Stat()
	content, seekable := file.(io.ReadSeeker)
	if err != nil || !info.Mode().IsRegular() || !seekable {
		return false
	}
	if immutableBundle.MatchString(name) {
		c.Header("Cache-Control", "public, max-age=31536000, immutable")
	}
	http.ServeContent(c.Writer, c.Request, name, info.ModTime(), content)
	return true
}
