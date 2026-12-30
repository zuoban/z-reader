package handlers

import (
	"bytes"
	"compress/gzip"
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

const (
	maxPreloadedFrontendTotalBytes = 16 * 1024 * 1024 // 16 MiB cap for in-memory text/small assets
	maxPreloadedFrontendFileBytes  = 2 * 1024 * 1024  // 2 MiB cap per file
	minPrecompressFrontendBytes    = 512
)

type preloadedFrontendAsset struct {
	etag         string
	gzETag       string
	contentType  string
	cacheControl string
	modTime      time.Time
	raw          []byte
	gz           []byte
}

func isPrecompressibleFrontendExt(ext string) bool {
	switch strings.ToLower(ext) {
	case ".html", ".js", ".mjs", ".css", ".json", ".svg", ".txt", ".xml":
		return true
	default:
		return false
	}
}

func indexFrontendAssets(dist fs.FS) map[string]*preloadedFrontendAsset {
	assets := make(map[string]*preloadedFrontendAsset)
	var totalBytes int64
	_ = fs.WalkDir(dist, ".", func(name string, d fs.DirEntry, err error) error {
		if err != nil || name == "." {
			return nil
		}
		if d.IsDir() {
			if strings.HasPrefix(d.Name(), ".") {
				return fs.SkipDir
			}
			return nil
		}
		if reservedFrontendPath(name) {
			return nil
		}
		info, statErr := d.Info()
		if statErr != nil || !info.Mode().IsRegular() {
			return nil
		}
		ext := path.Ext(name)
		cc := "no-cache"
		if immutableBundle.MatchString(name) {
			cc = "public, max-age=31536000, immutable"
		}
		entry := &preloadedFrontendAsset{
			contentType:  mime.TypeByExtension(ext),
			cacheControl: cc,
			modTime:      info.ModTime(),
		}
		if entry.contentType == "" {
			switch strings.ToLower(ext) {
			case ".js", ".mjs":
				entry.contentType = "text/javascript; charset=utf-8"
			case ".css":
				entry.contentType = "text/css; charset=utf-8"
			case ".woff2":
				entry.contentType = "font/woff2"
			case ".json":
				entry.contentType = "application/json; charset=utf-8"
			}
		}
		shouldPreload := isPrecompressibleFrontendExt(ext) || strings.HasPrefix(name, "icons/") || name == "favicon.ico"
		if shouldPreload && info.Size() <= maxPreloadedFrontendFileBytes && totalBytes+info.Size() <= maxPreloadedFrontendTotalBytes {
			if raw, readErr := fs.ReadFile(dist, name); readErr == nil {
				sum := sha256.Sum256(raw)
				entry.etag = fmt.Sprintf(`"%x"`, sum[:16])
				entry.raw = raw
				totalBytes += int64(len(raw))
				if isPrecompressibleFrontendExt(ext) && len(raw) >= minPrecompressFrontendBytes {
					var gzBuf bytes.Buffer
					if gw, gErr := gzip.NewWriterLevel(&gzBuf, gzip.BestCompression); gErr == nil {
						if _, wErr := gw.Write(raw); wErr == nil && gw.Close() == nil && gzBuf.Len() < len(raw) {
							entry.gz = gzBuf.Bytes()
							entry.gzETag = fmt.Sprintf(`"%x-gz"`, sum[:16])
							totalBytes += int64(len(entry.gz))
						}
					}
				}
			}
		}
		assets[name] = entry
		return nil
	})
	return assets
}

func clientAcceptsGzip(headers []string) bool {
	for _, header := range headers {
		for item := range strings.SplitSeq(header, ",") {
			enc, params, hasParams := strings.Cut(strings.TrimSpace(item), ";")
			if !strings.EqualFold(strings.TrimSpace(enc), "gzip") {
				continue
			}
			if !hasParams {
				return true
			}
			qZero := false
			for param := range strings.SplitSeq(params, ";") {
				k, v, ok := strings.Cut(strings.TrimSpace(param), "=")
				if ok && strings.EqualFold(strings.TrimSpace(k), "q") {
					if q, err := strconv.ParseFloat(strings.TrimSpace(v), 64); err == nil && q <= 0 {
						qZero = true
					}
				}
			}
			if !qZero {
				return true
			}
		}
	}
	return false
}

func servePreloadedAsset(c *gin.Context, name string, asset *preloadedFrontendAsset) {
	c.Header("Cache-Control", asset.cacheControl)
	if asset.contentType != "" {
		c.Header("Content-Type", asset.contentType)
	}
	if len(asset.gz) > 0 {
		c.Writer.Header().Add("Vary", "Accept-Encoding")
		if c.Request.Method != http.MethodHead && c.Request.Header.Get("Range") == "" &&
			clientAcceptsGzip(c.Request.Header.Values("Accept-Encoding")) {
			c.Header("Content-Encoding", "gzip")
			if asset.gzETag != "" {
				c.Header("ETag", asset.gzETag)
			}
			http.ServeContent(c.Writer, c.Request, name, time.Time{}, bytes.NewReader(asset.gz))
			return
		}
	}
	if asset.etag != "" {
		c.Header("ETag", asset.etag)
	}
	http.ServeContent(c.Writer, c.Request, name, time.Time{}, bytes.NewReader(asset.raw))
}

// Frontend serves the compiled SPA through Gin's NoRoute handler. Registered
// endpoints retain their middleware, and missing API endpoints keep Gin's 404.
func Frontend(dist fs.FS) (gin.HandlerFunc, error) {
	index, err := fs.ReadFile(dist, "index.html")
	if err != nil {
		return nil, fmt.Errorf("load frontend index.html: %w", err)
	}
	assets := indexFrontendAssets(dist)
	indexAsset := assets["index.html"]
	if indexAsset == nil {
		sum := sha256.Sum256(index)
		indexAsset = &preloadedFrontendAsset{
			etag:         fmt.Sprintf(`"%x"`, sum[:16]),
			contentType:  "text/html; charset=utf-8",
			cacheControl: "no-cache",
			raw:          index,
		}
	}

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
			servePreloadedAsset(c, "index.html", indexAsset)
			return
		}
		if asset, ok := assets[name]; ok {
			if asset.raw != nil {
				servePreloadedAsset(c, name, asset)
				return
			}
			if serveFrontendFile(c, dist, name) {
				return
			}
		} else if serveFrontendFile(c, dist, name) {
			return
		}
		if isFrontendAssetPath(name) || path.Ext(trimmedName) != "" {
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
