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
