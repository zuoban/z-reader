package services

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"sync"
	"time"

	"z-reader/backend/logger"
	"z-reader/backend/utils"
)

const ttsStreamCopyBufferSize = 16 * 1024

// TTSAudioResult represents an audio response ready to be streamed with minimal heap overhead.
// Exactly one of File, MemoryData, or Reader is non-nil on success.
type TTSAudioResult struct {
	ETag          string
	CacheKey      string
	CacheStatus   string // "hit", "miss", or "refresh"
	HasBoundaries bool
	File          *os.File
	FileInfo      os.FileInfo
	MemoryData    []byte
	Reader        io.ReadCloser
}

// TTSRateLimitError signals that a synthesis cache miss exceeded the caller's rate limit.
type TTSRateLimitError struct {
	RetryAfter time.Duration
}

func (e *TTSRateLimitError) Error() string { return "请求过于频繁，请稍后再试" }

// TTSRateLimitFunc checks whether a cache-miss synthesis request is permitted.
type TTSRateLimitFunc func() (allowed bool, retryAfter time.Duration)

type ttsStreamFlight struct {
	key        string
	runtime    *ttsRuntimeState
	cancel     context.CancelFunc
	tmpPath    string
	file       *os.File
	mu         sync.Mutex
	cond       *sync.Cond
	written    int64
	ready      bool // true once audio headers and prefix have been verified and written
	usedWS     bool // true when upstream audio was streamed via WebSocket (boundaries available)
	writerDone bool
	committed  bool
	err        error
	readers    int
	liveBounds *TTSBoundaries
}

func (f *ttsStreamFlight) appendLiveBoundary(entry TTSBoundary, isSentence bool) {
	f.mu.Lock()
	if f.liveBounds == nil {
		f.liveBounds = &TTSBoundaries{}
	}
	if isSentence {
		f.liveBounds.Sentences = append(f.liveBounds.Sentences, entry)
	} else {
		f.liveBounds.Words = append(f.liveBounds.Words, entry)
	}
	f.mu.Unlock()
}

func (f *ttsStreamFlight) snapshotLiveBoundariesJSON() ([]byte, bool) {
	f.mu.Lock()
	empty := f.liveBounds.empty()
	if empty {
		f.mu.Unlock()
		return nil, false
	}
	snapshot := TTSBoundaries{
		Words:     append([]TTSBoundary(nil), f.liveBounds.Words...),
		Sentences: append([]TTSBoundary(nil), f.liveBounds.Sentences...),
	}
	f.mu.Unlock()
	data, err := jsonMarshalBoundaries(&snapshot)
	if err != nil || len(data) == 0 {
		return nil, false
	}
	return data, true
}

func (f *ttsStreamFlight) finishWriter(err error, committed bool) {
	ttsStreams.mu.Lock()
	if ttsStreams.flights[f.key] == f {
		delete(ttsStreams.flights, f.key)
	}
	f.mu.Lock()
	f.err = err
	f.committed = committed
	f.writerDone = true
	f.liveBounds = nil
	if !f.ready {
		f.ready = true
	}
	shouldClose := f.readers == 0
	f.cond.Broadcast()
	f.mu.Unlock()
	ttsStreams.mu.Unlock()

	if shouldClose {
		f.cleanupFile()
	}
}

func (f *ttsStreamFlight) cleanupFile() {
	f.mu.Lock()
	file := f.file
	f.file = nil
	committed := f.committed
	tmpPath := f.tmpPath
	f.mu.Unlock()
	if file != nil {
		_ = file.Close()
	}
	if !committed && tmpPath != "" {
		_ = os.Remove(tmpPath)
	}
}

func (f *ttsStreamFlight) detachReader(cancelIfEmpty bool) {
	var shouldCancel bool
	var shouldClose bool

	ttsStreams.mu.Lock()
	f.mu.Lock()
	f.readers--
	if f.readers <= 0 {
		if !f.writerDone && cancelIfEmpty {
			if ttsStreams.flights[f.key] == f {
				delete(ttsStreams.flights, f.key)
			}
			shouldCancel = true
		} else if f.writerDone {
			shouldClose = true
		}
	}
	f.mu.Unlock()
	ttsStreams.mu.Unlock()

	if shouldCancel {
		f.cancel()
	}
	if shouldClose {
		f.cleanupFile()
	}
}

type ttsStreamReader struct {
	flight *ttsStreamFlight
	ctx    context.Context
	stop   func() bool
	offset int64
	closed bool
}

func (r *ttsStreamReader) Read(p []byte) (int, error) {
	if r.closed {
		return 0, io.EOF
	}
	f := r.flight
	for {
		f.mu.Lock()
		for r.offset >= f.written && !f.writerDone && r.ctx.Err() == nil {
			f.cond.Wait()
		}
		if r.ctx.Err() != nil {
			f.mu.Unlock()
			return 0, r.ctx.Err()
		}
		available := f.written - r.offset
		file := f.file
		done := f.writerDone
		streamErr := f.err
		f.mu.Unlock()

		if available > 0 && file != nil {
			toRead := min(int64(len(p)), available)
			n, err := file.ReadAt(p[:toRead], r.offset)
			if n > 0 {
				r.offset += int64(n)
				return n, nil
			}
			if err != nil && !errors.Is(err, io.EOF) {
				return 0, err
			}
			continue
		}
		if done {
			if streamErr != nil {
				return 0, streamErr
			}
			if available > 0 {
				return 0, TTSHTTPError(errors.New("tts stream file closed before read completed"))
			}
			return 0, io.EOF
		}
	}
}

func (r *ttsStreamReader) Close() error {
	if r.closed {
		return nil
	}
	r.closed = true
	if r.stop != nil {
		r.stop()
	}
	r.flight.detachReader(true)
	return nil
}

var ttsStreams struct {
	mu      sync.Mutex
	flights map[string]*ttsStreamFlight
}

func ttsCacheETag(key string) string {
	if len(key) >= 24 {
		return fmt.Sprintf(`"tts-%s"`, key[:24])
	}
	return fmt.Sprintf(`"tts-%s"`, key)
}

// OpenTTSAudioFromTextContext resolves or streams synthesized audio for plain text.
func OpenTTSAudioFromTextContext(
	ctx context.Context,
	text, voiceName, rate, pitch, style, outputFormat string,
	allowSynth TTSRateLimitFunc,
) (*TTSAudioResult, error) {
	ssml := utils.BuildSsml(text, voiceName, rate, pitch, style)
	return OpenTTSAudioFromSsmlContext(ctx, ssml, outputFormat, false, allowSynth)
}

func openDiskTTSCacheResult(runtime *ttsRuntimeState, key, etag string) (*TTSAudioResult, bool) {
	file, info, ok := runtime.openDiskTTSCache(key)
	if !ok {
		return nil, false
	}
	runtime.metrics.recordCache(1, true)
	runtime.metrics.recordResult(nil)
	logger.Info("TTS cache hit", "source", "disk-stream", "key", key, "bytes", info.Size())
	hasBounds := hasDiskTTSBoundaries(runtime.config, key)
	return &TTSAudioResult{
		ETag:          etag,
		CacheKey:      key,
		CacheStatus:   "hit",
		HasBoundaries: hasBounds,
		File:          file,
		FileInfo:      info,
	}, true
}

// OpenTTSAudioFromSsmlContext returns a zero-copy disk cache file when cached,
// or streams audio chunks live from the upstream provider while persisting them atomically.
func OpenTTSAudioFromSsmlContext(
	ctx context.Context,
	ssml, outputFormat string,
	refresh bool,
	allowSynth TTSRateLimitFunc,
) (*TTSAudioResult, error) {
	runtime := getTTSRuntime()
	if err := ctx.Err(); err != nil {
		runtime.metrics.recordResult(err)
		return nil, err
	}
	provider := ActiveTTSProvider()
	key := ttsCacheKey(provider.Name(), ssml, outputFormat)
	etag := ""
	if !refresh {
		etag = ttsCacheETag(key)
		// When disk cache is enabled, serve directly from the OS page cache without
		// duplicating audio bytes in the Go heap.
		if runtime.config.Dir != "" {
			if res, ok := openDiskTTSCacheResult(runtime, key, etag); ok {
				return res, nil
			}
			runtime.metrics.recordCache(1, false)
		} else if data, ok := runtime.cache.getShared(key); ok {
			runtime.metrics.recordCache(0, true)
			runtime.metrics.recordResult(nil)
			return &TTSAudioResult{
				ETag:        etag,
				CacheStatus: "hit",
				MemoryData:  data,
			}, nil
		}
	}

	if runtime.config.Dir == "" {
		return openBufferedFallback(ctx, ssml, outputFormat, refresh, etag, allowSynth, runtime)
	}

	flightKey := key
	cacheStatus := "miss"
	if refresh {
		flightKey = "refresh:" + key
		cacheStatus = "refresh"
	}

	var (
		flight        *ttsStreamFlight
		joined        bool
		recheckedDisk bool
	)
	for {
		ttsStreams.mu.Lock()
		if ttsStreams.flights == nil {
			ttsStreams.flights = make(map[string]*ttsStreamFlight)
		}
		flight, joined = ttsStreams.flights[flightKey]
		if joined {
			flight.mu.Lock()
			if flight.writerDone || flight.file == nil {
				flight.mu.Unlock()
				joined = false
			} else {
				flight.readers++
				flight.mu.Unlock()
			}
		}
		if joined {
			ttsStreams.mu.Unlock()
			break
		}
		// Re-check disk cache once before starting a new flight in case a concurrent
		// flight just committed and finished between our initial lookup and the lock.
		if !refresh && !recheckedDisk {
			recheckedDisk = true
			ttsStreams.mu.Unlock()
			if res, ok := openDiskTTSCacheResult(runtime, key, etag); ok {
				return res, nil
			}
			continue
		}
		// Enforce synthesis rate limiting strictly on cache misses that start upstream work.
		if allowSynth != nil {
			if allowed, retryAfter := allowSynth(); !allowed {
				ttsStreams.mu.Unlock()
				return nil, &TTSRateLimitError{RetryAfter: retryAfter}
			}
		}
		tmpFile, err := createTTSTempFile(runtime.config.Dir)
		if err != nil {
			ttsStreams.mu.Unlock()
			logger.Warn("Falling back to buffered TTS synthesis", "error", err)
			return openBufferedFallback(ctx, ssml, outputFormat, refresh, etag, nil, runtime)
		}
		budget := max(defaultTTSSynthesisTimeout, runtime.config.QueueWait+25*time.Second)
		workCtx, cancel := context.WithTimeout(context.Background(), budget)
		flight = &ttsStreamFlight{
			key:     flightKey,
			runtime: runtime,
			cancel:  cancel,
			tmpPath: tmpFile.Name(),
			file:    tmpFile,
			readers: 1,
		}
		flight.cond = sync.NewCond(&flight.mu)
		ttsStreams.flights[flightKey] = flight
		ttsStreams.mu.Unlock()

		persist := !refresh
		runtime.cacheUse.RLock()
		trackDisk := runtime.tryStartDiskWrite()
		go func() {
			defer runtime.cacheUse.RUnlock()
			runTTSStreamFlight(workCtx, flight, provider, key, ssml, outputFormat, persist, trackDisk)
		}()
		break
	}

	stopWake := context.AfterFunc(ctx, func() {
		flight.mu.Lock()
		flight.cond.Broadcast()
		flight.mu.Unlock()
	})

	flight.mu.Lock()
	for !flight.ready && ctx.Err() == nil {
		flight.cond.Wait()
	}
	if ctx.Err() != nil {
		err := ctx.Err()
		flight.mu.Unlock()
		stopWake()
		flight.detachReader(true)
		runtime.metrics.recordResult(err)
		return nil, err
	}
	if flight.writerDone && flight.err != nil {
		err := flight.err
		flight.mu.Unlock()
		stopWake()
		flight.detachReader(false)
		runtime.metrics.recordResult(err)
		return nil, err
	}
	hasBoundaries := !refresh && flight.usedWS
	flight.mu.Unlock()

	runtime.metrics.recordResult(nil)
	return &TTSAudioResult{
		ETag:          etag,
		CacheKey:      key,
		CacheStatus:   cacheStatus,
		HasBoundaries: hasBoundaries,
		Reader: &ttsStreamReader{
			flight: flight,
			ctx:    ctx,
			stop:   stopWake,
		},
	}, nil
}

func openBufferedFallback(
	ctx context.Context,
	ssml, outputFormat string,
	refresh bool,
	etag string,
	allowSynth TTSRateLimitFunc,
	runtime *ttsRuntimeState,
) (*TTSAudioResult, error) {
	if allowSynth != nil {
		if allowed, retryAfter := allowSynth(); !allowed {
			return nil, &TTSRateLimitError{RetryAfter: retryAfter}
		}
	}
	data, err := synthesizeTTSAudio(ctx, ssml, outputFormat, refresh)
	if err != nil {
		return nil, err
	}
	status := "miss"
	if refresh {
		status = "refresh"
	}
	_ = runtime
	return &TTSAudioResult{
		ETag:        etag,
		CacheStatus: status,
		MemoryData:  data,
	}, nil
}

func createTTSTempFile(dir string) (*os.File, error) {
	tmp, err := os.CreateTemp(dir, ".tts-audio-*")
	if errors.Is(err, os.ErrNotExist) {
		if mkErr := os.MkdirAll(dir, 0700); mkErr != nil {
			return nil, mkErr
		}
		tmp, err = os.CreateTemp(dir, ".tts-audio-*")
	}
	return tmp, err
}

func runTTSStreamFlight(
	ctx context.Context,
	flight *ttsStreamFlight,
	provider TTSProvider,
	cacheKey, ssml, outputFormat string,
	persist, trackDisk bool,
) {
	defer flight.cancel()
	if trackDisk {
		defer flight.runtime.diskWG.Done()
	}

	queueStart := time.Now()
	release, err := acquireTTSSlotContext(ctx, flight.runtime)
	flight.runtime.metrics.observeQueueWait(time.Since(queueStart))
	if err != nil {
		flight.finishWriter(err, false)
		return
	}
	defer release()

	synthStart := time.Now()
	defer func() { flight.runtime.metrics.observeSynthesis(time.Since(synthStart)) }()

	var total int64
	publishChunk := func(chunk []byte) error {
		if len(chunk) == 0 {
			return nil
		}
		if total+int64(len(chunk)) > maxTTSAudioResponseBytes {
			return TTSHTTPError(fmt.Errorf("upstream response exceeded %d bytes", maxTTSAudioResponseBytes))
		}
		if _, wErr := flight.file.Write(chunk); wErr != nil {
			return TTSHTTPError(wErr)
		}
		total += int64(len(chunk))
		flight.mu.Lock()
		flight.written = total
		if !flight.ready {
			flight.ready = true
		}
		flight.cond.Broadcast()
		flight.mu.Unlock()
		return nil
	}

	var boundaries *TTSBoundaries
	if canUseTTSWebSocket(provider) {
		var onBoundary func(TTSBoundary, bool)
		if persist {
			onBoundary = flight.appendLiveBoundary
		}
		publishWSChunk := func(chunk []byte) error {
			if len(chunk) > 0 && total == 0 {
				flight.mu.Lock()
				flight.usedWS = true
				flight.mu.Unlock()
			}
			return publishChunk(chunk)
		}
		wsBounds, wsErr := streamSynthesisWSWithCallback(ctx, provider, ssml, outputFormat, publishWSChunk, onBoundary)
		if wsErr == nil {
			boundaries = wsBounds
			if ctx.Err() != nil {
				flight.finishWriter(ctx.Err(), false)
				return
			}
			committed := false
			if persist && total > 0 && total <= int64(flight.runtime.config.MaxBytes) {
				// Persist boundaries before publishing .audio so a concurrent disk
				// cache hit immediately sees matching word/sentence boundaries.
				if !boundaries.empty() {
					if bErr := writeDiskTTSBoundariesFile(flight.runtime.config, cacheKey, boundaries); bErr != nil {
						logger.Warn("Failed to write TTS boundaries sidecar", "key", cacheKey, "error", bErr)
					}
				}
				if commitErr := flight.runtime.commitDiskTTSCacheFile(cacheKey, flight.tmpPath, total); commitErr != nil {
					logger.Warn("Failed to commit streamed TTS disk cache", "key", cacheKey, "error", commitErr)
					removeDiskTTSBoundaries(diskTTSCachePath(flight.runtime.config, cacheKey))
				} else {
					committed = true
				}
			}
			logger.Info(
				"TTS WS stream completed",
				"key", cacheKey,
				"bytes", total,
				"words", len(boundaries.Words),
				"sentences", len(boundaries.Sentences),
				"latency_ms", time.Since(synthStart).Milliseconds(),
				"persisted", committed,
			)
			flight.finishWriter(nil, committed)
			return
		}
		if !errors.Is(wsErr, errWSFallback) || total > 0 {
			flight.finishWriter(wsErr, false)
			return
		}
	}

	resp, err := openSynthesisStream(ctx, provider, ssml, outputFormat)
	if err != nil {
		flight.finishWriter(err, false)
		return
	}
	defer resp.Body.Close()

	if isNonAudioContentType(resp) {
		drainResponseBody(resp.Body)
		flight.finishWriter(TTSHTTPError(errors.New("upstream returned a non-audio content type")), false)
		return
	}

	prefix, eof, err := sniffTTSAudioPrefix(resp.Body, outputFormat)
	if err != nil {
		flight.finishWriter(err, false)
		return
	}

	if err := publishChunk(prefix); err != nil {
		flight.finishWriter(err, false)
		return
	}

	if !eof {
		buf := make([]byte, ttsStreamCopyBufferSize)
		for {
			n, rErr := resp.Body.Read(buf)
			if n > 0 {
				if err := publishChunk(buf[:n]); err != nil {
					flight.finishWriter(err, false)
					return
				}
			}
			if errors.Is(rErr, io.EOF) {
				break
			}
			if rErr != nil {
				flight.finishWriter(TTSHTTPError(rErr), false)
				return
			}
		}
	}

	if ctx.Err() != nil {
		flight.finishWriter(ctx.Err(), false)
		return
	}

	committed := false
	if persist && total > 0 && total <= int64(flight.runtime.config.MaxBytes) {
		if commitErr := flight.runtime.commitDiskTTSCacheFile(cacheKey, flight.tmpPath, total); commitErr != nil {
			logger.Warn("Failed to commit streamed TTS disk cache", "key", cacheKey, "error", commitErr)
		} else {
			committed = true
		}
	}
	logger.Info(
		"TTS stream completed",
		"key", cacheKey,
		"bytes", total,
		"latency_ms", time.Since(synthStart).Milliseconds(),
		"persisted", committed,
	)
	flight.finishWriter(nil, committed)
}
