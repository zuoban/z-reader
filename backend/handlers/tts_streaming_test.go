package handlers

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"

	"z-reader/backend/services"
)

func TestTTSWarmupAndClose(t *testing.T) {
	gin.SetMode(gin.TestMode)
	called := make(chan struct{}, 1)
	h := NewTTSHandler()
	h.warmup = func(context.Context) {
		called <- struct{}{}
	}
	w := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(w)
	c.Request = httptest.NewRequest(http.MethodPost, "/api/tts/warmup", nil)
	h.Warmup(c)
	if w.Code != http.StatusNoContent {
		t.Fatalf("warmup status = %d, want 204", w.Code)
	}
	select {
	case <-called:
	case <-time.After(time.Second):
		t.Fatal("expected custom warmup callback to execute")
	}

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if err := h.Close(ctx); err != nil {
		t.Fatalf("Close failed: %v", err)
	}
}

func TestTTSBoundariesAndRateLimiterResponse(t *testing.T) {
	gin.SetMode(gin.TestMode)
	h := NewTTSHandler()

	// Invalid key returns 400.
	w := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(w)
	c.Request = httptest.NewRequest(http.MethodGet, "/api/tts/boundaries?k=bad", nil)
	h.Boundaries(c)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("invalid key status = %d, want 400", w.Code)
	}

	// Missing valid 64-hex key returns 204.
	missingKey := strings.Repeat("a", 64)
	w = httptest.NewRecorder()
	c, _ = gin.CreateTestContext(w)
	c.Request = httptest.NewRequest(http.MethodGet, "/api/tts/boundaries?k="+missingKey, nil)
	h.Boundaries(c)
	if w.Code != http.StatusNoContent {
		t.Fatalf("missing key status = %d, want 204", w.Code)
	}

	// synthesisLimiterFor respects SetSynthesisRateLimiter and TTSRateLimitError formats 429.
	if h.synthesisLimiterFor(c) != nil {
		t.Fatal("expected nil limiter by default")
	}
	h.SetSynthesisRateLimiter(func(string) (bool, time.Duration) {
		return false, 1500 * time.Millisecond
	})
	allowed, retryAfter := h.synthesisLimiterFor(c)()
	if allowed || retryAfter != 1500*time.Millisecond {
		t.Fatalf("limiter returned allowed=%v retryAfter=%v", allowed, retryAfter)
	}

	w = httptest.NewRecorder()
	c, _ = gin.CreateTestContext(w)
	respondTTSError(c, &services.TTSRateLimitError{RetryAfter: 1500 * time.Millisecond})
	var body map[string]string
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if w.Code != http.StatusTooManyRequests || body["code"] != "rate_limited" ||
		w.Header().Get("Retry-After") != "2" {
		t.Fatalf("unexpected rate limit response: status=%d headers=%v body=%v", w.Code, w.Header(), body)
	}
}

func TestWriteTTSAudioResultCoversFileMemoryReaderAndNotModified(t *testing.T) {
	gin.SetMode(gin.TestMode)
	dir := t.TempDir()
	audioPath := filepath.Join(dir, "sample.mp3")
	payload := []byte("ID3\x03\x00\x00\x00\x00\x00\x00\xff\xfb\x90\x00")
	if err := os.WriteFile(audioPath, payload, 0o600); err != nil {
		t.Fatal(err)
	}
	cacheKey := strings.Repeat("f", 64)

	// File hit with headers + download disposition.
	f, err := os.Open(audioPath)
	if err != nil {
		t.Fatal(err)
	}
	info, err := f.Stat()
	if err != nil {
		t.Fatal(err)
	}
	w := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(w)
	c.Request = httptest.NewRequest(http.MethodGet, "/api/tts", nil)
	writeTTSAudioResult(c, "audio-16khz-32kbitrate-mono-mp3", true, false, &services.TTSAudioResult{
		ETag:          `"tts-abc"`,
		CacheKey:      cacheKey,
		CacheStatus:   "hit",
		HasBoundaries: true,
		File:          f,
		FileInfo:      info,
	})
	if w.Code != http.StatusOK || w.Header().Get("X-TTS-Cache") != "hit" ||
		w.Header().Get("X-TTS-Key") != cacheKey || w.Header().Get("X-TTS-Boundaries") != "1" ||
		!strings.Contains(w.Header().Get("Content-Disposition"), "attachment") {
		t.Fatalf("unexpected file response: status=%d headers=%v", w.Code, w.Header())
	}

	// File hit with matching ETag returns 304 and closes the file.
	f2, err := os.Open(audioPath)
	if err != nil {
		t.Fatal(err)
	}
	info2, _ := f2.Stat()
	w = httptest.NewRecorder()
	c, _ = gin.CreateTestContext(w)
	c.Request = httptest.NewRequest(http.MethodGet, "/api/tts", nil)
	c.Request.Header.Set("If-None-Match", `"tts-abc"`)
	writeTTSAudioResult(c, "audio-16khz-32kbitrate-mono-mp3", false, false, &services.TTSAudioResult{
		ETag:     `"tts-abc"`,
		File:     f2,
		FileInfo: info2,
	})
	if w.Code != http.StatusNotModified {
		t.Fatalf("expected 304, got %d", w.Code)
	}

	// Memory hit and Reader streaming.
	w = httptest.NewRecorder()
	c, _ = gin.CreateTestContext(w)
	c.Request = httptest.NewRequest(http.MethodGet, "/api/tts", nil)
	writeTTSAudioResult(c, "audio-16khz-32kbitrate-mono-mp3", false, false, &services.TTSAudioResult{
		ETag:        `"tts-mem"`,
		CacheStatus: "hit",
		MemoryData:  payload,
	})
	if w.Code != http.StatusOK || !bytes.Equal(w.Body.Bytes(), payload) {
		t.Fatalf("unexpected memory response: status=%d len=%d", w.Code, w.Body.Len())
	}

	w = httptest.NewRecorder()
	c, _ = gin.CreateTestContext(w)
	c.Request = httptest.NewRequest(http.MethodGet, "/api/tts", nil)
	writeTTSAudioResult(c, "audio-16khz-32kbitrate-mono-mp3", false, true, &services.TTSAudioResult{
		CacheStatus: "refresh",
		Reader:      io.NopCloser(bytes.NewReader(payload)),
	})
	if w.Code != http.StatusOK || !bytes.Equal(w.Body.Bytes(), payload) ||
		w.Header().Get("X-TTS-Key") != "" {
		t.Fatalf("unexpected stream response: status=%d headers=%v len=%d", w.Code, w.Header(), w.Body.Len())
	}
}

func TestTTSEndpointsHandleCustomProviderErrorsAndValidation(t *testing.T) {
	gin.SetMode(gin.TestMode)
	h := NewTTSHandler()
	h.generateTextAudio = func(context.Context, string, string, string, string, string, string) ([]byte, error) {
		return nil, errors.New("boom")
	}
	w := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(w)
	c.Request = httptest.NewRequest(http.MethodGet, "/api/tts?t=hello", nil)
	h.TTS(c)
	if w.Code != http.StatusBadGateway {
		t.Fatalf("expected 502 from TTS error, got %d", w.Code)
	}

	// Parameter validation failures.
	for _, query := range []string{
		"",
		"t=ok&v=" + strings.Repeat("a", maxTTSVoiceLen+1),
		"t=ok&r=bad!",
		"t=ok&p=bad!",
		"t=ok&s=bad!",
		"t=ok&o=bad!",
	} {
		w = httptest.NewRecorder()
		c, _ = gin.CreateTestContext(w)
		c.Request = httptest.NewRequest(http.MethodGet, "/api/tts?"+query, nil)
		h.TTS(c)
		if w.Code != http.StatusBadRequest {
			t.Fatalf("query %q status = %d, want 400", query, w.Code)
		}
	}

	// SSML invalid output format + custom generator error.
	w = httptest.NewRecorder()
	c, _ = gin.CreateTestContext(w)
	c.Request = httptest.NewRequest(http.MethodPost, "/api/ssml",
		bytes.NewBufferString(`{"ssml":"<speak>hi</speak>","output_format":"bad!"}`))
	c.Request.Header.Set("Content-Type", "application/json")
	h.SSML(c)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("invalid SSML format status = %d, want 400", w.Code)
	}

	h.generateSSMLAudio = func(context.Context, string, string, bool) ([]byte, error) {
		return nil, services.ErrTTSBusy
	}
	w = httptest.NewRecorder()
	c, _ = gin.CreateTestContext(w)
	c.Request = httptest.NewRequest(http.MethodPost, "/api/ssml",
		bytes.NewBufferString(`{"ssml":"<speak>hi</speak>"}`))
	c.Request.Header.Set("Content-Type", "application/json")
	h.SSML(c)
	if w.Code != http.StatusTooManyRequests {
		t.Fatalf("busy SSML status = %d, want 429", w.Code)
	}
}
