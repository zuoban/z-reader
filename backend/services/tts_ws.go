package services

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha1"
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	wsGUID                    = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
	wsMaxFrameBytes           = 4 * 1024 * 1024
	wsMaxIdleAge              = 45 * time.Second
	wsMaxIdleConns            = 4
	wsConnectTimeout          = 10 * time.Second
	wsWriteTimeout            = 5 * time.Second
	wsPooledFirstFrameTimeout = 4 * time.Second
	wsFreshFirstFrameTimeout  = 15 * time.Second
	wsInterFrameTimeout       = 15 * time.Second
	wsCircuitCooldown         = 2 * time.Minute
	wsOpContinuation          = 0x0
	wsOpText                  = 0x1
	wsOpBinary                = 0x2
	wsOpClose                 = 0x8
	wsOpPing                  = 0x9
	wsOpPong                  = 0xA
)

var (
	errWSFallback = errors.New("websocket unavailable; fallback to REST")

	wsTLSSessionCache = tls.NewLRUClientSessionCache(16)

	// Overridable only by tests; production dials TLS directly when sharedHTTPClient uses *http.Transport.
	ttsWSDialOverride        func(ctx context.Context, addr, host string) (net.Conn, error)
	ttsWSForceEnable         bool
	ttsWSCircuitRecordInTest bool
	ttsWSConnectTimeout      = wsConnectTimeout
)

type wsConn struct {
	conn     net.Conn
	br       *bufio.Reader
	poolKey  string
	lastUsed time.Time
	closed   bool
}

func (c *wsConn) close() {
	if c.closed {
		return
	}
	c.closed = true
	_ = c.conn.Close()
}

var wsPool struct {
	mu    sync.Mutex
	conns map[string][]*wsConn
}

var (
	wsWarmInFlight        atomic.Bool
	wsCircuitOpenUntil    atomic.Int64
	wsConsecutiveFailures atomic.Int32
)

func recordWSDialFailure() {
	if (ttsWSDialOverride != nil || ttsWSForceEnable) && !ttsWSCircuitRecordInTest {
		return
	}
	if wsConsecutiveFailures.Add(1) >= 2 {
		wsCircuitOpenUntil.Store(time.Now().Add(wsCircuitCooldown).UnixNano())
	}
}

func recordWSDialSuccess() {
	wsConsecutiveFailures.Store(0)
	wsCircuitOpenUntil.Store(0)
}

// CloseTTSWSIdleConns closes all pooled idle WebSocket connections during graceful shutdown.
func CloseTTSWSIdleConns() {
	wsPool.mu.Lock()
	conns := wsPool.conns
	wsPool.conns = nil
	wsPool.mu.Unlock()
	for _, list := range conns {
		for _, c := range list {
			c.close()
		}
	}
}

func hasIdleWSConn(poolKey string) bool {
	wsPool.mu.Lock()
	defer wsPool.mu.Unlock()
	now := time.Now()
	for _, c := range wsPool.conns[poolKey] {
		if !c.closed && now.Sub(c.lastUsed) < wsMaxIdleAge {
			return true
		}
	}
	return false
}

// warmTTSWSConn establishes and pools one idle WebSocket connection when none is available,
// shifting the full TCP+TLS+Upgrade handshake off the first synthesis request.
func warmTTSWSConn(ctx context.Context, provider TTSProvider) bool {
	if !canUseTTSWebSocket(provider) {
		return false
	}
	region, headers, poolKey, _, err := wsAuthTarget(ctx, provider)
	if err != nil {
		return false
	}
	if hasIdleWSConn(poolKey) {
		return true
	}
	if !wsWarmInFlight.CompareAndSwap(false, true) {
		return true
	}
	defer wsWarmInFlight.Store(false)
	conn, err := dialTTSWS(ctx, region, headers, poolKey)
	if err != nil {
		return false
	}
	putIdleWSConn(conn)
	return true
}

func canUseTTSWebSocket(provider TTSProvider) bool {
	if ttsWSForceEnable || ttsWSDialOverride != nil {
		return true
	}
	if until := wsCircuitOpenUntil.Load(); until > 0 && time.Now().UnixNano() < until {
		return false
	}
	switch provider.(type) {
	case microsoftTranslatorProvider, *azureTTSProvider:
		tr, isStdTransport := sharedHTTPClient.Transport.(*http.Transport)
		if !isStdTransport {
			return false
		}
		if tr.Proxy != nil {
			probeReq := &http.Request{URL: &url.URL{Scheme: "https", Host: "eastasia.tts.speech.microsoft.com"}}
			if proxyURL, err := tr.Proxy(probeReq); err == nil && proxyURL != nil {
				return false
			}
		}
		return true
	default:
		return false
	}
}

func popIdleWSConn(poolKey string) *wsConn {
	wsPool.mu.Lock()
	defer wsPool.mu.Unlock()
	if wsPool.conns == nil {
		return nil
	}
	list := wsPool.conns[poolKey]
	if len(list) == 0 {
		return nil
	}
	now := time.Now()
	for len(list) > 0 {
		c := list[len(list)-1]
		list = list[:len(list)-1]
		if !c.closed && now.Sub(c.lastUsed) < wsMaxIdleAge {
			wsPool.conns[poolKey] = list
			return c
		}
		c.close()
	}
	wsPool.conns[poolKey] = list
	return nil
}

func putIdleWSConn(c *wsConn) {
	if c == nil || c.closed {
		return
	}
	c.lastUsed = time.Now()
	wsPool.mu.Lock()
	if wsPool.conns == nil {
		wsPool.conns = make(map[string][]*wsConn)
	}
	list := wsPool.conns[c.poolKey]
	if len(list) >= wsMaxIdleConns {
		wsPool.mu.Unlock()
		c.close()
		return
	}
	wsPool.conns[c.poolKey] = append(list, c)
	wsPool.mu.Unlock()
}

func newWSHexID() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	return hex.EncodeToString(b[:])
}

func isWSTimeoutError(err error) bool {
	if errors.Is(err, os.ErrDeadlineExceeded) {
		return true
	}
	var netErr net.Error
	return errors.As(err, &netErr) && netErr.Timeout()
}

func callerDialContextErr(ctx context.Context, err error) error {
	if ctxErr := ctx.Err(); ctxErr != nil {
		return ctxErr
	}
	if err == nil || !isWSTimeoutError(err) {
		return nil
	}
	deadline, ok := ctx.Deadline()
	if !ok || time.Now().Before(deadline) {
		return nil
	}
	// A raw connection deadline derived from ctx can fire slightly before Go's
	// context timer publishes context.DeadlineExceeded.
	return context.DeadlineExceeded
}

func dialTTSWS(ctx context.Context, region string, authHeaders http.Header, poolKey string) (*wsConn, error) {
	if !validTTSRegion(region) {
		return nil, TTSHTTPError(errors.New("invalid speech provider region"))
	}
	host := fmt.Sprintf("%s.tts.speech.microsoft.com", region)
	addr := net.JoinHostPort(host, "443")

	connectTimeout := ttsWSConnectTimeout
	if connectTimeout <= 0 {
		connectTimeout = wsConnectTimeout
	}
	internalDeadline := time.Now().Add(connectTimeout)
	dialCtx, cancel := context.WithDeadline(ctx, internalDeadline)
	defer cancel()

	var (
		rawConn net.Conn
		err     error
	)
	if ttsWSDialOverride != nil {
		rawConn, err = ttsWSDialOverride(dialCtx, addr, host)
	} else {
		dialer := &tls.Dialer{
			Config: &tls.Config{
				ServerName:         host,
				MinVersion:         tls.VersionTLS12,
				ClientSessionCache: wsTLSSessionCache,
			},
		}
		rawConn, err = dialer.DialContext(dialCtx, "tcp", addr)
	}
	if err != nil {
		if ctxErr := callerDialContextErr(ctx, err); ctxErr != nil {
			return nil, ctxErr
		}
		recordWSDialFailure()
		return nil, fmt.Errorf("%w: %v", errWSFallback, err)
	}

	stopDialCancel := context.AfterFunc(ctx, func() {
		_ = rawConn.Close()
	})
	defer stopDialCancel()
	if ctxErr := ctx.Err(); ctxErr != nil {
		_ = rawConn.Close()
		return nil, ctxErr
	}

	// Enforce only the internal handshake deadline on rawConn; caller cancellation
	// and caller deadlines close rawConn via stopDialCancel after ctx.Err() is set.
	_ = rawConn.SetDeadline(internalDeadline)
	var keyBytes [16]byte
	_, _ = rand.Read(keyBytes[:])
	wsKey := base64.StdEncoding.EncodeToString(keyBytes[:])

	var reqBuf bytes.Buffer
	fmt.Fprintf(&reqBuf, "GET /cognitiveservices/websocket/v1?X-ConnectionId=%s HTTP/1.1\r\n", newWSHexID())
	fmt.Fprintf(&reqBuf, "Host: %s\r\n", host)
	reqBuf.WriteString("Connection: Upgrade\r\n")
	reqBuf.WriteString("Upgrade: websocket\r\n")
	reqBuf.WriteString("Sec-WebSocket-Version: 13\r\n")
	fmt.Fprintf(&reqBuf, "Sec-WebSocket-Key: %s\r\n", wsKey)
	for k, vals := range authHeaders {
		for _, v := range vals {
			fmt.Fprintf(&reqBuf, "%s: %s\r\n", k, v)
		}
	}
	reqBuf.WriteString("\r\n")

	if _, err := rawConn.Write(reqBuf.Bytes()); err != nil {
		_ = rawConn.Close()
		if ctxErr := callerDialContextErr(ctx, err); ctxErr != nil {
			return nil, ctxErr
		}
		recordWSDialFailure()
		return nil, fmt.Errorf("%w: %v", errWSFallback, err)
	}

	br := bufio.NewReaderSize(rawConn, 16*1024)
	reqDummy, _ := http.NewRequest(http.MethodGet, "https://"+host+"/", nil)
	resp, err := http.ReadResponse(br, reqDummy)
	if err != nil {
		_ = rawConn.Close()
		if ctxErr := callerDialContextErr(ctx, err); ctxErr != nil {
			return nil, ctxErr
		}
		recordWSDialFailure()
		return nil, fmt.Errorf("%w: %v", errWSFallback, err)
	}
	if resp.StatusCode != http.StatusSwitchingProtocols {
		drainResponseBody(resp.Body)
		_ = resp.Body.Close()
		_ = rawConn.Close()
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
			return nil, ttsProviderError(resp.StatusCode, resp.Header.Get("Retry-After"), true)
		}
		recordWSDialFailure()
		return nil, fmt.Errorf("%w: status %d", errWSFallback, resp.StatusCode)
	}

	sum := sha1.Sum([]byte(wsKey + wsGUID))
	wantAccept := base64.StdEncoding.EncodeToString(sum[:])
	if !strings.EqualFold(strings.TrimSpace(resp.Header.Get("Sec-WebSocket-Accept")), wantAccept) {
		_ = rawConn.Close()
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		recordWSDialFailure()
		return nil, fmt.Errorf("%w: invalid accept header", errWSFallback)
	}

	if !stopDialCancel() {
		_ = rawConn.Close()
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		return nil, context.Canceled
	}
	_ = rawConn.SetDeadline(time.Time{})
	recordWSDialSuccess()
	return &wsConn{
		conn:     rawConn,
		br:       br,
		poolKey:  poolKey,
		lastUsed: time.Now(),
	}, nil
}

func encodeWSFrame(opcode byte, payload []byte) ([]byte, error) {
	if len(payload) > wsMaxFrameBytes {
		return nil, errors.New("websocket frame too large")
	}
	var hdr [14]byte
	hdr[0] = 0x80 | opcode
	n := len(payload)
	idx := 2
	switch {
	case n < 126:
		hdr[1] = 0x80 | byte(n)
	case n <= 65535:
		hdr[1] = 0x80 | 126
		binary.BigEndian.PutUint16(hdr[2:4], uint16(n))
		idx = 4
	default:
		hdr[1] = 0x80 | 127
		binary.BigEndian.PutUint64(hdr[2:10], uint64(n))
		idx = 10
	}
	var mask [4]byte
	_, _ = rand.Read(mask[:])
	copy(hdr[idx:idx+4], mask[:])
	idx += 4

	frame := make([]byte, idx+n)
	copy(frame[:idx], hdr[:idx])
	for i := 0; i < n; i++ {
		frame[idx+i] = payload[i] ^ mask[i&3]
	}
	return frame, nil
}

func (c *wsConn) writeFrame(opcode byte, payload []byte) error {
	frame, err := encodeWSFrame(opcode, payload)
	if err != nil {
		return err
	}
	_, err = c.conn.Write(frame)
	return err
}

func (c *wsConn) readMessage() (byte, []byte, error) {
	var msgOpcode byte
	var out []byte
	for {
		var hdr [2]byte
		if _, err := io.ReadFull(c.br, hdr[:]); err != nil {
			return 0, nil, err
		}
		fin := hdr[0]&0x80 != 0
		opcode := hdr[0] & 0x0f
		masked := hdr[1]&0x80 != 0
		length := uint64(hdr[1] & 0x7f)
		switch length {
		case 126:
			var ext [2]byte
			if _, err := io.ReadFull(c.br, ext[:]); err != nil {
				return 0, nil, err
			}
			length = uint64(binary.BigEndian.Uint16(ext[:]))
		case 127:
			var ext [8]byte
			if _, err := io.ReadFull(c.br, ext[:]); err != nil {
				return 0, nil, err
			}
			length = binary.BigEndian.Uint64(ext[:])
		}
		if length > wsMaxFrameBytes || uint64(len(out))+length > wsMaxFrameBytes {
			return 0, nil, errors.New("websocket frame too large")
		}
		var mask [4]byte
		if masked {
			if _, err := io.ReadFull(c.br, mask[:]); err != nil {
				return 0, nil, err
			}
		}
		payload := make([]byte, length)
		if length > 0 {
			if _, err := io.ReadFull(c.br, payload); err != nil {
				return 0, nil, err
			}
		}
		if masked {
			for i := range payload {
				payload[i] ^= mask[i&3]
			}
		}

		// Control frames can arrive interleaved between fragmented data frames.
		if opcode >= wsOpClose {
			if opcode == wsOpPing {
				_ = c.writeFrame(wsOpPong, payload)
				continue
			}
			return opcode, payload, nil
		}
		if opcode != wsOpContinuation {
			msgOpcode = opcode
		}
		if len(out) == 0 {
			out = payload
		} else {
			out = append(out, payload...)
		}
		if fin {
			return msgOpcode, out, nil
		}
	}
}

func sendWSSynthesisMessages(c *wsConn, ssml, outputFormat string) error {
	ts := time.Now().UTC().Format(time.RFC3339Nano)
	cfgPayload, err := json.Marshal(map[string]any{
		"context": map[string]any{
			"synthesis": map[string]any{
				"audio": map[string]any{
					"metadataoptions": map[string]any{
						"sentenceBoundaryEnabled": "true",
						"wordBoundaryEnabled":     "true",
					},
					"outputFormat": outputFormat,
				},
			},
		},
	})
	if err != nil {
		return err
	}
	cfgMsg := fmt.Sprintf(
		"X-Timestamp:%s\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n%s",
		ts, string(cfgPayload),
	)
	ssmlMsg := fmt.Sprintf(
		"X-RequestId:%s\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:%s\r\nPath:ssml\r\n\r\n%s",
		newWSHexID(), ts, ssml,
	)
	f1, err := encodeWSFrame(wsOpText, []byte(cfgMsg))
	if err != nil {
		return err
	}
	f2, err := encodeWSFrame(wsOpText, []byte(ssmlMsg))
	if err != nil {
		return err
	}
	combined := make([]byte, len(f1)+len(f2))
	copy(combined, f1)
	copy(combined[len(f1):], f2)
	_ = c.conn.SetWriteDeadline(time.Now().Add(wsWriteTimeout))
	_, err = c.conn.Write(combined)
	_ = c.conn.SetWriteDeadline(time.Time{})
	return err
}

func parseWSPath(text string) (string, string) {
	hdr, body, _ := strings.Cut(text, "\r\n\r\n")
	for _, line := range strings.Split(hdr, "\r\n") {
		if k, v, ok := strings.Cut(line, ":"); ok && strings.EqualFold(strings.TrimSpace(k), "Path") {
			return strings.TrimSpace(v), body
		}
	}
	return "", body
}

type wsMetadataEnvelope struct {
	Metadata []struct {
		Type string `json:"Type"`
		Data struct {
			Offset   int64 `json:"Offset"`
			Duration int64 `json:"Duration"`
			Text     struct {
				Text string `json:"Text"`
			} `json:"text"`
		} `json:"Data"`
	} `json:"Metadata"`
}

func appendWSBoundaries(dst *TTSBoundaries, body string, onBoundary func(TTSBoundary, bool)) {
	var env wsMetadataEnvelope
	if err := json.Unmarshal([]byte(body), &env); err != nil {
		return
	}
	for _, item := range env.Metadata {
		entry := TTSBoundary{
			OffsetMs: float64(item.Data.Offset) / 10000.0,
			DurMs:    float64(item.Data.Duration) / 10000.0,
			Text:     item.Data.Text.Text,
		}
		switch item.Type {
		case "WordBoundary":
			dst.Words = append(dst.Words, entry)
			if onBoundary != nil {
				onBoundary(entry, false)
			}
		case "SentenceBoundary":
			dst.Sentences = append(dst.Sentences, entry)
			if onBoundary != nil {
				onBoundary(entry, true)
			}
		}
	}
}

func wsAuthTarget(ctx context.Context, provider TTSProvider) (region string, headers http.Header, poolKey string, cacheRef *EndpointCache, err error) {
	headers = make(http.Header)
	switch p := provider.(type) {
	case microsoftTranslatorProvider:
		cache, cacheErr := GetEndpointContext(ctx)
		if cacheErr != nil {
			return "", nil, "", nil, TTSHTTPError(cacheErr)
		}
		headers.Set("Authorization", cache.Token)
		headers.Set("User-Agent", "okhttp/4.5.0")
		return cache.Endpoint, headers, "mt:" + cache.Endpoint, cache, nil
	case *azureTTSProvider:
		headers.Set("Ocp-Apim-Subscription-Key", p.key)
		headers.Set("User-Agent", "z-reader")
		return p.region, headers, "az:" + p.region, nil, nil
	default:
		return "", nil, "", nil, errWSFallback
	}
}

// streamSynthesisWS attempts streaming synthesis over the Speech WebSocket endpoint,
// calling onAudio for each verified audio chunk and returning exact word/sentence boundaries.
// Returns errWSFallback if WebSocket cannot be established and the caller should fall back to REST.
func streamSynthesisWS(
	ctx context.Context,
	provider TTSProvider,
	ssml, outputFormat string,
	onAudio func([]byte) error,
) (*TTSBoundaries, error) {
	return streamSynthesisWSWithCallback(ctx, provider, ssml, outputFormat, onAudio, nil)
}

func streamSynthesisWSWithCallback(
	ctx context.Context,
	provider TTSProvider,
	ssml, outputFormat string,
	onAudio func([]byte) error,
	onBoundary func(TTSBoundary, bool),
) (*TTSBoundaries, error) {
	if !canUseTTSWebSocket(provider) {
		return nil, errWSFallback
	}
	return streamSynthesisWSAttempt(ctx, provider, ssml, outputFormat, onAudio, onBoundary, false, false)
}

func streamSynthesisWSAttempt(
	ctx context.Context,
	provider TTSProvider,
	ssml, outputFormat string,
	onAudio func([]byte) error,
	onBoundary func(TTSBoundary, bool),
	isAuthRetry bool,
	skipPool bool,
) (*TTSBoundaries, error) {
	region, headers, poolKey, cacheRef, err := wsAuthTarget(ctx, provider)
	if err != nil {
		return nil, err
	}

	var usedPooled bool
	var conn *wsConn
	if !skipPool {
		conn = popIdleWSConn(poolKey)
	}
	if conn != nil {
		usedPooled = true
	} else {
		conn, err = dialTTSWS(ctx, region, headers, poolKey)
		if err != nil {
			var ttsErr *TTSError
			if !isAuthRetry && cacheRef != nil && errors.As(err, &ttsErr) && ttsErr.Kind == "authentication" {
				endpointCache.mutex.Lock()
				if endpointCache.data == cacheRef {
					endpointCache.data = nil
				}
				endpointCache.mutex.Unlock()
				return streamSynthesisWSAttempt(ctx, provider, ssml, outputFormat, onAudio, onBoundary, true, true)
			}
			return nil, err
		}
	}

	stopCancel := context.AfterFunc(ctx, func() {
		conn.close()
	})
	defer stopCancel()

	if err := sendWSSynthesisMessages(conn, ssml, outputFormat); err != nil {
		conn.close()
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if usedPooled {
			return streamSynthesisWSAttempt(ctx, provider, ssml, outputFormat, onAudio, onBoundary, isAuthRetry, true)
		}
		return nil, fmt.Errorf("%w: %v", errWSFallback, err)
	}

	type pendingWSBoundary struct {
		entry      TTSBoundary
		isSentence bool
	}
	boundaries := &TTSBoundaries{}
	var pendingBoundaries []pendingWSBoundary
	var sniffBuf []byte
	audioStarted := false
	reusable := false
	emitBoundary := func(entry TTSBoundary, isSentence bool) {
		if onBoundary == nil {
			return
		}
		if !audioStarted {
			pendingBoundaries = append(pendingBoundaries, pendingWSBoundary{entry: entry, isSentence: isSentence})
			return
		}
		onBoundary(entry, isSentence)
	}
	flushPendingBoundaries := func() {
		if onBoundary == nil || len(pendingBoundaries) == 0 {
			return
		}
		for _, item := range pendingBoundaries {
			onBoundary(item.entry, item.isSentence)
		}
		pendingBoundaries = nil
	}
	defer func() {
		if reusable && ctx.Err() == nil {
			_ = conn.conn.SetDeadline(time.Time{})
			putIdleWSConn(conn)
		} else {
			conn.close()
		}
	}()

	isMP3 := strings.EqualFold(outputFormat, "mp3") || strings.HasSuffix(strings.ToLower(outputFormat), "-mp3")
	firstFrame := true
	for {
		readTimeout := wsInterFrameTimeout
		if firstFrame {
			if usedPooled {
				readTimeout = wsPooledFirstFrameTimeout
			} else {
				readTimeout = wsFreshFirstFrameTimeout
			}
		}
		_ = conn.conn.SetReadDeadline(time.Now().Add(readTimeout))
		opcode, payload, readErr := conn.readMessage()
		firstFrame = false
		if readErr != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			if usedPooled && !audioStarted {
				conn.close()
				return streamSynthesisWSAttempt(ctx, provider, ssml, outputFormat, onAudio, onBoundary, isAuthRetry, true)
			}
			if !audioStarted {
				return nil, fmt.Errorf("%w: %v", errWSFallback, readErr)
			}
			return nil, TTSHTTPError(readErr)
		}

		switch opcode {
		case wsOpClose:
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			if !audioStarted {
				if usedPooled {
					conn.close()
					return streamSynthesisWSAttempt(ctx, provider, ssml, outputFormat, onAudio, onBoundary, isAuthRetry, true)
				}
				return nil, errWSFallback
			}
			return nil, TTSHTTPError(errors.New("websocket closed before turn.end"))
		case wsOpText:
			msgPath, body := parseWSPath(string(payload))
			switch msgPath {
			case "audio.metadata":
				appendWSBoundaries(boundaries, body, emitBoundary)
			case "turn.end":
				reusable = true
				if !audioStarted {
					if len(sniffBuf) == 0 {
						return nil, errWSFallback
					}
					if err := validateTTSAudioPrefix(sniffBuf, outputFormat, true); err != nil {
						return nil, err
					}
					flushPendingBoundaries()
					if err := onAudio(sniffBuf); err != nil {
						return nil, err
					}
					audioStarted = true
				}
				return boundaries, nil
			}
		case wsOpBinary:
			if len(payload) < 2 {
				continue
			}
			hdrLen := int(binary.BigEndian.Uint16(payload[:2]))
			if 2+hdrLen > len(payload) {
				continue
			}
			audio := payload[2+hdrLen:]
			if len(audio) == 0 {
				continue
			}
			if !audioStarted {
				sniffBuf = append(sniffBuf, audio...)
				need := 16
				if isMP3 {
					if bytes.HasPrefix(sniffBuf, []byte("ID3")) {
						if len(sniffBuf) < 10 {
							continue
						}
						if (sniffBuf[6]|sniffBuf[7]|sniffBuf[8]|sniffBuf[9])&0x80 != 0 {
							return nil, TTSHTTPError(errors.New("upstream returned invalid ID3 header"))
						}
						tagSize := int(sniffBuf[6])<<21 | int(sniffBuf[7])<<14 | int(sniffBuf[8])<<7 | int(sniffBuf[9])
						need = 10 + tagSize + 4
						if sniffBuf[3] == 4 && sniffBuf[5]&0x10 != 0 {
							need += 10
						}
					} else {
						need = 4
					}
				}
				if len(sniffBuf) < need {
					continue
				}
				if err := validateTTSAudioPrefix(sniffBuf, outputFormat, false); err != nil {
					return nil, err
				}
				flushPendingBoundaries()
				if err := onAudio(sniffBuf); err != nil {
					return nil, err
				}
				sniffBuf = nil
				audioStarted = true
				continue
			}
			if err := onAudio(audio); err != nil {
				return nil, err
			}
		}
	}
}
