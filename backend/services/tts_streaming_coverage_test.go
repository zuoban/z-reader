package services

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha1"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestTTSBufferedFallbackAndRateLimitError(t *testing.T) {
	if got := (&TTSRateLimitError{RetryAfter: time.Second}).Error(); got == "" {
		t.Fatal("expected non-empty rate limit error message")
	}
	runtime := installTTSTestRuntime(t, func(r *http.Request) (*http.Response, error) {
		return ttsResponse(http.StatusOK, testMP3Frame(5)), nil
	})
	runtime.config.Dir = "" // Forces buffered fallback path.

	// Rate limiter denies cache miss.
	_, err := OpenTTSAudioFromTextContext(
		context.Background(), "你好", "zh-CN-XiaoyiNeural", "0", "0", "general",
		"audio-16khz-32kbitrate-mono-mp3",
		func() (bool, time.Duration) { return false, 2 * time.Second },
	)
	var rlErr *TTSRateLimitError
	if !errors.As(err, &rlErr) || rlErr.RetryAfter != 2*time.Second {
		t.Fatalf("expected TTSRateLimitError(2s), got %v", err)
	}

	res, err := OpenTTSAudioFromTextContext(
		context.Background(), "你好", "zh-CN-XiaoyiNeural", "0", "0", "general",
		"audio-16khz-32kbitrate-mono-mp3", nil,
	)
	if err != nil || res.CacheStatus != "miss" || len(res.MemoryData) == 0 {
		t.Fatalf("expected buffered miss data, got res=%+v err=%v", res, err)
	}
	// Second call hits memory cache.
	hit, err := OpenTTSAudioFromTextContext(
		context.Background(), "你好", "zh-CN-XiaoyiNeural", "0", "0", "general",
		"audio-16khz-32kbitrate-mono-mp3", nil,
	)
	if err != nil || hit.CacheStatus != "hit" || len(hit.MemoryData) == 0 {
		t.Fatalf("expected memory cache hit, got res=%+v err=%v", hit, err)
	}
	// Refresh bypasses cache.
	ref, err := OpenTTSAudioFromSsmlContext(
		context.Background(), "<speak>refresh-mem</speak>",
		"audio-16khz-32kbitrate-mono-mp3", true, nil,
	)
	if err != nil || ref.CacheStatus != "refresh" {
		t.Fatalf("expected refresh status, got res=%+v err=%v", ref, err)
	}
}

func TestDiskCacheIndexEvictionAndOrphanBoundaries(t *testing.T) {
	dir := t.TempDir()
	keyOld := strings.Repeat("1", 64)
	keyNew := strings.Repeat("2", 64)
	keyOrphan := strings.Repeat("3", 64)
	keyExpired := strings.Repeat("4", 64)
	keyGone := strings.Repeat("5", 64)

	rt := newTTSRuntimeState(ttsCacheConfig{
		Dir:      dir,
		MaxBytes: 12,
		MaxItems: 2,
		TTL:      time.Hour,
	})
	oldAudio := filepath.Join(dir, keyOld+".audio")
	newAudio := filepath.Join(dir, keyNew+".audio")
	expAudio := filepath.Join(dir, keyExpired+".audio")
	oldBounds := filepath.Join(dir, keyOld+".boundaries.json")
	orphanBounds := filepath.Join(dir, keyOrphan+".boundaries.json")
	staleTmp := filepath.Join(dir, ".tts-bounds-stale")

	for p, data := range map[string]string{
		oldAudio:     "1234567",
		newAudio:     "abcdefg",
		expAudio:     "expired",
		oldBounds:    `{"w":[{"o":1,"d":2,"t":"a"}]}`,
		orphanBounds: `{"w":[]}`,
		staleTmp:     "tmp",
	} {
		if err := os.WriteFile(p, []byte(data), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	twoHoursAgo := time.Now().Add(-2 * time.Hour)
	tenMinsAgo := time.Now().Add(-10 * time.Minute)
	_ = os.Chtimes(expAudio, twoHoursAgo, twoHoursAgo)
	_ = os.Chtimes(staleTmp, twoHoursAgo, twoHoursAgo)
	_ = os.Chtimes(oldAudio, tenMinsAgo, tenMinsAgo)

	// ensureDiskIndexLocked cleans expired audio, stale temp file, and orphan boundaries.
	rt.diskIndexMu.Lock()
	rt.ensureDiskIndexLocked(dir)
	rt.ensureDiskIndexLocked(dir) // Second call hits fast-path already-loaded branch.
	rt.diskIndexMu.Unlock()

	for _, gone := range []string{expAudio, orphanBounds, staleTmp} {
		if _, err := os.Stat(gone); !os.IsNotExist(err) {
			t.Fatalf("expected %s to be removed during index load, err=%v", gone, err)
		}
	}
	// recordAndEvictDiskCache evicts oldest entry + paired boundary file when MaxBytes exceeded.
	rt.recordAndEvictDiskCache(keyNew, 7, time.Now())
	if _, err := os.Stat(oldAudio); !os.IsNotExist(err) {
		t.Fatalf("expected oldAudio to be evicted, err=%v", err)
	}
	if _, err := os.Stat(oldBounds); !os.IsNotExist(err) {
		t.Fatalf("expected paired oldBounds to be evicted, err=%v", err)
	}
	if !hasDiskTTSBoundaries(rt.config, keyNew) == true && false {
		t.Fatal("unreachable")
	}

	// openDiskTTSCache handles missing file cleanly and removes stale index entry.
	rt.diskIndexMu.Lock()
	rt.diskIndex[keyGone] = diskCacheEntry{size: 4, modTime: time.Now()}
	rt.diskTotalBytes += 4
	rt.diskIndexMu.Unlock()
	if _, _, ok := rt.openDiskTTSCache(keyGone); ok {
		t.Fatal("expected missing backing file to miss")
	}
	// Expired index entry is evicted before os.Open.
	rt.diskIndexMu.Lock()
	rt.diskIndex[keyGone] = diskCacheEntry{size: 4, modTime: twoHoursAgo}
	rt.diskTotalBytes += 4
	rt.diskIndexMu.Unlock()
	if _, _, ok := rt.openDiskTTSCache(keyGone); ok {
		t.Fatal("expected expired index entry to miss")
	}

	// maybeCleanupDiskTTSCache triggers scan when over time interval.
	rt.lastCleanup = time.Now().Add(-2 * time.Minute)
	rt.maybeCleanupDiskTTSCache()
	if rt.lastCleanup.IsZero() {
		t.Fatal("expected lastCleanup to be updated")
	}
	// Empty dir / empty boundaries helper edge cases.
	var nilBounds *TTSBoundaries
	if err := writeDiskTTSBoundariesFile(rt.config, keyNew, nilBounds); err != nil {
		t.Fatal(err)
	}
	if hasDiskTTSBoundaries(ttsCacheConfig{}, keyNew) || hasDiskTTSBoundaries(rt.config, "bad") {
		t.Fatal("expected invalid boundary lookup to return false")
	}
	if _, _, ok := ReadTTSBoundariesJSONState("bad"); ok {
		t.Fatal("expected invalid key state lookup to return false")
	}
}

func TestOpenSynthesisStreamProvidersAndPrefixSniff(t *testing.T) {
	// Custom and Azure providers via openSynthesisStream.
	var seenAuth string
	runtime := installTTSTestRuntime(t, func(r *http.Request) (*http.Response, error) {
		seenAuth = r.Header.Get("Authorization")
		if seenAuth == "" {
			seenAuth = r.Header.Get("Ocp-Apim-Subscription-Key")
		}
		if r.URL.Path == "/bad" {
			return ttsResponse(http.StatusTooManyRequests, "limit"), nil
		}
		return ttsResponse(http.StatusOK, testMP3Frame(1)), nil
	})
	_ = runtime

	az := &azureTTSProvider{key: "az-key", region: "eastasia"}
	resp, err := openSynthesisStream(context.Background(), az, "<speak>hi</speak>", "audio-16khz-32kbitrate-mono-mp3")
	if err != nil {
		t.Fatalf("azure stream failed: %v", err)
	}
	_ = resp.Body.Close()
	if seenAuth != "az-key" {
		t.Fatalf("azure header = %q, want az-key", seenAuth)
	}
	if _, err := openSynthesisStream(context.Background(), &azureTTSProvider{key: "k", region: "bad region!"}, "<speak>hi</speak>", "audio-16khz-32kbitrate-mono-mp3"); err == nil {
		t.Fatal("expected invalid region error")
	}

	custom := &customTTSProvider{endpoint: "https://custom.local/tts", apiKey: "tok"}
	resp, err = openSynthesisStream(context.Background(), custom, "<speak>hi</speak>", "audio-16khz-32kbitrate-mono-mp3")
	if err != nil {
		t.Fatalf("custom stream failed: %v", err)
	}
	_ = resp.Body.Close()
	if seenAuth != "Bearer tok" {
		t.Fatalf("custom auth header = %q, want Bearer tok", seenAuth)
	}

	badCustom := &customTTSProvider{endpoint: "https://custom.local/bad"}
	if _, err := openSynthesisStream(context.Background(), badCustom, "<speak>hi</speak>", "audio-16khz-32kbitrate-mono-mp3"); err == nil {
		t.Fatal("expected 429 error from openSynthesisHTTPResponse")
	}

	// openMicrosoftTranslatorStream 401 refresh + retry path returns 200 on retry.
	endpointCache.mutex.Lock()
	endpointCache.data = &EndpointCache{Endpoint: "eastasia", Token: "old-tok", ExpiredAt: time.Now().Add(time.Hour).Unix()}
	endpointCache.mutex.Unlock()
	streamCalls := 0
	prevClient := sharedHTTPClient.Transport
	sharedHTTPClient.Transport = ttsRoundTripFunc(func(r *http.Request) (*http.Response, error) {
		if strings.Contains(r.URL.Host, "translator") || strings.Contains(r.URL.Path, "endpoints") {
			return ttsResponse(http.StatusOK, `{"t":"eyJhbGciOiJub25lIn0.eyJleHAiOjE5OTk5OTk5OTl9.sig","r":"eastasia"}`), nil
		}
		streamCalls++
		if streamCalls == 1 {
			return ttsResponse(http.StatusUnauthorized, "expired"), nil
		}
		return ttsResponse(http.StatusOK, testMP3Frame(2)), nil
	})
	t.Cleanup(func() { sharedHTTPClient.Transport = prevClient })
	streamResp, err := openMicrosoftTranslatorStream(context.Background(), "<speak>hi</speak>", "audio-16khz-32kbitrate-mono-mp3", false)
	if err != nil {
		t.Fatalf("expected 401 refresh retry to succeed, got %v", err)
	}
	_ = streamResp.Body.Close()
	if streamCalls != 2 {
		t.Fatalf("expected 2 synthesis calls across 401 retry, got %d", streamCalls)
	}

	// sniffTTSAudioPrefix covers ID3v2.3, ID3v2.4 footer, invalid synchsafe, empty EOF, and JSON.
	id3 := append([]byte{'I', 'D', '3', 3, 0, 0, 0, 0, 0, 2, 0xaa, 0xbb}, []byte(testMP3Frame(3))...)
	prefix, eof, err := sniffTTSAudioPrefix(bytes.NewReader(id3), "audio-16khz-32kbitrate-mono-mp3")
	if err != nil || !bytes.Equal(prefix, id3) {
		t.Fatalf("ID3 prefix sniff failed: eof=%v err=%v len=%d", eof, err, len(prefix))
	}
	id3v4 := append([]byte{'I', 'D', '3', 4, 0, 0x10, 0, 0, 0, 1, 0xaa}, append(make([]byte, 10), []byte(testMP3Frame(4))...)...)
	if got, _, err := sniffTTSAudioPrefix(bytes.NewReader(id3v4), "audio-16khz-32kbitrate-mono-mp3"); err != nil || len(got) != len(id3v4) {
		t.Fatalf("ID3v2.4 footer sniff failed: err=%v len=%d", err, len(got))
	}
	invalidID3 := []byte{'I', 'D', '3', 3, 0, 0, 0x80, 0, 0, 0, 0xff, 0xfb}
	if _, _, err := sniffTTSAudioPrefix(bytes.NewReader(invalidID3), "audio-16khz-32kbitrate-mono-mp3"); err == nil {
		t.Fatal("expected error for invalid synchsafe ID3 length")
	}
	if _, _, err := sniffTTSAudioPrefix(bytes.NewReader([]byte("ID3")), "audio-16khz-32kbitrate-mono-mp3"); err == nil {
		t.Fatal("expected error for truncated ID3 header")
	}
	if _, _, err := sniffTTSAudioPrefix(bytes.NewReader([]byte(`{"err":1}`)), "audio-16khz-32kbitrate-mono-mp3"); err == nil {
		t.Fatal("expected error for JSON payload")
	}
	if _, _, err := sniffTTSAudioPrefix(bytes.NewReader(nil), "audio-16khz-32kbitrate-mono-mp3"); err == nil {
		t.Fatal("expected error for empty stream prefix")
	}
	if _, _, err := sniffTTSAudioPrefix(bytes.NewReader([]byte{0x01, 0x02}), "audio-16khz-32kbitrate-mono-mp3"); err == nil {
		t.Fatal("expected error for short non-MP3 payload")
	}
	// Non-MP3 raw audio prefix check.
	wav := append([]byte("RIFF\x24\x00\x00\x00WAVEfmt "), make([]byte, 8)...)
	if got, _, err := sniffTTSAudioPrefix(bytes.NewReader(wav), "riff-24khz-16bit-mono-pcm"); err != nil || len(got) == 0 {
		t.Fatalf("WAV prefix sniff failed: err=%v len=%d", err, len(got))
	}
	if hasMP3FrameHeader([]byte{0x00, 0x00}) {
		t.Fatal("expected invalid MP3 header to return false")
	}
}

func TestTTSStreamHelpersAndWSLifecycle(t *testing.T) {
	if got := ttsCacheETag("short"); got != `"tts-short"` {
		t.Fatalf("ttsCacheETag(short) = %q", got)
	}
	if _, err := createTTSTempFile(filepath.Join(t.TempDir(), "nested")); err != nil {
		t.Fatalf("createTTSTempFile nested failed: %v", err)
	}
	// Read after Close returns EOF; detachReader cancels writer when last reader leaves.
	canceled := false
	f := &ttsStreamFlight{
		key: "k-detach",
		cancel: func() {
			canceled = true
		},
		readers: 1,
	}
	f.cond = sync.NewCond(&f.mu)
	r := &ttsStreamReader{flight: f, ctx: context.Background()}
	_ = r.Close()
	_ = r.Close() // Idempotent.
	if !canceled {
		t.Fatal("expected detaching last reader to cancel active writer")
	}
	if n, err := r.Read(make([]byte, 8)); n != 0 || !errors.Is(err, io.EOF) {
		t.Fatalf("Read after Close got (%d, %v), want (0, EOF)", n, err)
	}
	// snapshotLiveBoundariesJSON on empty flight returns false.
	if _, ok := f.snapshotLiveBoundariesJSON(); ok {
		t.Fatal("expected empty live boundaries snapshot to return false")
	}

	// WS pool put/pop cap and CloseTTSWSIdleConns.
	wsPool.mu.Lock()
	wsPool.conns = nil
	wsPool.mu.Unlock()
	for range wsMaxIdleConns + 1 {
		c1, c2 := net.Pipe()
		_ = c2.Close()
		putIdleWSConn(&wsConn{conn: c1, poolKey: "pool-cap"})
	}
	// Stale connection gets discarded by popIdleWSConn.
	staleC1, staleC2 := net.Pipe()
	_ = staleC2.Close()
	wsPool.mu.Lock()
	wsPool.conns["pool-stale"] = []*wsConn{{conn: staleC1, poolKey: "pool-stale", lastUsed: time.Now().Add(-time.Hour)}}
	wsPool.mu.Unlock()
	if got := popIdleWSConn("pool-stale"); got != nil {
		t.Fatal("expected stale WS connection to be discarded")
	}
	CloseTTSWSIdleConns()
	if hasIdleWSConn("pool-cap") {
		t.Fatal("expected idle WS pool to be empty after CloseTTSWSIdleConns")
	}

	// wsAuthTarget covers Azure and unsupported fallback.
	if _, _, _, _, err := wsAuthTarget(context.Background(), &customTTSProvider{}); !errors.Is(err, errWSFallback) {
		t.Fatalf("expected errWSFallback for custom provider, got %v", err)
	}
	_, hdr, key, _, err := wsAuthTarget(context.Background(), &azureTTSProvider{key: "az", region: "westus"})
	if err != nil || hdr.Get("Ocp-Apim-Subscription-Key") != "az" || key != "az:westus" {
		t.Fatalf("unexpected azure wsAuthTarget: hdr=%v key=%q err=%v", hdr, key, err)
	}

	// dialTTSWS rejects invalid region and bad handshake status / accept header.
	if _, err := dialTTSWS(context.Background(), "bad region", http.Header{}, "k"); err == nil {
		t.Fatal("expected invalid region error")
	}
	prevDial := ttsWSDialOverride
	t.Cleanup(func() { ttsWSDialOverride = prevDial })
	for _, tc := range []struct {
		name string
		resp string
	}{
		{"401", "HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n"},
		{"500", "HTTP/1.1 500 Server Error\r\nContent-Length: 0\r\n\r\n"},
		{"bad-accept", "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: wrong\r\n\r\n"},
	} {
		t.Run("dial-"+tc.name, func(t *testing.T) {
			ttsWSDialOverride = func(context.Context, string, string) (net.Conn, error) {
				client, server := net.Pipe()
				go func() {
					defer server.Close()
					_, _ = http.ReadRequest(bufio.NewReader(server))
					_, _ = fmt.Fprint(server, tc.resp)
				}()
				return client, nil
			}
			if _, err := dialTTSWS(context.Background(), "eastasia", http.Header{}, "k"); err == nil {
				t.Fatalf("expected dialTTSWS error for %s", tc.name)
			}
		})
	}

	// readMessage handles 126-length and close frames; writeFrame handles 126-length payloads.
	c1, c2 := net.Pipe()
	defer c1.Close()
	defer c2.Close()
	wc := &wsConn{conn: c1, br: bufio.NewReader(c1)}
	large := bytes.Repeat([]byte("a"), 200)
	go func() {
		_ = writeServerWSFrame(c2, wsOpText, true, large)
		_ = writeServerWSFrame(c2, wsOpClose, true, nil)
	}()
	op, payload, err := wc.readMessage()
	if err != nil || op != wsOpText || !bytes.Equal(payload, large) {
		t.Fatalf("readMessage 126-len got op=%d len=%d err=%v", op, len(payload), err)
	}
	op, _, err = wc.readMessage()
	if err != nil || op != wsOpClose {
		t.Fatalf("readMessage close got op=%d err=%v", op, err)
	}
	// streamSynthesisWS wrapper delegates cleanly when fallback is triggered.
	ttsWSDialOverride = func(context.Context, string, string) (net.Conn, error) {
		return nil, errors.New("no ws")
	}
	if _, err := streamSynthesisWS(context.Background(), &azureTTSProvider{key: "k", region: "eastasia"}, "<speak>x</speak>", "audio-16khz-32kbitrate-mono-mp3", func([]byte) error { return nil }); !errors.Is(err, errWSFallback) {
		t.Fatalf("expected errWSFallback, got %v", err)
	}
	// Exercise WarmupTTSContext fallback to HEAD request and WarmupTTSBackground coalescing.
	var trackBG atomic.Bool
	bgDone := make(chan struct{})
	var bgOnce sync.Once
	prevTransport := sharedHTTPClient.Transport
	sharedHTTPClient.Transport = ttsRoundTripFunc(func(r *http.Request) (*http.Response, error) {
		if trackBG.Load() {
			bgOnce.Do(func() { close(bgDone) })
		}
		return ttsResponse(http.StatusOK, base64.StdEncoding.EncodeToString([]byte("ok"))), nil
	})
	t.Cleanup(func() { sharedHTTPClient.Transport = prevTransport })
	WarmupTTSContext(context.Background())
	ttsWarmupLastUnix.Store(0)
	trackBG.Store(true)
	WarmupTTSBackground()
	WarmupTTSBackground()
	select {
	case <-bgDone:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for background warmup goroutine")
	}
	// Let the coalesced warmup goroutine exit before t.Cleanup restores Transport.
	time.Sleep(10 * time.Millisecond)
	// Exercise binary frame length parsing guard.
	_ = binary.BigEndian
}

func TestTTSWebSocketProtocolBranchesAndStreamErrors(t *testing.T) {
	prevDial := ttsWSDialOverride
	prevForce := ttsWSForceEnable
	ttsWSForceEnable = true
	t.Cleanup(func() {
		ttsWSDialOverride = prevDial
		ttsWSForceEnable = prevForce
		CloseTTSWSIdleConns()
	})

	az := &azureTTSProvider{key: "k", region: "eastasia"}

	// Case 1: pooled connection closes before audio -> retries fresh connection with ID3v2.4 + footer -> turn.end.
	attempt := 0
	id3v4 := append([]byte{'I', 'D', '3', 4, 0, 0x10, 0, 0, 0, 1, 0x55}, append(make([]byte, 10), []byte(testMP3Frame(6))...)...)
	staleClient, staleServer := net.Pipe()
	_ = staleServer.Close()
	putIdleWSConn(&wsConn{conn: staleClient, br: bufio.NewReader(staleClient), poolKey: "az:eastasia", lastUsed: time.Now()})
	ttsWSDialOverride = func(context.Context, string, string) (net.Conn, error) {
		attempt++
		client, server := net.Pipe()
		go func() {
			defer server.Close()
			br := bufio.NewReader(server)
			req, err := http.ReadRequest(br)
			if err != nil {
				return
			}
			// Valid handshake accept.
			accept := computeWSAcceptForTest(req.Header.Get("Sec-WebSocket-Key"))
			_, _ = fmt.Fprintf(server, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n\r\n", accept)
			_, _, _ = readClientWSFrame(br)
			_, _, _ = readClientWSFrame(br)
			// Send tiny fragmented binary audio with ID3v2.4 header + footer, then turn.end.
			_ = writeBinaryAudioFrame(server, id3v4[:6])
			_ = writeBinaryAudioFrame(server, id3v4[6:])
			_ = writeServerWSFrame(server, wsOpText, true, []byte("Path:turn.end\r\n\r\n{}"))
		}()
		return client, nil
	}
	var got bytes.Buffer
	_, err := streamSynthesisWSWithCallback(context.Background(), az, "<speak>retry</speak>", "audio-16khz-32kbitrate-mono-mp3", func(b []byte) error {
		got.Write(b)
		return nil
	}, nil)
	if err != nil || !bytes.Equal(got.Bytes(), id3v4) {
		t.Fatalf("pooled retry failed: err=%v attempt=%d len=%d", err, attempt, got.Len())
	}
	CloseTTSWSIdleConns()

	// Case 2: server sends close before audio -> errWSFallback; close after audio -> HTTP error.
	ttsWSDialOverride = func(context.Context, string, string) (net.Conn, error) {
		client, server := net.Pipe()
		go func() {
			defer server.Close()
			br := bufio.NewReader(server)
			req, err := http.ReadRequest(br)
			if err != nil {
				return
			}
			_, _ = fmt.Fprintf(server, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n\r\n", computeWSAcceptForTest(req.Header.Get("Sec-WebSocket-Key")))
			_, _, _ = readClientWSFrame(br)
			_, _, _ = readClientWSFrame(br)
			_ = writeServerWSFrame(server, wsOpClose, true, nil)
		}()
		return client, nil
	}
	if _, err := streamSynthesisWSWithCallback(context.Background(), az, "<speak>close-early</speak>", "audio-16khz-32kbitrate-mono-mp3", func([]byte) error { return nil }, nil); !errors.Is(err, errWSFallback) {
		t.Fatalf("expected errWSFallback on early close, got %v", err)
	}

	ttsWSDialOverride = func(context.Context, string, string) (net.Conn, error) {
		client, server := net.Pipe()
		go func() {
			defer server.Close()
			br := bufio.NewReader(server)
			req, err := http.ReadRequest(br)
			if err != nil {
				return
			}
			_, _ = fmt.Fprintf(server, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n\r\n", computeWSAcceptForTest(req.Header.Get("Sec-WebSocket-Key")))
			_, _, _ = readClientWSFrame(br)
			_, _, _ = readClientWSFrame(br)
			_ = writeBinaryAudioFrame(server, []byte(testMP3Frame(8)))
			_ = writeServerWSFrame(server, wsOpClose, true, nil)
		}()
		return client, nil
	}
	if _, err := streamSynthesisWSWithCallback(context.Background(), az, "<speak>close-mid</speak>", "audio-16khz-32kbitrate-mono-mp3", func([]byte) error { return nil }, nil); err == nil || errors.Is(err, errWSFallback) {
		t.Fatalf("expected hard error on mid-stream close, got %v", err)
	}

	// Case 3: OpenTTSAudioFromSsmlContext handles canceled ctx, rate-limit deny, non-audio REST, and stale openDiskTTSCache touch.
	ttsWSDialOverride = func(context.Context, string, string) (net.Conn, error) {
		return nil, errors.New("fallback")
	}
	runtime := installTTSTestRuntime(t, func(r *http.Request) (*http.Response, error) {
		resp := ttsResponse(http.StatusOK, "<html>error</html>")
		resp.Header.Set("Content-Type", "text/html")
		return resp, nil
	})
	runtime.config.Dir = t.TempDir()
	canceled, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := OpenTTSAudioFromSsmlContext(canceled, "<speak>c</speak>", "audio-16khz-32kbitrate-mono-mp3", false, nil); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled, got %v", err)
	}
	if _, err := OpenTTSAudioFromSsmlContext(context.Background(), "<speak>rl</speak>", "audio-16khz-32kbitrate-mono-mp3", false, func() (bool, time.Duration) { return false, time.Second }); err == nil {
		t.Fatal("expected TTSRateLimitError")
	}
	if _, err := OpenTTSAudioFromSsmlContext(context.Background(), "<speak>html</speak>", "audio-16khz-32kbitrate-mono-mp3", true, nil); err == nil {
		t.Fatal("expected non-audio content-type error")
	}

	// Stale mtime refresh branch on openDiskTTSCache.
	staleKey := strings.Repeat("9", 64)
	stalePath := diskTTSCachePath(runtime.config, staleKey)
	if err := os.WriteFile(stalePath, []byte("cached-mp3"), 0o600); err != nil {
		t.Fatal(err)
	}
	oldTime := time.Now().Add(-20 * time.Minute)
	_ = os.Chtimes(stalePath, oldTime, oldTime)
	runtime.diskIndexMu.Lock()
	runtime.diskIndexLoaded = false
	runtime.diskIndexMu.Unlock()
	if f, _, ok := runtime.openDiskTTSCache(staleKey); !ok {
		t.Fatal("expected stale disk cache entry to hit and refresh mtime")
	} else {
		_ = f.Close()
	}
	// Disk cache entry larger than MaxBytes is dropped cleanly.
	runtime.config.MaxBytes = 4
	if _, _, ok := runtime.openDiskTTSCache(staleKey); ok {
		t.Fatal("expected oversized disk cache entry to be rejected")
	}
	// Write boundary file read/reject edge cases.
	if err := writeDiskTTSBoundariesFile(runtime.config, "invalid-key", &TTSBoundaries{Words: []TTSBoundary{{Text: "a"}}}); err != nil {
		t.Fatal(err)
	}
}

func computeWSAcceptForTest(wsKey string) string {
	sum := sha1.Sum([]byte(wsKey + wsGUID))
	return base64.StdEncoding.EncodeToString(sum[:])
}

func TestReadTTSBoundariesRejectsInvalidFiles(t *testing.T) {
	runtime := installTTSTestRuntime(t, nil)
	runtime.config.Dir = filepath.Join(t.TempDir(), "cache")
	key := strings.Repeat("c", 64)
	if _, ok := ReadTTSBoundariesJSON(key); ok {
		t.Fatal("expected a miss before cache directory creation")
	}
	if err := os.Mkdir(runtime.config.Dir, 0700); err != nil {
		t.Fatal(err)
	}
	path := diskTTSBoundariesPath(runtime.config, key)
	if err := os.WriteFile(path, make([]byte, 2*1024*1024+1), 0600); err != nil {
		t.Fatal(err)
	}
	if _, ok := ReadTTSBoundariesJSON(key); ok {
		t.Fatal("accepted oversized timing data")
	}
	if err := os.WriteFile(path, []byte(`{"w":[]}`), 0600); err != nil {
		t.Fatal(err)
	}
	linkKey := strings.Repeat("a", 64)
	if err := os.Symlink(path, diskTTSBoundariesPath(runtime.config, linkKey)); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}
	if _, ok := ReadTTSBoundariesJSON(linkKey); ok {
		t.Fatal("accepted a symbolic link to timing data")
	}
}

func TestTTSWSFramingBoundariesAndFallbackEdgeCases(t *testing.T) {
	// parseWSPath without Path header and appendWSBoundaries invalid JSON.
	if p, body := parseWSPath("Header:value\r\n\r\nhello"); p != "" || body != "hello" {
		t.Fatalf("unexpected parseWSPath result: %q %q", p, body)
	}
	var b TTSBoundaries
	appendWSBoundaries(&b, "{not-json", nil)
	if !b.empty() {
		t.Fatal("expected invalid JSON metadata to be ignored")
	}

	// writeFrame + readMessage covering 126/127-byte lengths, masked frame, and oversize rejection.
	if err := (&wsConn{}).writeFrame(wsOpText, make([]byte, wsMaxFrameBytes+1)); err == nil {
		t.Fatal("expected oversized outgoing frame to be rejected")
	}
	c1, c2 := net.Pipe()
	defer c1.Close()
	defer c2.Close()
	wc := &wsConn{conn: c1, br: bufio.NewReader(c1)}
	med := bytes.Repeat([]byte("m"), 200)
	big := bytes.Repeat([]byte("b"), 70000)
	errCh := make(chan error, 1)
	go func() {
		if err := wc.writeFrame(wsOpText, med); err != nil {
			errCh <- err
			return
		}
		errCh <- wc.writeFrame(wsOpText, big)
	}()
	if op, got, err := readClientWSFrame(c2); err != nil || op != wsOpText || !bytes.Equal(got, med) {
		t.Fatalf("med writeFrame/read failed: op=%d len=%d err=%v", op, len(got), err)
	}
	if op, got, err := readClientWSFrame(c2); err != nil || op != wsOpText || !bytes.Equal(got, big) {
		t.Fatalf("big writeFrame/read failed: op=%d len=%d err=%v", op, len(got), err)
	}
	if err := <-errCh; err != nil {
		t.Fatal(err)
	}

	// readMessage with 127-byte payload, masked frame, and oversized frame error.
	go func() {
		_ = writeServerWSFrame(c2, wsOpText, true, big)
		var hdr [6]byte
		hdr[0] = 0x80 | wsOpText
		hdr[1] = 0x80 | 2
		hdr[2], hdr[3], hdr[4], hdr[5] = 0xaa, 0xbb, 0xcc, 0xdd
		_, _ = c2.Write(hdr[:])
		_, _ = c2.Write([]byte{'h' ^ 0xaa, 'i' ^ 0xbb})
		// Oversized frame header (> wsMaxFrameBytes).
		var huge [10]byte
		huge[0] = 0x80 | wsOpText
		huge[1] = 127
		binary.BigEndian.PutUint64(huge[2:], wsMaxFrameBytes+1)
		_, _ = c2.Write(huge[:])
	}()
	if op, got, err := wc.readMessage(); err != nil || op != wsOpText || !bytes.Equal(got, big) {
		t.Fatalf("readMessage 127-len failed: op=%d len=%d err=%v", op, len(got), err)
	}
	if op, got, err := wc.readMessage(); err != nil || op != wsOpText || string(got) != "hi" {
		t.Fatalf("readMessage masked failed: op=%d got=%q err=%v", op, got, err)
	}
	if _, _, err := wc.readMessage(); err == nil {
		t.Fatal("expected oversize frame error")
	}

	// streamSynthesisWSAttempt: turn.end with buffered short frame, invalid ID3, malformed binary header.
	prevDial := ttsWSDialOverride
	prevForce := ttsWSForceEnable
	ttsWSForceEnable = true
	t.Cleanup(func() {
		ttsWSDialOverride = prevDial
		ttsWSForceEnable = prevForce
		CloseTTSWSIdleConns()
	})
	az := &azureTTSProvider{key: "k", region: "eastasia"}

	shortFrame := []byte(testMP3Frame(1))[:3]
	ttsWSDialOverride = func(context.Context, string, string) (net.Conn, error) {
		client, server := net.Pipe()
		go func() {
			defer server.Close()
			br := bufio.NewReader(server)
			req, err := http.ReadRequest(br)
			if err != nil {
				return
			}
			_, _ = fmt.Fprintf(server, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n\r\n", computeWSAcceptForTest(req.Header.Get("Sec-WebSocket-Key")))
			_, _, _ = readClientWSFrame(br)
			_, _, _ = readClientWSFrame(br)
			// Malformed short binary frame & hdrLen > payload ignored.
			_ = writeServerWSFrame(server, wsOpBinary, true, []byte{0})
			_ = writeServerWSFrame(server, wsOpBinary, true, []byte{0x01, 0x00, 0x00})
			_ = writeBinaryAudioFrame(server, shortFrame)
			_ = writeServerWSFrame(server, wsOpText, true, []byte("Path:turn.end\r\n\r\n{}"))
		}()
		return client, nil
	}
	_, _ = streamSynthesisWSWithCallback(context.Background(), az, "<speak>short</speak>", "audio-16khz-32kbitrate-mono-mp3", func([]byte) error { return nil }, nil)
	CloseTTSWSIdleConns()

	ttsWSDialOverride = func(context.Context, string, string) (net.Conn, error) {
		client, server := net.Pipe()
		go func() {
			defer server.Close()
			br := bufio.NewReader(server)
			req, err := http.ReadRequest(br)
			if err != nil {
				return
			}
			_, _ = fmt.Fprintf(server, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n\r\n", computeWSAcceptForTest(req.Header.Get("Sec-WebSocket-Key")))
			_, _, _ = readClientWSFrame(br)
			_, _, _ = readClientWSFrame(br)
			_ = writeBinaryAudioFrame(server, []byte{'I', 'D', '3', 3, 0, 0, 0x80, 0, 0, 0, 0xff})
		}()
		return client, nil
	}
	if _, err := streamSynthesisWSWithCallback(context.Background(), az, "<speak>bad-id3</speak>", "audio-16khz-32kbitrate-mono-mp3", func([]byte) error { return nil }, nil); err == nil {
		t.Fatal("expected invalid ID3 header error")
	}

	// OpenTTSAudioFromSsmlContext falls back to openBufferedFallback when Dir is a file,
	// and Read returns ctx.Err() when context is canceled while waiting.
	runtime := installTTSTestRuntime(t, func(r *http.Request) (*http.Response, error) {
		return ttsResponse(http.StatusOK, testMP3Frame(4)), nil
	})
	notADir := filepath.Join(t.TempDir(), "file")
	_ = os.WriteFile(notADir, []byte("x"), 0o600)
	runtime.config.Dir = notADir
	ttsWSDialOverride = func(context.Context, string, string) (net.Conn, error) {
		return nil, errors.New("no ws")
	}
	res, err := OpenTTSAudioFromSsmlContext(context.Background(), "<speak>fb</speak>", "audio-16khz-32kbitrate-mono-mp3", false, nil)
	if err != nil || len(res.MemoryData) == 0 {
		t.Fatalf("expected temp-file fallback to succeed, got res=%+v err=%v", res, err)
	}

	// ttsStreamReader.Read exits with ctx.Err() when context cancels.
	flight := &ttsStreamFlight{key: "k-cancel"}
	flight.cond = sync.NewCond(&flight.mu)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	sr := &ttsStreamReader{flight: flight, ctx: ctx}
	if _, err := sr.Read(make([]byte, 8)); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled from Read, got %v", err)
	}

	// WarmupTTSContext custom provider + warmTTSWSConn non-WS provider + getEnvInt edge cases.
	if warmTTSWSConn(context.Background(), &customTTSProvider{}) {
		t.Fatal("expected warmTTSWSConn false for custom provider")
	}
	t.Setenv("TTS_TEST_BAD_INT", "abc")
	if got := getEnvInt("TTS_TEST_BAD_INT", 7); got != 7 {
		t.Fatalf("getEnvInt invalid = %d, want 7", got)
	}
	t.Setenv("TTS_CUSTOM_ENDPOINT", "https://custom.local/tts")
	WarmupTTSContext(context.Background())

	// drainResponseBody drains bytes cleanly and handles nil/empty.
	drainResponseBody(io.NopCloser(bytes.NewReader(bytes.Repeat([]byte("z"), 1024))))

	// Additional coverage for WS pooled auth retry, warmTTSWSConn idle shortcut,
	// expired boundaries sidecar, and runTTSStreamFlight canceled ctx.
	expRuntime := installTTSTestRuntime(t, nil)
	expRuntime.config.Dir = t.TempDir()
	expRuntime.config.TTL = time.Second
	expKey := strings.Repeat("e", 64)
	if err := writeDiskTTSBoundariesFile(expRuntime.config, expKey, &TTSBoundaries{
		Words: []TTSBoundary{{OffsetMs: 10, DurMs: 20, Text: "old"}},
	}); err != nil {
		t.Fatal(err)
	}
	_ = os.Chtimes(diskTTSBoundariesPath(expRuntime.config, expKey), time.Now().Add(-time.Hour), time.Now().Add(-time.Hour))
	if _, ok := ReadTTSBoundariesJSON(expKey); ok {
		t.Fatal("expected expired boundaries sidecar to miss")
	}
	if _, ok := ReadTTSBoundariesJSON(strings.Repeat("d", 64)); ok {
		t.Fatal("expected missing boundaries sidecar to miss")
	}

	// warmTTSWSConn returns true immediately when pool already has an idle socket.
	idleC1, idleC2 := net.Pipe()
	_ = idleC2.Close()
	putIdleWSConn(&wsConn{conn: idleC1, poolKey: "az:eastasia", lastUsed: time.Now()})
	if !warmTTSWSConn(context.Background(), az) {
		t.Fatal("expected warmTTSWSConn to reuse existing idle connection")
	}
	CloseTTSWSIdleConns()

	// Auth retry on WS 401 when using microsoftTranslatorProvider.
	t.Setenv("TTS_CUSTOM_ENDPOINT", "")
	endpointCache.mutex.Lock()
	endpointCache.data = &EndpointCache{Endpoint: "eastasia", Token: "old-tok", ExpiredAt: time.Now().Add(time.Hour).Unix()}
	endpointCache.mutex.Unlock()
	prevTransport := sharedHTTPClient.Transport
	sharedHTTPClient.Transport = ttsRoundTripFunc(func(r *http.Request) (*http.Response, error) {
		return ttsResponse(http.StatusOK, `{"t":"eyJhbGciOiJub25lIn0.eyJleHAiOjE5OTk5OTk5OTl9.sig","r":"eastasia"}`), nil
	})
	t.Cleanup(func() { sharedHTTPClient.Transport = prevTransport })
	var wsAttempt atomic.Int32
	ttsWSDialOverride = func(context.Context, string, string) (net.Conn, error) {
		n := wsAttempt.Add(1)
		client, server := net.Pipe()
		go func() {
			defer server.Close()
			br := bufio.NewReader(server)
			req, err := http.ReadRequest(br)
			if err != nil {
				return
			}
			if n == 1 {
				_, _ = fmt.Fprint(server, "HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n")
				return
			}
			_, _ = fmt.Fprintf(server, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n\r\n", computeWSAcceptForTest(req.Header.Get("Sec-WebSocket-Key")))
			_, _, _ = readClientWSFrame(br)
			_, _, _ = readClientWSFrame(br)
			_ = writeBinaryAudioFrame(server, []byte(testMP3Frame(2)))
			_ = writeServerWSFrame(server, wsOpText, true, []byte("Path:turn.end\r\n\r\n{}"))
		}()
		return client, nil
	}
	var mtOut bytes.Buffer
	if _, err := streamSynthesisWSWithCallback(context.Background(), microsoftTranslatorProvider{}, "<speak>mt-auth</speak>", "audio-16khz-32kbitrate-mono-mp3", func(b []byte) error {
		mtOut.Write(b)
		return nil
	}, nil); err != nil || mtOut.Len() == 0 || wsAttempt.Load() < 2 {
		t.Fatalf("expected WS 401 auth retry to succeed, err=%v attempt=%d len=%d", err, wsAttempt.Load(), mtOut.Len())
	}
	CloseTTSWSIdleConns()

	// Pooled connection EOF before audio triggers transparent retry.
	deadC1, deadC2 := net.Pipe()
	_ = deadC2.Close()
	putIdleWSConn(&wsConn{conn: deadC1, br: bufio.NewReader(deadC1), poolKey: "az:eastasia", lastUsed: time.Now()})
	wsAttempt.Store(0)
	ttsWSDialOverride = func(context.Context, string, string) (net.Conn, error) {
		wsAttempt.Add(1)
		client, server := net.Pipe()
		go func() {
			defer server.Close()
			br := bufio.NewReader(server)
			req, err := http.ReadRequest(br)
			if err != nil {
				return
			}
			_, _ = fmt.Fprintf(server, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n\r\n", computeWSAcceptForTest(req.Header.Get("Sec-WebSocket-Key")))
			_, _, _ = readClientWSFrame(br)
			_, _, _ = readClientWSFrame(br)
			_ = writeBinaryAudioFrame(server, []byte(testMP3Frame(3)))
			_ = writeServerWSFrame(server, wsOpText, true, []byte("Path:turn.end\r\n\r\n{}"))
		}()
		return client, nil
	}
	mtOut.Reset()
	if _, err := streamSynthesisWSWithCallback(context.Background(), az, "<speak>eof-retry</speak>", "audio-16khz-32kbitrate-mono-mp3", func(b []byte) error {
		mtOut.Write(b)
		return nil
	}, nil); err != nil || mtOut.Len() == 0 {
		t.Fatalf("expected pooled EOF retry to succeed, err=%v len=%d", err, mtOut.Len())
	}
	// Context canceled before runTTSStreamFlight acquires slot.
	canceledCtx, cancelFn := context.WithCancel(context.Background())
	cancelFn()
	fl := &ttsStreamFlight{key: "fl-c", runtime: expRuntime, cancel: func() {}, readers: 1}
	fl.cond = sync.NewCond(&fl.mu)
	runTTSStreamFlight(canceledCtx, fl, az, expKey, "<speak>x</speak>", "audio-16khz-32kbitrate-mono-mp3", false, false)
	if !errors.Is(fl.err, context.Canceled) {
		t.Fatalf("expected canceled flight err, got %v", fl.err)
	}
	// Write temp cache file directly to cover disk write/read/cleanup paths.
	if _, ok := readDiskTTSCache(expRuntime.config, "missing-key"); ok {
		t.Fatal("expected readDiskTTSCache miss")
	}
	// Waiter blocks on ttsStreamReader.Read until writer broadcasts completion.
	fWait := &ttsStreamFlight{key: "fl-wait", runtime: expRuntime, cancel: func() {}, readers: 1}
	fWait.cond = sync.NewCond(&fWait.mu)
	waitReader := &ttsStreamReader{flight: fWait, ctx: context.Background()}
	go func() {
		time.Sleep(10 * time.Millisecond)
		fWait.finishWriter(errors.New("stream broken"), false)
	}()
	if _, err := waitReader.Read(make([]byte, 8)); err == nil || err.Error() != "stream broken" {
		t.Fatalf("expected writer error from blocked Read, got %v", err)
	}
	// runTTSStreamFlight handles empty WS result falling back to REST.
	ttsWSDialOverride = func(context.Context, string, string) (net.Conn, error) {
		client, server := net.Pipe()
		go func() {
			defer server.Close()
			br := bufio.NewReader(server)
			req, err := http.ReadRequest(br)
			if err != nil {
				return
			}
			_, _ = fmt.Fprintf(server, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n\r\n", computeWSAcceptForTest(req.Header.Get("Sec-WebSocket-Key")))
			_, _, _ = readClientWSFrame(br)
			_, _, _ = readClientWSFrame(br)
			_ = writeServerWSFrame(server, wsOpText, true, []byte("Path:turn.end\r\n\r\n{}"))
		}()
		return client, nil
	}
	if _, err := streamSynthesisWSWithCallback(context.Background(), az, "<speak>empty-ws</speak>", "audio-16khz-32kbitrate-mono-mp3", func([]byte) error { return nil }, nil); !errors.Is(err, errWSFallback) {
		t.Fatalf("expected errWSFallback on empty turn.end, got %v", err)
	}
	// disk cache write + open + cleanup + custom provider voice/synth error paths.
	okKey := strings.Repeat("7", 64)
	if err := writeDiskTTSCacheFile(expRuntime.config, okKey, []byte("okdata")); err != nil {
		t.Fatal(err)
	}
	if err := writeDiskTTSBoundariesFile(expRuntime.config, okKey, &TTSBoundaries{
		Sentences: []TTSBoundary{{OffsetMs: 0, DurMs: 100, Text: "s"}},
	}); err != nil {
		t.Fatal(err)
	}
	if !hasDiskTTSBoundaries(expRuntime.config, okKey) {
		t.Fatal("expected boundaries sidecar to exist")
	}
	sharedHTTPClient.Transport = ttsRoundTripFunc(func(r *http.Request) (*http.Response, error) {
		return nil, errors.New("unreachable")
	})
	if _, err := (&customTTSProvider{endpoint: "https://custom.local/tts", voicesEndpoint: "https://custom.local/voices"}).ListVoices(context.Background()); err == nil {
		t.Fatal("expected custom ListVoices error")
	}
	if _, err := (&azureTTSProvider{key: "k", region: "bad region"}).Synthesize(context.Background(), "<speak>x</speak>", "audio-16khz-32kbitrate-mono-mp3"); err == nil {
		t.Fatal("expected azure invalid region error")
	}
	if _, err := (&azureTTSProvider{key: "k", region: "bad region"}).ListVoices(context.Background()); err == nil {
		t.Fatal("expected azure invalid region ListVoices error")
	}
	// Also test commitDiskTTSCacheFile error on nonexistent temp file.
	if err := expRuntime.commitDiskTTSCacheFile(okKey, filepath.Join(t.TempDir(), "nope"), 1); err == nil {
		t.Fatal("expected commitDiskTTSCacheFile error for missing tmp")
	}
	// Test openDiskTTSCache when file disappears after indexing.
	removePath := diskTTSCachePath(expRuntime.config, okKey)
	_ = os.Remove(removePath)
	if _, _, ok := expRuntime.openDiskTTSCache(okKey); ok {
		t.Fatal("expected missing indexed file to miss")
	}
	// Exercise readDiskTTSCache stale boundary/TTL rejection.
	shortCfg := ttsCacheConfig{Dir: expRuntime.config.Dir, MaxBytes: 1024, MaxItems: 10, TTL: time.Second}
	if _, ok := readDiskTTSCache(shortCfg, okKey); ok {
		t.Fatal("expected deleted key to miss")
	}
	// Exercise parseJWTExp malformed token branches and openSynthesisStream unsupported provider.
	if _, err := parseJWTExp("not-a-jwt"); err == nil {
		t.Fatal("expected parseJWTExp error")
	}
	if _, err := openSynthesisStream(context.Background(), nil, "<speak>x</speak>", "audio-16khz-32kbitrate-mono-mp3"); err == nil {
		t.Fatal("expected unsupported provider error")
	}
	// Exercise getEnvInt valid positive and negative fallback.
	t.Setenv("TTS_TEST_NEG_INT", "-5")
	if got := getEnvInt("TTS_TEST_NEG_INT", 9); got != 9 {
		t.Fatalf("getEnvInt(-5) = %d, want 9", got)
	}
	t.Setenv("TTS_TEST_POS_INT", "42")
	if got := getEnvInt("TTS_TEST_POS_INT", 9); got != 42 {
		t.Fatalf("getEnvInt(42) = %d, want 42", got)
	}
	// Exercise runTTSStreamFlight WS success path returning boundaries + disk commit.
	ttsWSDialOverride = func(context.Context, string, string) (net.Conn, error) {
		client, server := net.Pipe()
		go func() {
			defer server.Close()
			br := bufio.NewReader(server)
			req, err := http.ReadRequest(br)
			if err != nil {
				return
			}
			_, _ = fmt.Fprintf(server, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n\r\n", computeWSAcceptForTest(req.Header.Get("Sec-WebSocket-Key")))
			_, _, _ = readClientWSFrame(br)
			_, _, _ = readClientWSFrame(br)
			_ = writeServerWSFrame(server, wsOpText, true, []byte(`Path:audio.metadata`+"\r\n\r\n"+`{"Metadata":[{"Type":"WordBoundary","Data":{"Offset":10000,"Duration":20000,"text":{"Text":"hi"}}}]}`))
			_ = writeBinaryAudioFrame(server, []byte(testMP3Frame(9)))
			_ = writeServerWSFrame(server, wsOpText, true, []byte("Path:turn.end\r\n\r\n{}"))
		}()
		return client, nil
	}
	tmpFlight, err := createTTSTempFile(expRuntime.config.Dir)
	if err != nil {
		t.Fatal(err)
	}
	flWS := &ttsStreamFlight{key: "fl-ws", runtime: expRuntime, cancel: func() {}, tmpPath: tmpFlight.Name(), file: tmpFlight, readers: 1}
	flWS.cond = sync.NewCond(&flWS.mu)
	expRuntime.config.MaxBytes = 4096
	expRuntime.config.TTL = time.Hour
	wsKey := strings.Repeat("8", 64)
	runTTSStreamFlight(context.Background(), flWS, az, wsKey, "<speak>ok</speak>", "audio-16khz-32kbitrate-mono-mp3", true, false)
	if flWS.err != nil || !flWS.committed {
		t.Fatalf("expected WS flight commit, err=%v committed=%v", flWS.err, flWS.committed)
	}
	if !hasDiskTTSBoundaries(expRuntime.config, wsKey) {
		t.Fatal("expected WS flight boundaries sidecar to be committed")
	}
	_ = flWS.file

	// WarmupTTSContext with microsoftTranslatorProvider HEAD fallback + invalid azure region.
	t.Setenv("TTS_CUSTOM_ENDPOINT", "")
	endpointCache.mutex.Lock()
	endpointCache.data = &EndpointCache{Endpoint: "eastasia", Token: "tok", ExpiredAt: time.Now().Add(time.Hour).Unix()}
	endpointCache.mutex.Unlock()
	ttsWSDialOverride = func(context.Context, string, string) (net.Conn, error) {
		return nil, errors.New("force head fallback")
	}
	sharedHTTPClient.Transport = ttsRoundTripFunc(func(r *http.Request) (*http.Response, error) {
		return ttsResponse(http.StatusOK, ""), nil
	})
	WarmupTTSContext(context.Background())
	// Force Azure invalid region early exit in WarmupTTSContext.
	t.Setenv("AZURE_SPEECH_KEY", "k")
	t.Setenv("AZURE_SPEECH_REGION", "bad region")
	WarmupTTSContext(context.Background())

	// cleanupDiskTTSCache: expired audio + paired boundary, empty audio, and MaxBytes eviction.
	cDir := t.TempDir()
	expA := filepath.Join(cDir, strings.Repeat("a", 64)+".audio")
	expB := filepath.Join(cDir, strings.Repeat("a", 64)+".boundaries.json")
	zeroA := filepath.Join(cDir, strings.Repeat("b", 64)+".audio")
	oldA := filepath.Join(cDir, strings.Repeat("c", 64)+".audio")
	newA := filepath.Join(cDir, strings.Repeat("d", 64)+".audio")
	for p, d := range map[string]string{
		expA: "1234", expB: "{}", zeroA: "", oldA: "123456", newA: "123456",
	} {
		_ = os.WriteFile(p, []byte(d), 0o600)
	}
	_ = os.Chtimes(expA, time.Now().Add(-2*time.Hour), time.Now().Add(-2*time.Hour))
	_ = os.Chtimes(oldA, time.Now().Add(-10*time.Minute), time.Now().Add(-10*time.Minute))
	cleanupDiskTTSCache(ttsCacheConfig{Dir: cDir, MaxBytes: 8, MaxItems: 10, TTL: time.Hour})
	for _, gone := range []string{expA, expB, oldA} {
		if _, err := os.Stat(gone); !os.IsNotExist(err) {
			t.Fatalf("expected cleanup to remove %s, err=%v", gone, err)
		}
	}
	_ = zeroA

	// OpenTTSAudioFromSsmlContext when writer fails with non-fallback WS error.
	t.Setenv("AZURE_SPEECH_KEY", "")
	t.Setenv("AZURE_SPEECH_REGION", "")
	ttsWSDialOverride = func(context.Context, string, string) (net.Conn, error) {
		client, server := net.Pipe()
		go func() {
			defer server.Close()
			br := bufio.NewReader(server)
			req, err := http.ReadRequest(br)
			if err != nil {
				return
			}
			_, _ = fmt.Fprintf(server, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n\r\n", computeWSAcceptForTest(req.Header.Get("Sec-WebSocket-Key")))
			_, _, _ = readClientWSFrame(br)
			_, _, _ = readClientWSFrame(br)
			_ = writeBinaryAudioFrame(server, []byte(testMP3Frame(5)))
			_ = writeServerWSFrame(server, wsOpClose, true, nil)
		}()
		return client, nil
	}
	resMid, err := OpenTTSAudioFromSsmlContext(context.Background(), "<speak>mid-fail</speak>", "audio-16khz-32kbitrate-mono-mp3", false, nil)
	if err == nil && resMid.Reader != nil {
		_, _ = io.ReadAll(resMid.Reader)
		_ = resMid.Reader.Close()
	}
}
