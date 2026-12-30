package middleware

import (
	"bufio"
	"compress/gzip"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"

	"github.com/gin-gonic/gin"
)

const minGzipResponseBytes = 1024

var gzipWriterPool = sync.Pool{
	New: func() any {
		w, _ := gzip.NewWriterLevel(io.Discard, gzip.BestSpeed)
		return w
	},
}

// Gzip compresses compressible dynamic responses (>= 1 KiB) when the client
// advertises gzip support. Binary media, streaming NDJSON, range responses, and
// already-encoded payloads (e.g. precompressed static assets) pass through untouched.
func Gzip() gin.HandlerFunc {
	return func(c *gin.Context) {
		req := c.Request
		if req == nil || req.Method == http.MethodHead ||
			req.Header.Get("Upgrade") != "" ||
			req.Header.Get("Range") != "" ||
			!acceptsGzip(req.Header.Values("Accept-Encoding")) {
			c.Next()
			return
		}

		orig := c.Writer
		gw := &gzipResponseWriter{
			ResponseWriter: orig,
			status:         http.StatusOK,
		}
		c.Writer = gw
		defer func() {
			gw.finish()
			c.Writer = orig
		}()
		c.Next()
	}
}

func acceptsGzip(headers []string) bool {
	for _, header := range headers {
		for item := range strings.SplitSeq(header, ",") {
			part := strings.TrimSpace(item)
			if part == "" {
				continue
			}
			enc, params, hasParams := strings.Cut(part, ";")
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

func isCompressibleContentType(ct string) bool {
	if ct == "" {
		return false
	}
	mediaType, _, _ := strings.Cut(ct, ";")
	mediaType = strings.ToLower(strings.TrimSpace(mediaType))
	switch mediaType {
	case "application/json",
		"application/javascript",
		"text/javascript",
		"text/html",
		"text/css",
		"text/plain",
		"text/xml",
		"application/xml",
		"application/atom+xml",
		"application/opensearchdescription+xml",
		"application/manifest+json",
		"image/svg+xml":
		return true
	default:
		return false
	}
}

type gzipResponseWriter struct {
	gin.ResponseWriter
	status      int
	wroteHeader bool
	decided     bool
	compressing bool
	gz          *gzip.Writer
	buf         []byte
	writtenSize int
}

func (w *gzipResponseWriter) Unwrap() http.ResponseWriter {
	return w.ResponseWriter
}

func (w *gzipResponseWriter) Status() int {
	if !w.wroteHeader && !w.decided {
		return w.status
	}
	return w.ResponseWriter.Status()
}

func (w *gzipResponseWriter) Size() int {
	if w.compressing || !w.decided {
		return w.writtenSize
	}
	return w.ResponseWriter.Size()
}

func (w *gzipResponseWriter) Written() bool {
	return w.wroteHeader || w.decided || w.ResponseWriter.Written()
}

func (w *gzipResponseWriter) WriteHeader(code int) {
	if w.decided {
		return
	}
	w.status = code
	w.wroteHeader = true
	if code < 200 || code == http.StatusNoContent || code == http.StatusNotModified {
		w.passThrough()
	}
}

func (w *gzipResponseWriter) WriteHeaderNow() {
	if !w.decided {
		// Streaming handlers (e.g. NDJSON search) call WriteHeaderNow/Flush early;
		// decide immediately based on headers so streaming is never buffered.
		if !w.canCompressHeaders() {
			w.passThrough()
			w.ResponseWriter.WriteHeaderNow()
			return
		}
		// Keep buffering until we know body length unless Flushed.
		return
	}
	w.ResponseWriter.WriteHeaderNow()
}

func (w *gzipResponseWriter) canCompressHeaders() bool {
	h := w.Header()
	if h.Get("Content-Encoding") != "" || h.Get("Content-Range") != "" {
		return false
	}
	if !isCompressibleContentType(h.Get("Content-Type")) {
		return false
	}
	if cl := h.Get("Content-Length"); cl != "" {
		if n, err := strconv.Atoi(cl); err == nil && n < minGzipResponseBytes {
			return false
		}
	}
	return true
}

func (w *gzipResponseWriter) passThrough() {
	if w.decided {
		return
	}
	w.decided = true
	w.compressing = false
	if w.wroteHeader {
		w.ResponseWriter.WriteHeader(w.status)
	}
	if len(w.buf) > 0 {
		_, _ = w.ResponseWriter.Write(w.buf)
		w.buf = nil
	}
}

func (w *gzipResponseWriter) startGzip() {
	if w.decided {
		return
	}
	w.decided = true
	w.compressing = true
	h := w.Header()
	h.Del("Content-Length")
	h.Set("Content-Encoding", "gzip")
	if !headerContainsToken(h.Values("Vary"), "Accept-Encoding") {
		h.Add("Vary", "Accept-Encoding")
	}
	w.ResponseWriter.WriteHeader(w.status)
	gz := gzipWriterPool.Get().(*gzip.Writer)
	gz.Reset(w.ResponseWriter)
	w.gz = gz
	if len(w.buf) > 0 {
		_, _ = w.gz.Write(w.buf)
		w.buf = nil
	}
}

func headerContainsToken(values []string, token string) bool {
	for _, v := range values {
		for part := range strings.SplitSeq(v, ",") {
			if strings.EqualFold(strings.TrimSpace(part), token) {
				return true
			}
		}
	}
	return false
}

func (w *gzipResponseWriter) Write(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	if !w.wroteHeader {
		w.wroteHeader = true
		if w.Header().Get("Content-Type") == "" {
			w.Header().Set("Content-Type", http.DetectContentType(p))
		}
	}
	if w.decided {
		if w.compressing {
			n, err := w.gz.Write(p)
			w.writtenSize += n
			return n, err
		}
		n, err := w.ResponseWriter.Write(p)
		w.writtenSize += n
		return n, err
	}

	if !w.canCompressHeaders() {
		w.passThrough()
		n, err := w.ResponseWriter.Write(p)
		w.writtenSize += n
		return n, err
	}

	if len(w.buf)+len(p) >= minGzipResponseBytes {
		w.startGzip()
		n, err := w.gz.Write(p)
		w.writtenSize += n
		return n, err
	}

	w.buf = append(w.buf, p...)
	w.writtenSize += len(p)
	return len(p), nil
}

func (w *gzipResponseWriter) WriteString(s string) (int, error) {
	return w.Write([]byte(s))
}

func (w *gzipResponseWriter) Flush() {
	if !w.decided {
		w.passThrough()
	}
	if w.compressing && w.gz != nil {
		_ = w.gz.Flush()
	}
	w.ResponseWriter.Flush()
}

func (w *gzipResponseWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	return w.ResponseWriter.Hijack()
}

func (w *gzipResponseWriter) finish() {
	if !w.decided {
		if w.wroteHeader || len(w.buf) > 0 {
			w.passThrough()
		}
		return
	}
	if w.compressing && w.gz != nil {
		_ = w.gz.Close()
		w.gz.Reset(io.Discard)
		gzipWriterPool.Put(w.gz)
		w.gz = nil
	}
}
