package handlers

import (
	"context"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"

	"z-reader/backend/response"
	"z-reader/backend/services"
	"z-reader/backend/utils"
)

type TTSHandler struct {
	listVoices        func(context.Context) ([]services.Voice, error)
	generateTextAudio func(context.Context, string, string, string, string, string, string) ([]byte, error)
	generateSSMLAudio func(context.Context, string, string, bool) ([]byte, error)
	allowSynthesis    func(ip string) (bool, time.Duration)
	warmup            func(context.Context)
}

const (
	maxTTSTextRunes        = 2000
	maxSSMLBytes           = 32 * 1024
	maxSanitizedSSMLBytes  = maxSSMLBytes * 2
	maxSSMLRequestBody     = 64 * 1024
	maxTTSVoiceLen         = 128
	maxTTSProsodyLen       = 32
	maxTTSStyleLen         = 64
	maxTTSOutputFormatLen  = 64
	defaultTTSOutputFormat = "audio-16khz-32kbitrate-mono-mp3"
)

func NewTTSHandler() *TTSHandler {
	return &TTSHandler{}
}

// SetSynthesisRateLimiter restricts upstream synthesis misses without charging cache hits.
func (h *TTSHandler) SetSynthesisRateLimiter(fn func(ip string) (bool, time.Duration)) {
	h.allowSynthesis = fn
}

func (h *TTSHandler) synthesisLimiterFor(c *gin.Context) services.TTSRateLimitFunc {
	if h.allowSynthesis == nil {
		return nil
	}
	ip := c.ClientIP()
	return func() (bool, time.Duration) {
		return h.allowSynthesis(ip)
	}
}

func (h *TTSHandler) ClearCache(c *gin.Context) {
	if err := services.ClearTTSCache(); errors.Is(err, services.ErrTTSBusy) {
		response.Conflict(c, "正在合成语音，请稍后重试")
	} else if err != nil {
		response.InternalError(c, "语音缓存清理未完成，请检查缓存目录权限")
	} else {
		c.Status(http.StatusNoContent)
	}
}

// Warmup triggers a non-blocking endpoint token and TLS connection pre-warm.
func (h *TTSHandler) Warmup(c *gin.Context) {
	if h.warmup != nil {
		go h.warmup(context.Background())
	} else {
		services.WarmupTTSBackground()
	}
	c.Status(http.StatusNoContent)
	c.Writer.WriteHeaderNow()
}

// Close drains any in-flight background TTS disk cache writes bounded by ctx
// and closes pooled idle WebSocket connections.
func (h *TTSHandler) Close(ctx context.Context) error {
	services.CloseTTSWSIdleConns()
	return services.WaitTTSDiskWrites(ctx)
}

func (h *TTSHandler) TTS(c *gin.Context) {
	text := c.Query("t")
	if text == "" {
		response.BadRequest(c, "参数 't' 不能为空")
		return
	}
	if utf8.RuneCountInString(text) > maxTTSTextRunes {
		response.BadRequest(c, "朗读文本过长")
		return
	}

	voiceName := c.DefaultQuery("v", "zh-CN-XiaoxiaoMultilingualNeural")
	rate := c.DefaultQuery("r", "0")
	pitch := c.DefaultQuery("p", "0")
	style := c.DefaultQuery("s", "general")
	outputFormat := c.DefaultQuery("o", defaultTTSOutputFormat)
	download := c.DefaultQuery("d", "false")

	if !isValidTTSVoice(voiceName) {
		response.BadRequest(c, "参数 'v' 无效")
		return
	}
	if !isValidTTSProsody(rate) {
		response.BadRequest(c, "参数 'r' 无效")
		return
	}
	if !isValidTTSProsody(pitch) {
		response.BadRequest(c, "参数 'p' 无效")
		return
	}
	if !isValidTTSStyle(style) {
		response.BadRequest(c, "参数 's' 无效")
		return
	}
	if !isValidTTSOutputFormat(outputFormat) {
		response.BadRequest(c, "参数 'o' 无效")
		return
	}

	if h.generateTextAudio != nil {
		audioData, err := h.generateTextAudio(
			c.Request.Context(), text, voiceName, rate, pitch, style, outputFormat,
		)
		if err != nil {
			if c.Request.Context().Err() != nil {
				return
			}
			respondTTSError(c, err)
			return
		}
		writeTTSAudioResponse(c, outputFormat, download == "true", audioData)
		return
	}

	result, err := services.OpenTTSAudioFromTextContext(
		c.Request.Context(), text, voiceName, rate, pitch, style, outputFormat,
		h.synthesisLimiterFor(c),
	)
	if err != nil {
		if c.Request.Context().Err() != nil {
			return
		}
		respondTTSError(c, err)
		return
	}
	writeTTSAudioResult(c, outputFormat, download == "true", false, result)
}

type SSMLRequest struct {
	Ssml         string `json:"ssml" binding:"required"`
	OutputFormat string `json:"output_format"`
	RefreshAudio bool   `json:"refresh_audio"`
	Download     bool   `json:"download"`
}

func (h *TTSHandler) SSML(c *gin.Context) {
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, maxSSMLRequestBody)

	var req SSMLRequest
	if !bindJSON(c, &req, "请求体必须是有效 JSON") {
		return
	}

	if len(req.Ssml) > maxSSMLBytes {
		response.BadRequest(c, "SSML 内容过长")
		return
	}

	outputFormat := req.OutputFormat
	if outputFormat == "" {
		outputFormat = defaultTTSOutputFormat
	}
	if !isValidTTSOutputFormat(outputFormat) {
		response.BadRequest(c, "参数 'output_format' 无效")
		return
	}

	// Sanitize SSML to prevent injection of unsafe tags.
	// Only known-safe SSML tags are preserved; everything else is escaped.
	sanitizedSsml := utils.EscapeSSML(req.Ssml)
	if len(sanitizedSsml) > maxSanitizedSSMLBytes {
		response.BadRequest(c, "SSML 内容过长")
		return
	}

	if h.generateSSMLAudio != nil {
		audioData, err := h.generateSSMLAudio(c.Request.Context(), sanitizedSsml, outputFormat, req.RefreshAudio)
		if err != nil {
			if c.Request.Context().Err() != nil {
				return
			}
			respondTTSError(c, err)
			return
		}
		writeTTSAudioResponse(c, outputFormat, req.Download, audioData)
		return
	}

	result, err := services.OpenTTSAudioFromSsmlContext(
		c.Request.Context(), sanitizedSsml, outputFormat, req.RefreshAudio,
		h.synthesisLimiterFor(c),
	)
	if err != nil {
		if c.Request.Context().Err() != nil {
			return
		}
		respondTTSError(c, err)
		return
	}
	writeTTSAudioResult(c, outputFormat, req.Download, req.RefreshAudio, result)
}

// Boundaries returns cached word/sentence boundary timestamps for a synthesized chunk.
func (h *TTSHandler) Boundaries(c *gin.Context) {
	key := c.Query("k")
	if len(key) != 64 || !isASCIIToken(key, 64, func(b byte) bool {
		return (b >= '0' && b <= '9') || (b >= 'a' && b <= 'f')
	}) {
		response.BadRequest(c, "参数 'k' 无效")
		return
	}
	raw, inFlight, ok := services.ReadTTSBoundariesJSONState(key)
	if !ok {
		c.Status(http.StatusNoContent)
		c.Writer.WriteHeaderNow()
		return
	}
	if inFlight {
		c.Header("Cache-Control", "no-store")
		c.Data(http.StatusOK, "application/json; charset=utf-8", raw)
		return
	}
	etag := `"bounds-` + key[:24] + `"`
	c.Header("Cache-Control", "private, max-age=604800, immutable")
	c.Header("ETag", etag)
	if checkIfNoneMatch(c, etag) {
		return
	}
	c.Data(http.StatusOK, "application/json; charset=utf-8", raw)
}

func writeTTSAudioResult(c *gin.Context, outputFormat string, download, refresh bool, result *services.TTSAudioResult) {
	contentType, ext := ttsAudioFormatInfo(outputFormat)
	c.Header("Content-Type", contentType)
	c.Header("X-Accel-Buffering", "no")
	if result.CacheStatus != "" {
		c.Header("X-TTS-Cache", result.CacheStatus)
	}
	if !refresh && result.CacheKey != "" {
		c.Header("X-TTS-Key", result.CacheKey)
		if result.HasBoundaries {
			c.Header("X-TTS-Boundaries", "1")
		}
	}
	if !refresh {
		c.Header("Cache-Control", "private, max-age=604800, immutable")
		if result.ETag != "" {
			c.Header("ETag", result.ETag)
			if checkIfNoneMatch(c, result.ETag) {
				if result.File != nil {
					_ = result.File.Close()
				}
				if result.Reader != nil {
					_ = result.Reader.Close()
				}
				return
			}
		}
	} else {
		c.Header("Cache-Control", "no-store")
	}
	if download {
		c.Header("Content-Disposition", "attachment; filename=\""+uuid.New().String()+ext+"\"")
	}

	if result.File != nil {
		defer result.File.Close()
		http.ServeContent(c.Writer, c.Request, "audio"+ext, result.FileInfo.ModTime(), result.File)
		return
	}
	if result.MemoryData != nil {
		c.Data(http.StatusOK, contentType, result.MemoryData)
		return
	}
	if result.Reader != nil {
		defer result.Reader.Close()
		c.Status(http.StatusOK)
		rc := http.NewResponseController(c.Writer)
		buf := make([]byte, 16*1024)
		for {
			n, err := result.Reader.Read(buf)
			if n > 0 {
				if rc != nil {
					_ = rc.SetWriteDeadline(time.Now().Add(60 * time.Second))
				}
				if _, wErr := c.Writer.Write(buf[:n]); wErr != nil {
					return
				}
				c.Writer.Flush()
			}
			if err != nil {
				if !errors.Is(err, io.EOF) {
					return
				}
				return
			}
		}
	}
}

func writeTTSAudioResponse(c *gin.Context, outputFormat string, download bool, audioData []byte) {
	contentType, ext := ttsAudioFormatInfo(outputFormat)
	c.Header("Content-Type", contentType)
	if download {
		c.Header("Content-Disposition", "attachment; filename=\""+uuid.New().String()+ext+"\"")
	}
	c.Data(http.StatusOK, contentType, audioData)
}

func ttsAudioFormatInfo(outputFormat string) (contentType, ext string) {
	lower := strings.ToLower(outputFormat)
	switch {
	case strings.Contains(lower, "webm"):
		return "audio/webm", ".webm"
	case strings.Contains(lower, "ogg"):
		return "audio/ogg", ".ogg"
	case strings.Contains(lower, "opus"):
		return "audio/opus", ".opus"
	case strings.Contains(lower, "raw") && strings.Contains(lower, "pcm"):
		return "audio/pcm", ".pcm"
	case strings.Contains(lower, "wav") || strings.Contains(lower, "riff") || strings.Contains(lower, "pcm"):
		return "audio/wav", ".wav"
	default:
		return "audio/mpeg", ".mp3"
	}
}

func respondTTSError(c *gin.Context, err error) {
	var rateErr *services.TTSRateLimitError
	if errors.As(err, &rateErr) {
		retryAfter := max(int64(1), int64((rateErr.RetryAfter+time.Second-1)/time.Second))
		c.Header("Retry-After", strconv.FormatInt(retryAfter, 10))
		c.JSON(http.StatusTooManyRequests, gin.H{"error": rateErr.Error(), "code": "rate_limited"})
		return
	}
	failure := services.TTSHTTPError(err)
	if failure.RetryAfter != "" {
		c.Header("Retry-After", failure.RetryAfter)
	}
	c.JSON(failure.StatusCode, gin.H{"error": failure.Error(), "code": failure.Kind})
}

func (h *TTSHandler) VoiceList(c *gin.Context) {
	filter := strings.ToLower(c.Query("l"))

	if h.listVoices == nil && filter == "" {
		raw, etag, voices, err := services.GetVoiceListJSONContext(c.Request.Context())
		if err != nil {
			if c.Request.Context().Err() != nil {
				return
			}
			respondTTSError(c, err)
			return
		}
		c.Header("Cache-Control", "private, max-age=300")
		if etag != "" {
			c.Header("ETag", etag)
			if checkIfNoneMatch(c, etag) {
				return
			}
		}
		if len(raw) > 0 {
			c.Data(http.StatusOK, "application/json; charset=utf-8", raw)
			return
		}
		c.JSON(http.StatusOK, voices)
		return
	}

	listVoices := h.listVoices
	if listVoices == nil {
		listVoices = services.GetVoiceListReadOnlyContext
	}
	voices, err := listVoices(c.Request.Context())
	if err != nil {
		if c.Request.Context().Err() != nil {
			return
		}
		respondTTSError(c, err)
		return
	}

	if filter != "" {
		filtered := make([]services.Voice, 0)
		for _, voice := range voices {
			if strings.Contains(strings.ToLower(voice.Locale), filter) {
				filtered = append(filtered, voice)
			}
		}
		voices = filtered
	}

	c.Header("Cache-Control", "private, max-age=300")
	c.JSON(http.StatusOK, voices)
}

func isASCIIToken(value string, maxLen int, allow func(byte) bool) bool {
	if len(value) == 0 || len(value) > maxLen {
		return false
	}
	for i := 0; i < len(value); i++ {
		if !allow(value[i]) {
			return false
		}
	}
	return true
}

func isASCIIAlphaNum(b byte) bool {
	return (b >= 'A' && b <= 'Z') || (b >= 'a' && b <= 'z') || (b >= '0' && b <= '9')
}

func isValidTTSVoice(value string) bool {
	return isASCIIToken(value, maxTTSVoiceLen, func(b byte) bool {
		return isASCIIAlphaNum(b) || b == '.' || b == '_' || b == ':' || b == '-'
	})
}

func isValidTTSProsody(value string) bool {
	return isASCIIToken(value, maxTTSProsodyLen, func(b byte) bool {
		return isASCIIAlphaNum(b) || b == '.' || b == '+' || b == '-' || b == '_' || b == '%'
	})
}

func isValidTTSStyle(value string) bool {
	return isASCIIToken(value, maxTTSStyleLen, func(b byte) bool {
		return isASCIIAlphaNum(b) || b == '.' || b == '_' || b == '-'
	})
}

func isValidTTSOutputFormat(value string) bool {
	return isASCIIToken(value, maxTTSOutputFormatLen, func(b byte) bool {
		return isASCIIAlphaNum(b) || b == '-'
	})
}
