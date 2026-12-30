package services

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"z-reader/backend/logger"
	"z-reader/backend/utils"
)

const (
	maxTTSAudioResponseBytes     int64 = 32 * 1024 * 1024
	maxTTSVoiceListResponseBytes int64 = 8 * 1024 * 1024
)

var (
	azureConfigWarnMu    sync.Mutex
	azureConfigWarnState string
)

// TTSProvider abstracts speech synthesis and voice discovery backends.
type TTSProvider interface {
	Name() string
	Synthesize(ctx context.Context, ssml, outputFormat string) ([]byte, error)
	ListVoices(ctx context.Context) ([]Voice, error)
}

// ActiveTTSProvider resolves the configured TTS provider from environment variables:
//  1. TTS_CUSTOM_ENDPOINT (+ optional TTS_CUSTOM_API_KEY / TTS_CUSTOM_VOICES_ENDPOINT)
//  2. AZURE_TTS_KEY + AZURE_TTS_REGION
//  3. Default Microsoft Translator/Speech endpoint (backwards-compatible default)
func ActiveTTSProvider() TTSProvider {
	if customEndpoint := strings.TrimSpace(os.Getenv("TTS_CUSTOM_ENDPOINT")); customEndpoint != "" {
		return &customTTSProvider{
			endpoint:       customEndpoint,
			apiKey:         strings.TrimSpace(os.Getenv("TTS_CUSTOM_API_KEY")),
			voicesEndpoint: strings.TrimSpace(os.Getenv("TTS_CUSTOM_VOICES_ENDPOINT")),
		}
	}
	azureKey := strings.TrimSpace(os.Getenv("AZURE_TTS_KEY"))
	azureRegion := strings.TrimSpace(os.Getenv("AZURE_TTS_REGION"))
	if azureKey != "" && azureRegion != "" {
		return &azureTTSProvider{
			key:    azureKey,
			region: azureRegion,
		}
	}
	if (azureKey != "") != (azureRegion != "") {
		missing := "AZURE_TTS_REGION"
		if azureKey == "" {
			missing = "AZURE_TTS_KEY"
		}
		azureConfigWarnMu.Lock()
		if azureConfigWarnState != missing {
			azureConfigWarnState = missing
			logger.Warn(
				"Incomplete Azure TTS configuration; falling back to default provider",
				"missing_env", missing,
			)
		}
		azureConfigWarnMu.Unlock()
	}
	return microsoftTranslatorProvider{}
}

// TTSProviderKind intentionally excludes endpoint addresses, credentials and regions.
func TTSProviderKind() string {
	switch ActiveTTSProvider().(type) {
	case *customTTSProvider:
		return "custom"
	case *azureTTSProvider:
		return "azure"
	default:
		return "microsoft"
	}
}

// TTSError carries a finite, public failure code without retaining provider bodies or credentials.
type TTSError struct {
	Kind       string
	StatusCode int
	RetryAfter string
	cause      error
}

func (e *TTSError) Error() string {
	switch e.Kind {
	case "invalid_ssml":
		return "语音内容格式无效，请使用纯文本重试"
	case "authentication":
		return "语音服务认证暂时不可用，请稍后重试"
	case "rate_limited", "busy":
		return "语音服务繁忙，请稍后重试"
	case "deadline":
		return "语音合成超时，请稍后重试"
	case "cancelled":
		return "语音合成已取消"
	default:
		return "语音服务暂时不可用，请稍后重试"
	}
}

func (e *TTSError) Unwrap() error { return e.cause }

// TTSHTTPError maps all synthesis failures to a safe response for the public API.
func TTSHTTPError(err error) *TTSError {
	var failure *TTSError
	if errors.As(err, &failure) {
		return failure
	}
	var timeout interface{ Timeout() bool }
	if errors.Is(err, context.DeadlineExceeded) || (errors.As(err, &timeout) && timeout.Timeout()) {
		return &TTSError{Kind: "deadline", StatusCode: http.StatusGatewayTimeout, cause: err}
	}
	if errors.Is(err, context.Canceled) {
		return &TTSError{Kind: "cancelled", StatusCode: http.StatusServiceUnavailable, cause: err}
	}
	if errors.Is(err, ErrTTSBusy) {
		return &TTSError{Kind: "busy", StatusCode: http.StatusTooManyRequests, RetryAfter: "30", cause: err}
	}
	return &TTSError{Kind: "unavailable", StatusCode: http.StatusBadGateway, cause: err}
}

func ttsProviderError(status int, retryAfter string, synthesis bool) *TTSError {
	failure := &TTSError{Kind: "unavailable", StatusCode: http.StatusBadGateway}
	switch status {
	case http.StatusBadRequest, http.StatusUnprocessableEntity:
		if synthesis {
			failure.Kind, failure.StatusCode = "invalid_ssml", status
		}
	case http.StatusUnauthorized, http.StatusForbidden:
		failure.Kind, failure.StatusCode = "authentication", http.StatusServiceUnavailable
	case http.StatusTooManyRequests:
		failure.Kind, failure.StatusCode = "rate_limited", http.StatusTooManyRequests
		failure.RetryAfter = "30"
	case http.StatusServiceUnavailable, http.StatusGatewayTimeout:
		failure.StatusCode = status
	}
	if status == http.StatusTooManyRequests || status == http.StatusServiceUnavailable {
		if sanitized := sanitizeTTSRetryAfter(retryAfter); sanitized != "" {
			failure.RetryAfter = sanitized
		}
	}
	return failure
}

// Return delta seconds only, capped at five minutes; never echo an arbitrary header.
func sanitizeTTSRetryAfter(value string) string {
	value = strings.TrimSpace(value)
	seconds, err := strconv.Atoi(value)
	if err != nil {
		date, dateErr := http.ParseTime(value)
		if dateErr != nil {
			return ""
		}
		seconds = int(time.Until(date).Seconds()) + 1
	}
	if seconds < 0 {
		return ""
	}
	if seconds > 300 {
		seconds = 300
	}
	return strconv.Itoa(seconds)
}

func GenerateAudioFromTextContext(ctx context.Context, text, voiceName, rate, pitch, style, outputFormat string) ([]byte, error) {
	ssml := utils.BuildSsml(text, voiceName, rate, pitch, style)
	return callTTSAPIWithCacheContext(ctx, ssml, outputFormat)
}

func GenerateAudioFromSsmlContext(ctx context.Context, ssml, outputFormat string) ([]byte, error) {
	return callTTSAPIWithCacheContext(ctx, ssml, outputFormat)
}

// RefreshAudioFromSsmlContext synthesizes audio after a client decoder failure.
func RefreshAudioFromSsmlContext(ctx context.Context, ssml, outputFormat string) ([]byte, error) {
	return synthesizeTTSAudio(ctx, ssml, outputFormat, true)
}

func clearEndpointCache() {
	endpointCache.mutex.Lock()
	endpointCache.data = nil
	endpointCache.mutex.Unlock()
}

func readBoundedBody(r io.Reader, limit int64) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(r, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > limit {
		return nil, fmt.Errorf("upstream response exceeded %d bytes", limit)
	}
	return data, nil
}

func readTTSAudioResponse(resp *http.Response, outputFormat string) ([]byte, error) {
	contentType, _, _ := strings.Cut(resp.Header.Get("Content-Type"), ";")
	contentType = strings.ToLower(strings.TrimSpace(contentType))
	if strings.HasPrefix(contentType, "text/") || contentType == "application/json" ||
		contentType == "application/xml" || strings.HasSuffix(contentType, "+json") ||
		strings.HasSuffix(contentType, "+xml") {
		drainResponseBody(resp.Body)
		return nil, TTSHTTPError(errors.New("upstream returned a non-audio content type"))
	}

	data, err := readBoundedBody(resp.Body, maxTTSAudioResponseBytes)
	if err != nil {
		return nil, TTSHTTPError(err)
	}
	if len(data) == 0 {
		return nil, TTSHTTPError(errors.New("upstream returned an empty audio response"))
	}

	// Error documents can arrive with a generic or missing content type.
	// Raw PCM has no signature, so leave unrecognized bytes alone.
	if err := validateTTSAudioPrefix(data, outputFormat, true); err != nil {
		return nil, err
	}
	return data, nil
}

func isNonAudioContentType(resp *http.Response) bool {
	contentType, _, _ := strings.Cut(resp.Header.Get("Content-Type"), ";")
	contentType = strings.ToLower(strings.TrimSpace(contentType))
	return strings.HasPrefix(contentType, "text/") || contentType == "application/json" ||
		contentType == "application/xml" || strings.HasSuffix(contentType, "+json") ||
		strings.HasSuffix(contentType, "+xml")
}

// validateTTSAudioPrefix rejects JSON/HTML error documents and mismatched container headers.
// When complete is false (streaming sniff), a truncated ID3 header returns needMore=true via sniffTTSAudioPrefix.
func validateTTSAudioPrefix(data []byte, outputFormat string, complete bool) error {
	if len(data) == 0 {
		return TTSHTTPError(errors.New("upstream returned an empty audio response"))
	}
	body := bytes.TrimLeft(bytes.TrimPrefix(data, []byte("\xef\xbb\xbf")), " \t\r\n")
	if len(body) > 0 {
		switch body[0] {
		case '{', '[':
			if complete && json.Valid(body) {
				return TTSHTTPError(errors.New("upstream returned JSON instead of audio"))
			}
			if !complete && bytes.IndexByte(body, 0) < 0 && (bytes.Contains(body, []byte(`"`)) || bytes.Contains(body, []byte(`:`))) {
				return TTSHTTPError(errors.New("upstream returned JSON instead of audio"))
			}
		case '<':
			if strings.HasPrefix(http.DetectContentType(body), "text/html;") && bytes.IndexByte(body, 0) < 0 {
				return TTSHTTPError(errors.New("upstream returned HTML instead of audio"))
			}
		}
	}
	if !matchesTTSAudioHeader(data, outputFormat) {
		return TTSHTTPError(errors.New("upstream audio header does not match the requested format"))
	}
	return nil
}

// sniffTTSAudioPrefix reads only enough initial bytes from a streaming response to verify
// that the upstream returned valid audio rather than an error document.
func sniffTTSAudioPrefix(r io.Reader, outputFormat string) ([]byte, bool, error) {
	const maxSniffBytes = 64 * 1024
	const minSniffBytes = 16
	format := strings.ToLower(outputFormat)
	isMP3 := format == "mp3" || strings.HasSuffix(format, "-mp3")
	buf := make([]byte, 0, 4096)
	tmp := make([]byte, 4096)
	eof := false
	for !eof && len(buf) < maxSniffBytes {
		n, err := r.Read(tmp)
		if n > 0 {
			buf = append(buf, tmp[:n]...)
		}
		if errors.Is(err, io.EOF) {
			eof = true
		} else if err != nil {
			return nil, false, TTSHTTPError(err)
		}
		if eof {
			break
		}
		if isMP3 && bytes.HasPrefix(buf, []byte("ID3")) {
			if len(buf) < 10 {
				continue
			}
			if (buf[6]|buf[7]|buf[8]|buf[9])&0x80 != 0 {
				return nil, false, TTSHTTPError(errors.New("upstream returned invalid ID3 header"))
			}
			tagSize := int(buf[6])<<21 | int(buf[7])<<14 | int(buf[8])<<7 | int(buf[9])
			need := 10 + tagSize + 4
			if buf[3] == 4 && buf[5]&0x10 != 0 {
				need += 10
			}
			if need > maxSniffBytes {
				break
			}
			if len(buf) < need {
				continue
			}
		}
		if len(buf) >= minSniffBytes || (isMP3 && !bytes.HasPrefix(buf, []byte("ID3")) && len(buf) >= 4) {
			break
		}
	}
	if err := validateTTSAudioPrefix(buf, outputFormat, eof); err != nil {
		return nil, false, err
	}
	return buf, eof, nil
}

func matchesTTSAudioHeader(data []byte, outputFormat string) bool {
	format := strings.ToLower(outputFormat)
	switch {
	case format == "mp3" || strings.HasSuffix(format, "-mp3"):
		return hasMP3FrameHeader(data)
	case format == "riff" || strings.HasPrefix(format, "riff-") ||
		format == "wav" || strings.HasSuffix(format, "-wav"):
		return http.DetectContentType(data) == "audio/wave"
	case format == "ogg" || strings.HasPrefix(format, "ogg-"):
		return http.DetectContentType(data) == "application/ogg"
	case format == "webm" || strings.HasPrefix(format, "webm-"):
		return http.DetectContentType(data) == "video/webm"
	default:
		// Raw formats have no header, and custom providers may use other formats.
		return true
	}
}

func hasMP3FrameHeader(data []byte) bool {
	if bytes.HasPrefix(data, []byte("ID3")) {
		const tagHeaderSize = 10
		if len(data) < tagHeaderSize || (data[6]|data[7]|data[8]|data[9])&0x80 != 0 {
			return false
		}
		// ID3v2 encodes the tag size in four seven-bit bytes.
		tagSize := int(data[6])<<21 | int(data[7])<<14 | int(data[8])<<7 | int(data[9])
		frameOffset := tagHeaderSize + tagSize
		if data[3] == 4 && data[5]&0x10 != 0 {
			frameOffset += tagHeaderSize // ID3v2.4 may include a footer.
		}
		if frameOffset > len(data) {
			return false
		}
		data = data[frameOffset:]
	}

	// Require MPEG sync and Layer III, then reject reserved version, bitrate and sample rate values.
	return len(data) >= 4 && data[0] == 0xff && data[1]&0xe0 == 0xe0 && data[1]&0x06 == 0x02 &&
		data[1]&0x18 != 0x08 && data[2]&0xf0 != 0xf0 && data[2]&0x0c != 0x0c
}

type microsoftTranslatorProvider struct{}

func (microsoftTranslatorProvider) Name() string {
	return "microsoft_translator"
}

func (microsoftTranslatorProvider) Synthesize(ctx context.Context, ssml, outputFormat string) ([]byte, error) {
	return callMicrosoftTranslatorTTS(ctx, ssml, outputFormat, false)
}

func (microsoftTranslatorProvider) ListVoices(ctx context.Context) ([]Voice, error) {
	return callMicrosoftVoiceListAPI(ctx)
}

// openSynthesisStream executes the upstream HTTP request for provider and returns
// an open 200 OK response whose body must be closed by the caller.
func openSynthesisStream(ctx context.Context, provider TTSProvider, ssml, outputFormat string) (*http.Response, error) {
	switch p := provider.(type) {
	case microsoftTranslatorProvider:
		return openMicrosoftTranslatorStream(ctx, ssml, outputFormat, false)
	case *azureTTSProvider:
		if !validTTSRegion(p.region) {
			return nil, TTSHTTPError(errors.New("invalid Azure speech region"))
		}
		endpointURL := fmt.Sprintf("https://%s.tts.speech.microsoft.com/cognitiveservices/v1", p.region)
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpointURL, bytes.NewBufferString(ssml))
		if err != nil {
			return nil, TTSHTTPError(err)
		}
		req.Header.Set("Ocp-Apim-Subscription-Key", p.key)
		req.Header.Set("Content-Type", "application/ssml+xml")
		req.Header.Set("X-Microsoft-OutputFormat", outputFormat)
		req.Header.Set("User-Agent", "z-reader")
		return openSynthesisHTTPResponse(req)
	case *customTTSProvider:
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, p.endpoint, bytes.NewBufferString(ssml))
		if err != nil {
			return nil, TTSHTTPError(err)
		}
		req.Header.Set("Content-Type", "application/ssml+xml")
		req.Header.Set("X-Microsoft-OutputFormat", outputFormat)
		if p.apiKey != "" {
			req.Header.Set("Authorization", "Bearer "+p.apiKey)
		}
		return openSynthesisHTTPResponse(req)
	default:
		return nil, errors.New("provider does not support streaming")
	}
}

func openSynthesisHTTPResponse(req *http.Request) (*http.Response, error) {
	resp, err := sharedHTTPClient.Do(req)
	if err != nil {
		return nil, TTSHTTPError(err)
	}
	if resp.StatusCode == http.StatusOK {
		return resp, nil
	}
	drainResponseBody(resp.Body)
	_ = resp.Body.Close()
	return nil, ttsProviderError(resp.StatusCode, resp.Header.Get("Retry-After"), true)
}

func openMicrosoftTranslatorStream(ctx context.Context, ssml, outputFormat string, isRetry bool) (*http.Response, error) {
	cache, err := GetEndpointContext(ctx)
	if err != nil {
		return nil, TTSHTTPError(err)
	}
	if !validTTSRegion(cache.Endpoint) {
		return nil, TTSHTTPError(errors.New("invalid speech provider region"))
	}
	endpointURL := fmt.Sprintf("https://%s.tts.speech.microsoft.com/cognitiveservices/v1", cache.Endpoint)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpointURL, bytes.NewBufferString(ssml))
	if err != nil {
		return nil, TTSHTTPError(err)
	}
	req.Header.Set("Authorization", cache.Token)
	req.Header.Set("Content-Type", "application/ssml+xml")
	req.Header.Set("User-Agent", "okhttp/4.5.0")
	req.Header.Set("X-Microsoft-OutputFormat", outputFormat)

	resp, err := sharedHTTPClient.Do(req)
	if err != nil {
		return nil, TTSHTTPError(err)
	}
	if resp.StatusCode == http.StatusOK {
		return resp, nil
	}
	drainResponseBody(resp.Body)
	retryAfter := resp.Header.Get("Retry-After")
	status := resp.StatusCode
	_ = resp.Body.Close()
	if !isRetry && (status == http.StatusUnauthorized || status == http.StatusForbidden) {
		endpointCache.mutex.Lock()
		if endpointCache.data == cache {
			endpointCache.data = nil
		}
		endpointCache.mutex.Unlock()
		return openMicrosoftTranslatorStream(ctx, ssml, outputFormat, true)
	}
	return nil, ttsProviderError(status, retryAfter, true)
}

func callMicrosoftTranslatorTTS(ctx context.Context, ssml, outputFormat string, isRetry bool) ([]byte, error) {
	cache, err := GetEndpointContext(ctx)
	if err != nil {
		return nil, TTSHTTPError(err)
	}

	if !validTTSRegion(cache.Endpoint) {
		return nil, TTSHTTPError(errors.New("invalid speech provider region"))
	}
	endpointURL := fmt.Sprintf("https://%s.tts.speech.microsoft.com/cognitiveservices/v1", cache.Endpoint)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpointURL, bytes.NewBufferString(ssml))
	if err != nil {
		return nil, TTSHTTPError(err)
	}
	req.Header.Set("Authorization", cache.Token)
	req.Header.Set("Content-Type", "application/ssml+xml")
	req.Header.Set("User-Agent", "okhttp/4.5.0")
	req.Header.Set("X-Microsoft-OutputFormat", outputFormat)

	resp, err := sharedHTTPClient.Do(req)
	if err != nil {
		return nil, TTSHTTPError(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusOK {
		return readTTSAudioResponse(resp, outputFormat)
	}
	drainResponseBody(resp.Body)
	if !isRetry && (resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden) {
		// Invalidate only the rejected credentials, preserving a refresh another call completed.
		endpointCache.mutex.Lock()
		if endpointCache.data == cache {
			endpointCache.data = nil
		}
		endpointCache.mutex.Unlock()
		resp.Body.Close()
		return callMicrosoftTranslatorTTS(ctx, ssml, outputFormat, true)
	}
	return nil, ttsProviderError(resp.StatusCode, resp.Header.Get("Retry-After"), true)
}

type azureTTSProvider struct {
	key    string
	region string
}

var ttsRegionPattern = regexp.MustCompile(`(?i)^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$`)

func validTTSRegion(region string) bool {
	return ttsRegionPattern.MatchString(region)
}

func (p *azureTTSProvider) Name() string {
	return "azure:" + p.region
}

func (p *azureTTSProvider) Synthesize(ctx context.Context, ssml, outputFormat string) ([]byte, error) {
	if !validTTSRegion(p.region) {
		return nil, TTSHTTPError(errors.New("invalid Azure speech region"))
	}
	endpointURL := fmt.Sprintf("https://%s.tts.speech.microsoft.com/cognitiveservices/v1", p.region)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpointURL, bytes.NewBufferString(ssml))
	if err != nil {
		return nil, TTSHTTPError(err)
	}
	req.Header.Set("Ocp-Apim-Subscription-Key", p.key)
	req.Header.Set("Content-Type", "application/ssml+xml")
	req.Header.Set("X-Microsoft-OutputFormat", outputFormat)
	req.Header.Set("User-Agent", "z-reader")

	return doSynthesisRequest(req)
}

func (p *azureTTSProvider) ListVoices(ctx context.Context) ([]Voice, error) {
	if !validTTSRegion(p.region) {
		return nil, TTSHTTPError(errors.New("invalid Azure speech region"))
	}
	endpointURL := fmt.Sprintf("https://%s.tts.speech.microsoft.com/cognitiveservices/voices/list", p.region)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpointURL, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Ocp-Apim-Subscription-Key", p.key)
	req.Header.Set("Accept", "application/json")

	return doVoiceListRequest(req)
}

type customTTSProvider struct {
	endpoint       string
	apiKey         string
	voicesEndpoint string
}

func (p *customTTSProvider) Name() string {
	return "custom:" + p.endpoint
}

func (p *customTTSProvider) Synthesize(ctx context.Context, ssml, outputFormat string) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, p.endpoint, bytes.NewBufferString(ssml))
	if err != nil {
		return nil, TTSHTTPError(err)
	}
	req.Header.Set("Content-Type", "application/ssml+xml")
	req.Header.Set("X-Microsoft-OutputFormat", outputFormat)
	if p.apiKey != "" {
		req.Header.Set("Authorization", "Bearer "+p.apiKey)
	}

	return doSynthesisRequest(req)
}

func (p *customTTSProvider) ListVoices(ctx context.Context) ([]Voice, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if p.voicesEndpoint == "" {
		return cloneVoices(fallbackVoices), nil
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, p.voicesEndpoint, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/json")
	if p.apiKey != "" {
		req.Header.Set("Authorization", "Bearer "+p.apiKey)
	}
	return doVoiceListRequest(req)
}

func doSynthesisRequest(req *http.Request) ([]byte, error) {
	resp, err := sharedHTTPClient.Do(req)
	if err != nil {
		return nil, TTSHTTPError(err)
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusOK {
		return readTTSAudioResponse(resp, req.Header.Get("X-Microsoft-OutputFormat"))
	}
	drainResponseBody(resp.Body)
	return nil, ttsProviderError(resp.StatusCode, resp.Header.Get("Retry-After"), true)
}
