package services

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestOpenTTSAudioStreamStartsBeforeEOFAndCachesOnDisk(t *testing.T) {
	firstFrame := []byte(testMP3Frame(1))
	secondFrame := []byte(testMP3Frame(2))
	releaseSecond := make(chan struct{})
	var calls atomic.Int32

	runtime := installTTSTestRuntime(t, func(r *http.Request) (*http.Response, error) {
		calls.Add(1)
		pr, pw := io.Pipe()
		go func() {
			_, _ = pw.Write(firstFrame)
			<-releaseSecond
			_, _ = pw.Write(secondFrame)
			_ = pw.Close()
		}()
		return &http.Response{
			StatusCode: http.StatusOK,
			Header:     http.Header{"Content-Type": {"audio/mpeg"}},
			Body:       pr,
		}, nil
	})
	runtime.config.Dir = t.TempDir()
	runtime.config.MaxBytes = 4096

	const ssml = "<speak>stream test</speak>"
	const format = "audio-24khz-48kbitrate-mono-mp3"

	// First request returns Reader while second frame is still blocked.
	result, err := OpenTTSAudioFromSsmlContext(context.Background(), ssml, format, false, nil)
	if err != nil {
		t.Fatalf("stream open failed: %v", err)
	}
	if result.CacheStatus != "miss" || result.Reader == nil {
		t.Fatalf("expected streaming miss reader, got %+v", result)
	}

	gotFirst := make([]byte, len(firstFrame))
	if _, err := io.ReadFull(result.Reader, gotFirst); err != nil {
		t.Fatalf("failed reading first frame before EOF: %v", err)
	}
	if !bytes.Equal(gotFirst, firstFrame) {
		t.Fatalf("first frame mismatch")
	}

	close(releaseSecond)
	gotRest, err := io.ReadAll(result.Reader)
	_ = result.Reader.Close()
	if err != nil {
		t.Fatalf("failed reading rest of stream: %v", err)
	}
	if !bytes.Equal(gotRest, secondFrame) {
		t.Fatalf("second frame mismatch")
	}
	runtime.waitDiskWrites()

	// Second request hits zero-copy disk cache even when synthesis limiter rejects everything.
	denyAll := func() (bool, time.Duration) { return false, 10 * time.Second }
	hit, err := OpenTTSAudioFromSsmlContext(context.Background(), ssml, format, false, denyAll)
	if err != nil {
		t.Fatalf("disk cache hit should bypass rate limiter, got err=%v", err)
	}
	if hit.CacheStatus != "hit" || hit.File == nil || hit.ETag == "" {
		t.Fatalf("expected disk cache hit with file and ETag, got %+v", hit)
	}
	diskBytes, err := io.ReadAll(hit.File)
	_ = hit.File.Close()
	if err != nil {
		t.Fatalf("failed reading disk cache file: %v", err)
	}
	if !bytes.Equal(diskBytes, append(append([]byte(nil), firstFrame...), secondFrame...)) {
		t.Fatalf("cached bytes mismatch")
	}
	if calls.Load() != 1 {
		t.Fatalf("expected 1 upstream call total, got %d", calls.Load())
	}
}

func TestOpenTTSAudioStreamRejectsInvalidAudioAndPartialFailures(t *testing.T) {
	t.Run("rejects JSON error before sending bytes", func(t *testing.T) {
		runtime := installTTSTestRuntime(t, func(r *http.Request) (*http.Response, error) {
			resp := ttsResponse(http.StatusOK, `{"error":"bad upstream"}`)
			resp.Header.Set("Content-Type", "application/octet-stream")
			return resp, nil
		})
		runtime.config.Dir = t.TempDir()
		_, err := OpenTTSAudioFromSsmlContext(context.Background(), "<speak>bad</speak>", "audio-24khz-48kbitrate-mono-mp3", false, nil)
		if err == nil || TTSHTTPError(err).StatusCode != http.StatusBadGateway {
			t.Fatalf("expected 502 error for JSON body, got %v", err)
		}
		runtime.waitDiskWrites()
		key := ttsCacheKey(ActiveTTSProvider().Name(), "<speak>bad</speak>", "audio-24khz-48kbitrate-mono-mp3")
		if _, _, ok := runtime.openDiskTTSCache(key); ok {
			t.Fatal("invalid JSON response must not be cached")
		}
	})

	t.Run("discards partial stream on mid-stream error", func(t *testing.T) {
		failSecond := make(chan struct{})
		runtime := installTTSTestRuntime(t, func(r *http.Request) (*http.Response, error) {
			pr, pw := io.Pipe()
			go func() {
				_, _ = pw.Write([]byte(testMP3Frame(9)))
				<-failSecond
				_ = pw.CloseWithError(errors.New("connection reset"))
			}()
			return &http.Response{
				StatusCode: http.StatusOK,
				Header:     http.Header{"Content-Type": {"audio/mpeg"}},
				Body:       pr,
			}, nil
		})
		runtime.config.Dir = t.TempDir()
		res, err := OpenTTSAudioFromSsmlContext(context.Background(), "<speak>partial</speak>", "audio-24khz-48kbitrate-mono-mp3", false, nil)
		if err != nil {
			t.Fatalf("expected initial stream handle, got %v", err)
		}
		close(failSecond)
		_, readErr := io.ReadAll(res.Reader)
		_ = res.Reader.Close()
		if readErr == nil {
			t.Fatal("expected mid-stream read error")
		}
		runtime.waitDiskWrites()
		key := ttsCacheKey(ActiveTTSProvider().Name(), "<speak>partial</speak>", "audio-24khz-48kbitrate-mono-mp3")
		if _, _, ok := runtime.openDiskTTSCache(key); ok {
			t.Fatal("partial stream must not be committed to disk cache")
		}
	})
}

func TestOpenTTSAudioStreamSharesSingleUpstreamAcrossWaiters(t *testing.T) {
	firstFrame := []byte(testMP3Frame(3))
	secondFrame := []byte(testMP3Frame(4))
	want := append(append([]byte(nil), firstFrame...), secondFrame...)
	var calls atomic.Int32
	release := make(chan struct{})

	runtime := installTTSTestRuntime(t, func(r *http.Request) (*http.Response, error) {
		calls.Add(1)
		pr, pw := io.Pipe()
		go func() {
			_, _ = pw.Write(firstFrame)
			<-release
			_, _ = pw.Write(secondFrame)
			_ = pw.Close()
		}()
		return &http.Response{
			StatusCode: http.StatusOK,
			Header:     http.Header{"Content-Type": {"audio/mpeg"}},
			Body:       pr,
		}, nil
	})
	runtime.config.Dir = t.TempDir()

	var wg sync.WaitGroup
	errs := make(chan error, 2)
	for range 2 {
		wg.Go(func() {
			res, err := OpenTTSAudioFromSsmlContext(context.Background(), "<speak>shared-stream</speak>", "audio-24khz-48kbitrate-mono-mp3", false, nil)
			if err != nil {
				errs <- err
				return
			}
			got, err := io.ReadAll(res.Reader)
			_ = res.Reader.Close()
			if err != nil {
				errs <- err
				return
			}
			if !bytes.Equal(got, want) {
				errs <- errors.New("waiter received mismatched bytes")
			}
		})
	}
	time.Sleep(30 * time.Millisecond)
	close(release)
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatal(err)
	}
	if calls.Load() != 1 {
		t.Fatalf("expected 1 shared upstream synthesis, got %d", calls.Load())
	}
}

func TestReadTTSBoundariesJSONStateLiveAndFinalized(t *testing.T) {
	runtime := installTTSTestRuntime(t, func(r *http.Request) (*http.Response, error) {
		return nil, errors.New("unused")
	})
	runtime.config.Dir = t.TempDir()
	key := "b" + string(bytes.Repeat([]byte("0"), 63))

	flight := &ttsStreamFlight{key: key}
	flight.cond = sync.NewCond(&flight.mu)
	flight.appendLiveBoundary(TTSBoundary{OffsetMs: 120, DurMs: 300, Text: "你好"}, false)
	ttsStreams.mu.Lock()
	if ttsStreams.flights == nil {
		ttsStreams.flights = make(map[string]*ttsStreamFlight)
	}
	ttsStreams.flights[key] = flight
	ttsStreams.mu.Unlock()
	t.Cleanup(func() {
		ttsStreams.mu.Lock()
		delete(ttsStreams.flights, key)
		ttsStreams.mu.Unlock()
	})

	raw, inFlight, ok := ReadTTSBoundariesJSONState(key)
	if !ok || !inFlight || !bytes.Contains(raw, []byte("你好")) {
		t.Fatalf("expected live in-flight boundaries, got ok=%v inFlight=%v raw=%q", ok, inFlight, raw)
	}

	if err := writeDiskTTSBoundariesFile(runtime.config, key, &TTSBoundaries{
		Words: []TTSBoundary{{OffsetMs: 120, DurMs: 300, Text: "你好"}, {OffsetMs: 500, DurMs: 400, Text: "世界"}},
	}); err != nil {
		t.Fatalf("writeDiskTTSBoundariesFile failed: %v", err)
	}
	rawFinal, inFlightFinal, okFinal := ReadTTSBoundariesJSONState(key)
	if !okFinal || inFlightFinal || !bytes.Contains(rawFinal, []byte("世界")) {
		t.Fatalf("expected finalized disk boundaries, got ok=%v inFlight=%v raw=%q", okFinal, inFlightFinal, rawFinal)
	}
	if wsTLSSessionCache == nil {
		t.Fatal("expected wsTLSSessionCache to be initialized")
	}
}

func TestOpenTTSAudioStreamNeverReturnsZeroBytesOnFinishingFlightRace(t *testing.T) {
	firstFrame := []byte(testMP3Frame(5))
	secondFrame := []byte(testMP3Frame(6))
	want := append(append([]byte(nil), firstFrame...), secondFrame...)

	runtime := installTTSTestRuntime(t, func(r *http.Request) (*http.Response, error) {
		pr, pw := io.Pipe()
		go func() {
			_, _ = pw.Write(firstFrame)
			time.Sleep(time.Millisecond)
			_, _ = pw.Write(secondFrame)
			_ = pw.Close()
		}()
		return &http.Response{
			StatusCode: http.StatusOK,
			Header:     http.Header{"Content-Type": {"audio/mpeg"}},
			Body:       pr,
		}, nil
	})
	runtime.config.Dir = t.TempDir()
	runtime.config.MaxBytes = 1024 * 1024

	readResult := func(res *TTSAudioResult) ([]byte, error) {
		switch {
		case res.File != nil:
			defer res.File.Close()
			return io.ReadAll(res.File)
		case res.Reader != nil:
			defer res.Reader.Close()
			return io.ReadAll(res.Reader)
		default:
			return res.MemoryData, nil
		}
	}

	const format = "audio-24khz-48kbitrate-mono-mp3"
	for iter := range 25 {
		ssml := "<speak>race-finish-" + string(rune('a'+(iter%26))) + string(rune('0'+(iter/26))) + "</speak>"
		var wg sync.WaitGroup
		errs := make(chan error, 8)
		for g := range 8 {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				if idx > 0 {
					time.Sleep(time.Duration(idx%4) * 500 * time.Microsecond)
				}
				res, err := OpenTTSAudioFromSsmlContext(context.Background(), ssml, format, false, nil)
				if err != nil {
					errs <- err
					return
				}
				got, err := readResult(res)
				if err != nil {
					errs <- err
					return
				}
				if !bytes.Equal(got, want) {
					errs <- errors.New("received empty or mismatched audio across flight finish boundary")
				}
			}(g)
		}
		wg.Wait()
		close(errs)
		for err := range errs {
			t.Fatalf("iter %d: %v", iter, err)
		}
	}
	runtime.waitDiskWrites()

	// Even if a finished flight with nil file is still present in flights, a reader must
	// not join it or return 0 bytes — it falls back to disk cache or a fresh flight.
	const staleSSML = "<speak>stale-finished-flight</speak>"
	key := ttsCacheKey(ActiveTTSProvider().Name(), staleSSML, format)
	stale := &ttsStreamFlight{
		key:        key,
		runtime:    runtime,
		cancel:     func() {},
		written:    int64(len(want)),
		ready:      true,
		writerDone: true,
		committed:  true,
		file:       nil,
	}
	stale.cond = sync.NewCond(&stale.mu)
	ttsStreams.mu.Lock()
	if ttsStreams.flights == nil {
		ttsStreams.flights = make(map[string]*ttsStreamFlight)
	}
	ttsStreams.flights[key] = stale
	ttsStreams.mu.Unlock()
	t.Cleanup(func() {
		ttsStreams.mu.Lock()
		if ttsStreams.flights[key] == stale {
			delete(ttsStreams.flights, key)
		}
		ttsStreams.mu.Unlock()
	})

	res, err := OpenTTSAudioFromSsmlContext(context.Background(), staleSSML, format, false, nil)
	if err != nil {
		t.Fatalf("unexpected error with stale flight: %v", err)
	}
	got, err := readResult(res)
	if err != nil {
		t.Fatalf("failed reading audio after bypassing stale flight: %v", err)
	}
	if !bytes.Equal(got, want) {
		t.Fatalf("got %d bytes, want %d bytes", len(got), len(want))
	}
	runtime.waitDiskWrites()
}
