package services

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha1"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"sync/atomic"
	"testing"
	"time"
)

func writeServerWSFrame(w io.Writer, opcode byte, fin bool, payload []byte) error {
	var hdr [10]byte
	b0 := opcode
	if fin {
		b0 |= 0x80
	}
	hdr[0] = b0
	n := len(payload)
	idx := 2
	switch {
	case n < 126:
		hdr[1] = byte(n)
	case n <= 65535:
		hdr[1] = 126
		binary.BigEndian.PutUint16(hdr[2:4], uint16(n))
		idx = 4
	default:
		hdr[1] = 127
		binary.BigEndian.PutUint64(hdr[2:10], uint64(n))
		idx = 10
	}
	if _, err := w.Write(hdr[:idx]); err != nil {
		return err
	}
	_, err := w.Write(payload)
	return err
}

func readClientWSFrame(r io.Reader) (byte, []byte, error) {
	var hdr [2]byte
	if _, err := io.ReadFull(r, hdr[:]); err != nil {
		return 0, nil, err
	}
	opcode := hdr[0] & 0x0f
	masked := hdr[1]&0x80 != 0
	length := uint64(hdr[1] & 0x7f)
	if length == 126 {
		var ext [2]byte
		if _, err := io.ReadFull(r, ext[:]); err != nil {
			return 0, nil, err
		}
		length = uint64(binary.BigEndian.Uint16(ext[:]))
	} else if length == 127 {
		var ext [8]byte
		if _, err := io.ReadFull(r, ext[:]); err != nil {
			return 0, nil, err
		}
		length = binary.BigEndian.Uint64(ext[:])
	}
	var mask [4]byte
	if masked {
		if _, err := io.ReadFull(r, mask[:]); err != nil {
			return 0, nil, err
		}
	}
	data := make([]byte, length)
	if length > 0 {
		if _, err := io.ReadFull(r, data); err != nil {
			return 0, nil, err
		}
	}
	if masked {
		for i := range data {
			data[i] ^= mask[i&3]
		}
	}
	return opcode, data, nil
}

func writeBinaryAudioFrame(w io.Writer, audio []byte) error {
	hdr := []byte("Path:audio\r\n")
	payload := make([]byte, 2+len(hdr)+len(audio))
	binary.BigEndian.PutUint16(payload[:2], uint16(len(hdr)))
	copy(payload[2:], hdr)
	copy(payload[2+len(hdr):], audio)
	return writeServerWSFrame(w, wsOpBinary, true, payload)
}

func serveMockSpeechWS(t *testing.T, server net.Conn, turns *atomic.Int32) {
	t.Helper()
	defer server.Close()
	br := bufio.NewReader(server)
	req, err := http.ReadRequest(br)
	if err != nil {
		return
	}
	sum := sha1.Sum([]byte(req.Header.Get("Sec-WebSocket-Key") + wsGUID))
	accept := base64.StdEncoding.EncodeToString(sum[:])
	fmt.Fprintf(server, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n\r\n", accept)

	for {
		op, payload, err := readClientWSFrame(br)
		if err != nil {
			return
		}
		if op == wsOpClose {
			return
		}
		if op != wsOpText {
			continue
		}
		msgPath, _ := parseWSPath(string(payload))
		if msgPath != "ssml" {
			continue
		}
		turn := turns.Add(1)
		// Send a Ping before data to verify Pong response handling.
		_ = writeServerWSFrame(server, wsOpPing, true, []byte("ping"))
		opPong, pongData, err := readClientWSFrame(br)
		if err != nil || opPong != wsOpPong || string(pongData) != "ping" {
			return
		}
		// Send audio.metadata as fragmented text frame.
		meta := "Path:audio.metadata\r\n\r\n" + `{"Metadata":[{"Type":"WordBoundary","Data":{"Offset":500000,"Duration":2000000,"text":{"Text":"你好"}}},{"Type":"SentenceBoundary","Data":{"Offset":500000,"Duration":5000000,"text":{"Text":"你好。"}}}]}`
		_ = writeServerWSFrame(server, wsOpText, false, []byte(meta[:20]))
		_ = writeServerWSFrame(server, wsOpContinuation, true, []byte(meta[20:]))
		// Stream MP3 audio chunks and turn.end.
		_ = writeBinaryAudioFrame(server, []byte(testMP3Frame(byte(turn))))
		_ = writeBinaryAudioFrame(server, []byte(testMP3Frame(byte(turn+10))))
		_ = writeServerWSFrame(server, wsOpText, true, []byte("Path:turn.end\r\n\r\n{}"))
	}
}

func TestTTSWebSocketStreamsCachesBoundariesAndReusesSocket(t *testing.T) {
	var dials, turns atomic.Int32
	prevDial := ttsWSDialOverride
	prevForce := ttsWSForceEnable
	wsPool.mu.Lock()
	wsPool.conns = nil
	wsPool.mu.Unlock()
	ttsWSDialOverride = func(_ context.Context, _, _ string) (net.Conn, error) {
		dials.Add(1)
		client, server := net.Pipe()
		go serveMockSpeechWS(t, server, &turns)
		return client, nil
	}
	ttsWSForceEnable = true
	t.Cleanup(func() {
		ttsWSDialOverride = prevDial
		ttsWSForceEnable = prevForce
		wsPool.mu.Lock()
		for _, list := range wsPool.conns {
			for _, c := range list {
				c.close()
			}
		}
		wsPool.conns = nil
		wsPool.mu.Unlock()
	})

	runtime := installTTSTestRuntime(t, func(*http.Request) (*http.Response, error) {
		return nil, errors.New("REST should not be called when WS succeeds")
	})
	runtime.config.Dir = t.TempDir()
	runtime.config.MaxBytes = 8192

	for i, ssml := range []string{"<speak>ws-one</speak>", "<speak>ws-two</speak>"} {
		res, err := OpenTTSAudioFromSsmlContext(context.Background(), ssml, "audio-24khz-48kbitrate-mono-mp3", false, nil)
		if err != nil {
			t.Fatalf("call %d failed: %v", i, err)
		}
		if !res.HasBoundaries || res.CacheKey == "" {
			t.Fatalf("call %d missing boundary metadata headers: %+v", i, res)
		}
		got, err := io.ReadAll(res.Reader)
		_ = res.Reader.Close()
		if err != nil {
			t.Fatalf("call %d read failed: %v", i, err)
		}
		want := append([]byte(testMP3Frame(byte(i+1))), []byte(testMP3Frame(byte(i+11)))...)
		if !bytes.Equal(got, want) {
			t.Fatalf("call %d audio mismatch", i)
		}
		runtime.waitDiskWrites()

		boundsRaw, ok := ReadTTSBoundariesJSON(res.CacheKey)
		if !ok {
			t.Fatalf("call %d boundaries sidecar missing for key %s", i, res.CacheKey)
		}
		var bounds TTSBoundaries
		if err := json.Unmarshal(boundsRaw, &bounds); err != nil {
			t.Fatalf("invalid boundaries JSON: %v", err)
		}
		if len(bounds.Words) != 1 || bounds.Words[0].OffsetMs != 50 || bounds.Words[0].Text != "你好" {
			t.Fatalf("unexpected word boundaries: %+v", bounds.Words)
		}
		if len(bounds.Sentences) != 1 || bounds.Sentences[0].OffsetMs != 50 {
			t.Fatalf("unexpected sentence boundaries: %+v", bounds.Sentences)
		}
	}

	if dials.Load() != 1 || turns.Load() != 2 {
		t.Fatalf("expected 1 pooled WS dial for 2 turns, got dials=%d turns=%d", dials.Load(), turns.Load())
	}

	// Verify eviction removes the paired .boundaries.json file.
	invalidKey := "../escape"
	if _, ok := ReadTTSBoundariesJSON(invalidKey); ok {
		t.Fatal("invalid cache key must be rejected")
	}
}

func TestTTSWebSocketFallsBackToRESTOnDialError(t *testing.T) {
	prevDial := ttsWSDialOverride
	prevForce := ttsWSForceEnable
	ttsWSDialOverride = func(context.Context, string, string) (net.Conn, error) {
		return nil, errors.New("ws blocked")
	}
	ttsWSForceEnable = true
	t.Cleanup(func() {
		ttsWSDialOverride = prevDial
		ttsWSForceEnable = prevForce
	})

	var restCalls atomic.Int32
	runtime := installTTSTestRuntime(t, func(*http.Request) (*http.Response, error) {
		restCalls.Add(1)
		return ttsResponse(http.StatusOK, testMP3Frame(7)), nil
	})
	runtime.config.Dir = t.TempDir()

	res, err := OpenTTSAudioFromSsmlContext(context.Background(), "<speak>fallback</speak>", "audio-24khz-48kbitrate-mono-mp3", false, nil)
	if err != nil {
		t.Fatalf("expected REST fallback to succeed, got %v", err)
	}
	got, err := io.ReadAll(res.Reader)
	_ = res.Reader.Close()
	if err != nil || !bytes.Equal(got, []byte(testMP3Frame(7))) {
		t.Fatalf("unexpected fallback audio: err=%v len=%d", err, len(got))
	}
	if restCalls.Load() != 1 {
		t.Fatalf("expected 1 REST fallback call, got %d", restCalls.Load())
	}
}

func TestWarmupTTSContextPoolsWebSocketForFirstSynthesis(t *testing.T) {
	var dials, turns atomic.Int32
	prevDial := ttsWSDialOverride
	prevForce := ttsWSForceEnable
	wsPool.mu.Lock()
	wsPool.conns = nil
	wsPool.mu.Unlock()
	ttsWSDialOverride = func(_ context.Context, _, _ string) (net.Conn, error) {
		dials.Add(1)
		client, server := net.Pipe()
		go serveMockSpeechWS(t, server, &turns)
		return client, nil
	}
	ttsWSForceEnable = true
	t.Cleanup(func() {
		ttsWSDialOverride = prevDial
		ttsWSForceEnable = prevForce
		wsPool.mu.Lock()
		for _, list := range wsPool.conns {
			for _, c := range list {
				c.close()
			}
		}
		wsPool.conns = nil
		wsPool.mu.Unlock()
	})

	runtime := installTTSTestRuntime(t, func(*http.Request) (*http.Response, error) {
		return nil, errors.New("REST should not be called")
	})
	runtime.config.Dir = t.TempDir()

	// Calling warmup twice should only dial once.
	WarmupTTSContext(context.Background())
	WarmupTTSContext(context.Background())
	if dials.Load() != 1 {
		t.Fatalf("expected 1 pooled WS dial during warmup, got %d", dials.Load())
	}

	// First synthesis reuses the warmed connection with zero additional dials.
	res, err := OpenTTSAudioFromSsmlContext(context.Background(), "<speak>warm-first</speak>", "audio-24khz-48kbitrate-mono-mp3", false, nil)
	if err != nil {
		t.Fatalf("first synthesis after warmup failed: %v", err)
	}
	_, _ = io.ReadAll(res.Reader)
	_ = res.Reader.Close()
	runtime.waitDiskWrites()
	if dials.Load() != 1 || turns.Load() != 1 {
		t.Fatalf("expected first synthesis to reuse warmed WS socket, got dials=%d turns=%d", dials.Load(), turns.Load())
	}
}

func TestDialTTSWSCircuitBreakerIgnoresCanceledAndAuthErrorsButTripsOn5xxUpgrade(t *testing.T) {
	prevDial := ttsWSDialOverride
	prevForce := ttsWSForceEnable
	prevRecord := ttsWSCircuitRecordInTest
	ttsWSCircuitRecordInTest = true
	recordWSDialSuccess()
	t.Cleanup(func() {
		ttsWSDialOverride = prevDial
		ttsWSForceEnable = prevForce
		ttsWSCircuitRecordInTest = prevRecord
		recordWSDialSuccess()
		CloseTTSWSIdleConns()
	})

	// 1. Caller cancellation during dial must NOT count toward WS circuit breaker.
	ttsWSDialOverride = func(ctx context.Context, _, _ string) (net.Conn, error) {
		return nil, ctx.Err()
	}
	for range 3 {
		canceledCtx, cancel := context.WithCancel(context.Background())
		cancel()
		_, err := dialTTSWS(canceledCtx, "eastasia", http.Header{}, "az:eastasia")
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("expected context.Canceled, got %v", err)
		}
	}
	if got := wsConsecutiveFailures.Load(); got != 0 {
		t.Fatalf("canceled dial should not increment failures, got %d", got)
	}
	if until := wsCircuitOpenUntil.Load(); until != 0 {
		t.Fatalf("canceled dial should not open circuit breaker, got until=%d", until)
	}

	// 2. Caller cancellation during HTTP Upgrade read must NOT count toward WS circuit breaker.
	ttsWSDialOverride = func(context.Context, string, string) (net.Conn, error) {
		client, server := net.Pipe()
		go func() {
			defer server.Close()
			_, _ = http.ReadRequest(bufio.NewReader(server))
			// Keep connection open without responding until client cancels.
			buf := make([]byte, 1)
			_, _ = server.Read(buf)
		}()
		return client, nil
	}
	for range 2 {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
		_, err := dialTTSWS(ctx, "eastasia", http.Header{}, "az:eastasia")
		cancel()
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("expected context.DeadlineExceeded on upgrade cancel, got %v", err)
		}
	}
	if got := wsConsecutiveFailures.Load(); got != 0 {
		t.Fatalf("canceled upgrade should not increment failures, got %d", got)
	}

	// 3. 401 and 403 Upgrade responses are auth errors and must NOT open WS circuit breaker.
	for _, statusResp := range []string{
		"HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n",
		"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n",
	} {
		ttsWSDialOverride = func(context.Context, string, string) (net.Conn, error) {
			client, server := net.Pipe()
			go func() {
				defer server.Close()
				_, _ = http.ReadRequest(bufio.NewReader(server))
				_, _ = fmt.Fprint(server, statusResp)
			}()
			return client, nil
		}
		_, err := dialTTSWS(context.Background(), "eastasia", http.Header{}, "az:eastasia")
		var ttsErr *TTSError
		if !errors.As(err, &ttsErr) || ttsErr.Kind != "authentication" {
			t.Fatalf("expected authentication TTSError, got %v", err)
		}
	}
	if got := wsConsecutiveFailures.Load(); got != 0 || wsCircuitOpenUntil.Load() != 0 {
		t.Fatalf("401/403 should not trip WS circuit breaker: failures=%d until=%d",
			wsConsecutiveFailures.Load(), wsCircuitOpenUntil.Load())
	}

	// 4. Two consecutive 503 Upgrade failures MUST trip the WS circuit breaker.
	ttsWSDialOverride = func(context.Context, string, string) (net.Conn, error) {
		client, server := net.Pipe()
		go func() {
			defer server.Close()
			_, _ = http.ReadRequest(bufio.NewReader(server))
			_, _ = fmt.Fprint(server, "HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n")
		}()
		return client, nil
	}
	for range 2 {
		_, err := dialTTSWS(context.Background(), "eastasia", http.Header{}, "az:eastasia")
		if !errors.Is(err, errWSFallback) {
			t.Fatalf("expected errWSFallback on 503 upgrade, got %v", err)
		}
	}
	if got := wsConsecutiveFailures.Load(); got < 2 {
		t.Fatalf("expected >=2 consecutive failures on 503 upgrades, got %d", got)
	}
	if until := wsCircuitOpenUntil.Load(); until <= time.Now().UnixNano() {
		t.Fatalf("expected circuit breaker to be open after 503 upgrades, got until=%d", until)
	}
	ttsWSDialOverride = nil
	ttsWSForceEnable = false
	if canUseTTSWebSocket(&azureTTSProvider{key: "k", region: "eastasia"}) {
		t.Fatal("expected canUseTTSWebSocket to return false while circuit breaker is open")
	}
}

func TestDialTTSWSCircuitBreakerTripsOnInternalTimeoutAndHandlesRawDeadlineRace(t *testing.T) {
	prevDial := ttsWSDialOverride
	prevForce := ttsWSForceEnable
	prevRecord := ttsWSCircuitRecordInTest
	prevTimeout := ttsWSConnectTimeout
	ttsWSCircuitRecordInTest = true
	recordWSDialSuccess()
	t.Cleanup(func() {
		ttsWSDialOverride = prevDial
		ttsWSForceEnable = prevForce
		ttsWSCircuitRecordInTest = prevRecord
		ttsWSConnectTimeout = prevTimeout
		recordWSDialSuccess()
		CloseTTSWSIdleConns()
	})

	// 1. Raw conn deadline derived from caller ctx expiring before ctx.Err() is scheduled
	// must still return context.DeadlineExceeded and must NOT count toward the circuit breaker.
	ttsWSConnectTimeout = 5 * time.Second
	ttsWSDialOverride = func(dialCtx context.Context, _, _ string) (net.Conn, error) {
		client, server := net.Pipe()
		defer server.Close()
		if d, ok := dialCtx.Deadline(); ok {
			_ = client.SetDeadline(d)
		}
		var b [1]byte
		_, err := client.Read(b[:])
		_ = client.Close()
		return nil, err
	}
	for range 3 {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Millisecond)
		_, err := dialTTSWS(ctx, "eastasia", http.Header{}, "az:eastasia")
		cancel()
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("expected context.DeadlineExceeded on raw conn deadline race, got %v", err)
		}
	}
	if got := wsConsecutiveFailures.Load(); got != 0 || wsCircuitOpenUntil.Load() != 0 {
		t.Fatalf("caller deadline race should not trip circuit breaker: failures=%d until=%d",
			wsConsecutiveFailures.Load(), wsCircuitOpenUntil.Load())
	}

	// 2. Internal handshake timeouts (without caller cancellation/deadline expiry) MUST
	// fall back and trip the circuit breaker rather than being misclassified as cancellation.
	ttsWSConnectTimeout = 25 * time.Millisecond
	ttsWSDialOverride = func(context.Context, string, string) (net.Conn, error) {
		client, server := net.Pipe()
		go func() {
			defer server.Close()
			_, _ = http.ReadRequest(bufio.NewReader(server))
			buf := make([]byte, 1)
			_, _ = server.Read(buf)
		}()
		return client, nil
	}
	// First attempt: no caller deadline.
	_, err := dialTTSWS(context.Background(), "eastasia", http.Header{}, "az:eastasia")
	if !errors.Is(err, errWSFallback) {
		t.Fatalf("expected errWSFallback on internal timeout without caller deadline, got %v", err)
	}
	// Second attempt: caller deadline is much longer than internal connect timeout.
	longCtx, longCancel := context.WithTimeout(context.Background(), 5*time.Second)
	_, err = dialTTSWS(longCtx, "eastasia", http.Header{}, "az:eastasia")
	longCancel()
	if !errors.Is(err, errWSFallback) {
		t.Fatalf("expected errWSFallback on internal timeout with longer caller deadline, got %v", err)
	}
	if got := wsConsecutiveFailures.Load(); got < 2 {
		t.Fatalf("expected >=2 consecutive failures on internal timeouts, got %d", got)
	}
	if until := wsCircuitOpenUntil.Load(); until <= time.Now().UnixNano() {
		t.Fatalf("expected circuit breaker to open after internal timeouts, got until=%d", until)
	}
}

func TestTTSWebSocketPooledRetryBeforeAudioDoesNotDuplicateLiveBoundaries(t *testing.T) {
	prevDial := ttsWSDialOverride
	prevForce := ttsWSForceEnable
	ttsWSForceEnable = true
	CloseTTSWSIdleConns()
	t.Cleanup(func() {
		ttsWSDialOverride = prevDial
		ttsWSForceEnable = prevForce
		CloseTTSWSIdleConns()
	})

	metaInitial := "Path:audio.metadata\r\n\r\n" +
		`{"Metadata":[{"Type":"WordBoundary","Data":{"Offset":100000,"Duration":200000,"text":{"Text":"你好"}}},{"Type":"SentenceBoundary","Data":{"Offset":100000,"Duration":500000,"text":{"Text":"你好。"}}}]}`
	metaSecond := "Path:audio.metadata\r\n\r\n" +
		`{"Metadata":[{"Type":"WordBoundary","Data":{"Offset":600000,"Duration":200000,"text":{"Text":"世界"}}}]}`

	for _, tc := range []struct {
		name      string
		sendClose bool
	}{
		{name: "disconnect-eof", sendClose: false},
		{name: "ws-close-frame", sendClose: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			CloseTTSWSIdleConns()

			// Prepare a pooled connection that sends metadata before failing prior to any audio frame.
			var pooledUsed, freshDials atomic.Int32
			pooledClient, pooledServer := net.Pipe()
			go func() {
				defer pooledServer.Close()
				br := bufio.NewReader(pooledServer)
				if _, _, err := readClientWSFrame(br); err != nil { // speech.config
					return
				}
				if _, _, err := readClientWSFrame(br); err != nil { // ssml
					return
				}
				pooledUsed.Add(1)
				_ = writeServerWSFrame(pooledServer, wsOpText, true, []byte(metaInitial))
				if tc.sendClose {
					_ = writeServerWSFrame(pooledServer, wsOpClose, true, nil)
				}
			}()
			putIdleWSConn(&wsConn{
				conn:     pooledClient,
				br:       bufio.NewReader(pooledClient),
				poolKey:  "mt:test",
				lastUsed: time.Now(),
			})

			releaseSecond := make(chan struct{})
			ttsWSDialOverride = func(context.Context, string, string) (net.Conn, error) {
				freshDials.Add(1)
				client, server := net.Pipe()
				go func() {
					defer server.Close()
					br := bufio.NewReader(server)
					req, err := http.ReadRequest(br)
					if err != nil {
						return
					}
					sum := sha1.Sum([]byte(req.Header.Get("Sec-WebSocket-Key") + wsGUID))
					accept := base64.StdEncoding.EncodeToString(sum[:])
					_, _ = fmt.Fprintf(server, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n\r\n", accept)
					_, _, _ = readClientWSFrame(br)
					_, _, _ = readClientWSFrame(br)
					_ = writeServerWSFrame(server, wsOpText, true, []byte(metaInitial))
					_ = writeBinaryAudioFrame(server, []byte(testMP3Frame(1)))
					<-releaseSecond
					_ = writeServerWSFrame(server, wsOpText, true, []byte(metaSecond))
					_ = writeBinaryAudioFrame(server, []byte(testMP3Frame(2)))
					_ = writeServerWSFrame(server, wsOpText, true, []byte("Path:turn.end\r\n\r\n{}"))
				}()
				return client, nil
			}

			runtime := installTTSTestRuntime(t, func(*http.Request) (*http.Response, error) {
				return nil, errors.New("REST fallback must not run")
			})
			runtime.config.Dir = t.TempDir()
			runtime.config.MaxBytes = 8192

			res, err := OpenTTSAudioFromSsmlContext(
				context.Background(),
				"<speak>retry-bounds-"+tc.name+"</speak>",
				"audio-24khz-48kbitrate-mono-mp3",
				false,
				nil,
			)
			if err != nil {
				t.Fatalf("OpenTTSAudioFromSsmlContext failed: %v", err)
			}

			// Inspect in-flight live boundaries right after first audio frame arrived.
			liveRaw, inFlight, ok := ReadTTSBoundariesJSONState(res.CacheKey)
			if !ok || !inFlight {
				t.Fatalf("expected live in-flight boundaries, got ok=%v inFlight=%v", ok, inFlight)
			}
			var liveBounds TTSBoundaries
			if err := json.Unmarshal(liveRaw, &liveBounds); err != nil {
				t.Fatalf("invalid live boundaries JSON: %v", err)
			}
			if len(liveBounds.Words) != 1 || liveBounds.Words[0].Text != "你好" {
				t.Fatalf("expected 1 non-duplicate live word boundary, got %+v", liveBounds.Words)
			}
			if len(liveBounds.Sentences) != 1 || liveBounds.Sentences[0].Text != "你好。" {
				t.Fatalf("expected 1 non-duplicate live sentence boundary, got %+v", liveBounds.Sentences)
			}

			close(releaseSecond)
			gotAudio, err := io.ReadAll(res.Reader)
			_ = res.Reader.Close()
			if err != nil {
				t.Fatalf("reading stream failed: %v", err)
			}
			wantAudio := append([]byte(testMP3Frame(1)), []byte(testMP3Frame(2))...)
			if !bytes.Equal(gotAudio, wantAudio) {
				t.Fatalf("audio mismatch: got %d bytes, want %d bytes", len(gotAudio), len(wantAudio))
			}
			runtime.waitDiskWrites()

			finalRaw, finalInFlight, finalOK := ReadTTSBoundariesJSONState(res.CacheKey)
			if !finalOK || finalInFlight {
				t.Fatalf("expected finalized boundaries on disk, got ok=%v inFlight=%v", finalOK, finalInFlight)
			}
			var finalBounds TTSBoundaries
			if err := json.Unmarshal(finalRaw, &finalBounds); err != nil {
				t.Fatalf("invalid final boundaries JSON: %v", err)
			}
			if len(finalBounds.Words) != 2 || finalBounds.Words[0].Text != "你好" || finalBounds.Words[1].Text != "世界" {
				t.Fatalf("unexpected final word boundaries: %+v", finalBounds.Words)
			}
			if len(finalBounds.Sentences) != 1 || finalBounds.Sentences[0].Text != "你好。" {
				t.Fatalf("unexpected final sentence boundaries: %+v", finalBounds.Sentences)
			}
			if pooledUsed.Load() != 1 || freshDials.Load() != 1 {
				t.Fatalf("expected 1 pooled attempt followed by 1 fresh retry dial, got pooled=%d fresh=%d",
					pooledUsed.Load(), freshDials.Load())
			}
		})
	}
}
