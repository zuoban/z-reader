package handlers

import (
	"bytes"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"path"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
)

// Frontend serves the compiled SPA through Gin's NoRoute handler. Registered
// endpoints retain their middleware, and missing API endpoints keep Gin's 404.
func Frontend(dist fs.FS) (gin.HandlerFunc, error) {
	index, err := fs.ReadFile(dist, "index.html")
	if err != nil {
		return nil, fmt.Errorf("load frontend index.html: %w", err)
	}

	return func(c *gin.Context) {
		r := c.Request
		name := strings.TrimPrefix(r.URL.Path, "/")
		trimmedName := strings.TrimRight(name, "/")
		if (r.Method != http.MethodGet && r.Method != http.MethodHead) ||
			reservedFrontendPath(name) || (trimmedName != "" && !fs.ValidPath(trimmedName)) {
			return
		}

		if name != "" && name != "index.html" && serveFrontendFile(c, dist, name) {
			return
		}

		c.Header("Cache-Control", "no-cache")
		if name == "index.html" || isFrontendRoute(r.URL.EscapedPath()) {
			http.ServeContent(c.Writer, r, "index.html", time.Time{}, bytes.NewReader(index))
		} else if !isFrontendAssetPath(name) && path.Ext(name) == "" &&
			strings.Contains(r.Header.Get("Accept"), "text/html") {
			// Use the app's existing 404 screen for unknown document routes.
			c.Status(http.StatusNotFound)
			c.Header("Content-Type", "text/html; charset=utf-8")
			if r.Method == http.MethodGet {
				_, _ = c.Writer.Write(index)
			}
		}
	}, nil
}

func reservedFrontendPath(name string) bool {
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
	first = strings.Map(func(r rune) rune {
		if 'A' <= r && r <= 'Z' {
			return r + ('a' - 'A')
		}
		return r
	}, first)
	if hasID {
		return first == "read" && id != "" && !strings.Contains(id, "/")
	}
	return first == "" || first == "login" || first == "shelf"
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
	if strings.HasPrefix(name, "assets/") {
		c.Header("Cache-Control", "public, max-age=31536000, immutable")
	} else {
		c.Header("Cache-Control", "no-cache")
	}
	http.ServeContent(c.Writer, c.Request, name, info.ModTime(), content)
	return true
}
