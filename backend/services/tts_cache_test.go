package services

import (
	"context"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestTTSAudioCacheCopiesData(t *testing.T) {
	cache := newTTSAudioCache(ttsCacheConfig{})

	original := []byte{1, 2, 3}
	cache.set("a", original)
	original[0] = 9

	got, ok := cache.get("a")
	if !ok {
		t.Fatal("expected cache hit")
	}
	if got[0] != 1 {
		t.Fatalf("cache stored mutable caller slice, got %d", got[0])
	}

	got[1] = 9
	gotAgain, ok := cache.get("a")
	if !ok {
		t.Fatal("expected second cache hit")
	}
	if gotAgain[1] != 2 {
		t.Fatalf("cache returned mutable internal slice, got %d", gotAgain[1])
	}
}

func TestAcquireTTSSlotTimesOutWhenConcurrencyIsFull(t *testing.T) {
	runtime := newTTSRuntimeState(ttsCacheConfig{
		MaxConcurrent: 1,
		MaxQueued:     1,
		QueueWait:     10 * time.Millisecond,
	})
	release, err := acquireTTSSlot(runtime)
	if err != nil {
		t.Fatalf("failed to acquire initial TTS slot: %v", err)
	}
	defer release()

	_, err = acquireTTSSlot(runtime)
	if !errors.Is(err, ErrTTSBusy) {
		t.Fatalf("expected busy error after queue timeout, got %v", err)
	}
}

func TestTTSAudioCacheExpiresEntries(t *testing.T) {
	cache := newTTSAudioCache(ttsCacheConfig{})

	cache.set("a", []byte{1})
	el := cache.items["a"]
	el.Value.(*ttsCacheEntry).expiresAt = time.Now().Add(-time.Second)

	if _, ok := cache.get("a"); ok {
		t.Fatal("expected expired cache miss")
	}
	if cache.bytes != 0 || len(cache.items) != 0 {
		t.Fatal("expected expired entry to be removed")
	}
}

func TestTTSQueueMetricsAndPrometheusOutput(t *testing.T) {
	runtime := newTTSRuntimeState(ttsCacheConfig{
		MaxConcurrent: 2,
		MaxQueued:     3,
	})
	runtime.semaphore <- struct{}{}
	runtime.queue <- struct{}{}
	runtime.queue <- struct{}{}

	previous := ttsRuntime.state.Load()
	ttsRuntime.state.Store(runtime)
	t.Cleanup(func() { ttsRuntime.state.Store(previous) })

	metrics := ttsQueueMetrics(runtime)
	if metrics.Active != 1 || metrics.Queued != 1 ||
		metrics.QueueCapacity != 3 || metrics.ConcurrencyLimit != 2 {
		t.Fatalf("unexpected TTS queue metrics: %#v", metrics)
	}

	var output strings.Builder
	AppendTTSPrometheus(&output)
	body := output.String()
	for _, expected := range []string{
		"z_reader_tts_active_syntheses 1",
		"z_reader_tts_queue_depth 1",
		"z_reader_tts_queue_capacity 3",
		"z_reader_tts_concurrency_limit 2",
	} {
		if !strings.Contains(body, expected) {
			t.Fatalf("expected metric %q in output: %s", expected, body)
		}
	}
}

func TestDiskTTSCacheCreatesDirectoryAndHonorsByteLimit(t *testing.T) {
	t.Setenv("TTS_CACHE_DIR", filepath.Join(t.TempDir(), "nested", "audio"))
	t.Setenv("TTS_CACHE_MAX_BYTES", "4")
	t.Setenv("TTS_CACHE_TTL_SECONDS", "3600")
	config := loadTTSCacheConfig()

	if err := writeDiskTTSCache(config, "chapter", []byte("abcd")); err != nil {
		t.Fatal(err)
	}
	if got, ok := readDiskTTSCache(config, "chapter"); !ok || string(got) != "abcd" {
		t.Fatalf("first write at byte limit: got %q, found %v", got, ok)
	}
	if err := writeDiskTTSCache(config, "chapter", []byte("abcde")); err != nil {
		t.Fatal(err)
	}
	if got, ok := readDiskTTSCache(config, "chapter"); !ok || string(got) != "abcd" {
		t.Fatalf("oversized replacement lost cached audio: got %q, found %v", got, ok)
	}
}

func TestConcurrentDiskCacheWritesPublishCompleteAudio(t *testing.T) {
	config := ttsCacheConfig{Dir: t.TempDir(), MaxBytes: 4096, MaxItems: 8, TTL: time.Hour}
	const key = "audio"
	first := strings.Repeat("a", 512)
	second := strings.Repeat("b", 1024)
	var group sync.WaitGroup
	for _, audio := range []string{first, second} {
		group.Go(func() {
			if err := writeDiskTTSCache(config, key, []byte(audio)); err != nil {
				t.Error(err)
			}
		})
	}
	group.Wait()
	if audio, ok := readDiskTTSCache(config, key); !ok || (string(audio) != first && string(audio) != second) {
		t.Fatal("expected a complete cached audio response")
	}
	entries, err := os.ReadDir(config.Dir)
	if err != nil || len(entries) != 1 || entries[0].Name() != "audio.audio" {
		t.Fatal("expected only the published audio file in the cache")
	}
}

func TestSharedHTTPClientStopsAtProviderRedirect(t *testing.T) {
	client := *sharedHTTPClient
	calls := 0
	client.Transport = ttsRoundTripFunc(func(req *http.Request) (*http.Response, error) {
		calls++
		response := ttsResponse(http.StatusTemporaryRedirect, "")
		response.Header = http.Header{"Location": {"https://speech.example/v2"}}
		return response, nil
	})
	response, err := client.Get("https://speech.example/v1")
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusTemporaryRedirect || calls != 1 {
		t.Fatal("expected the original provider response without a second request")
	}
}

func TestReadDiskTTSCacheSkipsFreshChtimesAndUpdatesStaleFile(t *testing.T) {
	config := ttsCacheConfig{Dir: t.TempDir(), MaxBytes: 4096, MaxItems: 8, TTL: time.Hour}
	const key = "fresh-touch"
	payload := []byte("cached-audio-bytes")
	if err := writeDiskTTSCacheFile(config, key, payload); err != nil {
		t.Fatalf("write disk cache failed: %v", err)
	}

	path := diskTTSCachePath(config, key)
	freshTime := time.Now().Add(-30 * time.Second).Truncate(time.Second)
	if err := os.Chtimes(path, freshTime, freshTime); err != nil {
		t.Fatalf("set fresh mtime failed: %v", err)
	}
	if got, ok := readDiskTTSCache(config, key); !ok || string(got) != string(payload) {
		t.Fatalf("expected fresh disk cache hit, got %q ok=%v", got, ok)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatalf("stat fresh file failed: %v", err)
	}
	if !info.ModTime().Equal(freshTime) {
		t.Fatalf("expected fresh file mtime to stay %v, got %v", freshTime, info.ModTime())
	}

	staleTime := time.Now().Add(-15 * time.Minute).Truncate(time.Second)
	if err := os.Chtimes(path, staleTime, staleTime); err != nil {
		t.Fatalf("set stale mtime failed: %v", err)
	}
	if got, ok := readDiskTTSCache(config, key); !ok || string(got) != string(payload) {
		t.Fatalf("expected stale disk cache hit, got %q ok=%v", got, ok)
	}
	info, err = os.Stat(path)
	if err != nil {
		t.Fatalf("stat stale file failed: %v", err)
	}
	if !info.ModTime().After(staleTime) {
		t.Fatalf("expected stale file mtime to refresh beyond %v, got %v", staleTime, info.ModTime())
	}
}

func TestCleanupDiskTTSCacheEvictsOldestAndHandlesRemoveErrors(t *testing.T) {
	dir := t.TempDir()
	oldPath := filepath.Join(dir, "old.audio")
	newPath := filepath.Join(dir, "new.audio")
	if err := os.WriteFile(oldPath, []byte("123456"), 0o600); err != nil {
		t.Fatalf("write old cache file failed: %v", err)
	}
	if err := os.WriteFile(newPath, []byte("abcdef"), 0o600); err != nil {
		t.Fatalf("write new cache file failed: %v", err)
	}
	oldTime := time.Now().Add(-2 * time.Hour)
	if err := os.Chtimes(oldPath, oldTime, oldTime); err != nil {
		t.Fatalf("chtimes old file failed: %v", err)
	}

	cleanupDiskTTSCache(ttsCacheConfig{
		Dir:      dir,
		MaxItems: 1,
		MaxBytes: 1024,
		TTL:      time.Hour,
	})

	if _, err := os.Stat(oldPath); !os.IsNotExist(err) {
		t.Fatalf("expected oldest disk cache entry to be evicted, err=%v", err)
	}
	if _, err := os.Stat(newPath); err != nil {
		t.Fatalf("expected newest disk cache entry to remain, err=%v", err)
	}

	// Non-empty directory exercises the non-ErrNotExist error logging branch cleanly.
	nonEmptyDir := filepath.Join(dir, "non-empty")
	if err := os.MkdirAll(nonEmptyDir, 0o700); err != nil {
		t.Fatalf("mkdir non-empty dir failed: %v", err)
	}
	if err := os.WriteFile(filepath.Join(nonEmptyDir, "child"), []byte("x"), 0o600); err != nil {
		t.Fatalf("write child file failed: %v", err)
	}
	removeStaleDiskCache(nonEmptyDir)
}

func TestTTSCacheEdgeCasesAndSlotCancellation(t *testing.T) {
	cache := newTTSAudioCache(ttsCacheConfig{
		MaxBytes: 6,
		MaxItems: 2,
		TTL:      time.Hour,
	})
	// Empty and oversized writes are ignored cleanly.
	cache.set("empty", nil)
	cache.set("big", []byte("1234567"))
	cache.setOwned("empty-owned", nil)
	cache.setOwned("big-owned", []byte("1234567"))
	if len(cache.items) != 0 {
		t.Fatalf("expected invalid entries to be skipped, got %d", len(cache.items))
	}

	// Overwrite and LRU eviction for both set and setOwned.
	cache.set("a", []byte("111"))
	cache.set("a", []byte("222"))
	cache.setOwned("b", []byte("333"))
	cache.setOwned("b", []byte("444"))
	cache.set("c", []byte("555"))
	if _, ok := cache.getShared("a"); ok {
		t.Fatal("expected oldest entry to be evicted when MaxItems exceeded")
	}
	el := cache.items["b"]
	el.Value.(*ttsCacheEntry).expiresAt = time.Now().Add(-time.Second)
	if _, ok := cache.getShared("b"); ok {
		t.Fatal("expected expired getShared entry to miss")
	}

	// Disk cleanup edge cases: empty dir, missing dir, subdir, non-audio, stale temp file.
	cleanupDiskTTSCache(ttsCacheConfig{})
	cleanupDiskTTSCache(ttsCacheConfig{Dir: filepath.Join(t.TempDir(), "missing"), TTL: time.Hour})
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, "subdir"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "ignore.txt"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	staleTmp := filepath.Join(dir, ".tts-audio-stale")
	if err := os.WriteFile(staleTmp, []byte("tmp"), 0o600); err != nil {
		t.Fatal(err)
	}
	old := time.Now().Add(-2 * time.Hour)
	if err := os.Chtimes(staleTmp, old, old); err != nil {
		t.Fatal(err)
	}
	cleanupDiskTTSCache(ttsCacheConfig{Dir: dir, MaxBytes: 1024, MaxItems: 4, TTL: time.Hour})
	if _, err := os.Stat(staleTmp); !os.IsNotExist(err) {
		t.Fatalf("expected stale temp file to be removed, err=%v", err)
	}

	// Slot acquisition busy and context cancellation paths.
	rt := newTTSRuntimeState(ttsCacheConfig{
		MaxConcurrent: 1,
		MaxQueued:     1,
		QueueWait:     time.Second,
	})
	release, err := acquireTTSSlot(rt)
	if err != nil {
		t.Fatal(err)
	}
	canceled, cancel := context.WithCancel(context.Background())
	cancel()
	// An already canceled request should never occupy a queue slot.
	if _, err := acquireTTSSlotContext(canceled, rt); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled with busy semaphore, got %v", err)
	}
	// Fill queue slot to hit ErrTTSBusy and canceled queue check.
	rt.queue <- struct{}{}
	if _, err := acquireTTSSlot(rt); !errors.Is(err, ErrTTSBusy) {
		t.Fatalf("expected ErrTTSBusy when queue is full, got %v", err)
	}
	if _, err := acquireTTSSlotContext(canceled, rt); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled with full queue, got %v", err)
	}
	<-rt.queue
	release()
	if _, err := acquireTTSSlotContext(canceled, rt); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled with free semaphore, got %v", err)
	}
	if len(rt.queue) != 0 || len(rt.semaphore) != 0 {
		t.Fatal("canceled request retained a TTS slot")
	}

	if err := rt.waitDiskWritesContext(nil); err != nil {
		t.Fatalf("waitDiskWritesContext(nil) failed: %v", err)
	}
}

func TestClearTTSCache(t *testing.T) {
	dir := t.TempDir()
	r := newTTSRuntimeState(ttsCacheConfig{Dir: dir, MaxBytes: 1024, MaxItems: 4, TTL: time.Hour})
	previous := getTTSRuntime()
	ttsRuntime.state.Store(r)
	t.Cleanup(func() { ttsRuntime.state.Store(previous) })
	key := ttsCacheKey("test", "sample", "mp3")
	r.cache.set(key, []byte("audio"))
	r.cacheUse.RLock()
	err := ClearTTSCache()
	r.cacheUse.RUnlock()
	if !errors.Is(err, ErrTTSBusy) {
		t.Fatalf("expected busy, got %v", err)
	}
	for _, name := range []string{"private.audio", key + ".txt", key + ".boundaries.json"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte("sample"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if !r.tryStartDiskWrite() {
		t.Fatal("disk writer unavailable")
	}
	go func() {
		defer r.diskWG.Done()
		if err := writeDiskTTSCacheFile(r.config, key, []byte("audio")); err != nil {
			t.Error(err)
		}
	}()
	for range 2 {
		if err := ClearTTSCache(); err != nil {
			t.Fatal(err)
		}
	}
	if _, found := r.cache.get(key); found || r.cache.bytes != 0 || r.cache.order.Len() != 0 {
		t.Fatal("memory cache retained audio")
	}
	for _, name := range []string{key + ".audio", key + ".boundaries.json"} {
		if _, err := os.Stat(filepath.Join(dir, name)); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("retained %s: %v", name, err)
		}
	}
	for _, name := range []string{"private.audio", key + ".txt"} {
		if _, err := os.Stat(filepath.Join(dir, name)); err != nil {
			t.Fatal(err)
		}
	}
	r.config.Dir = filepath.Join(dir, "private.audio")
	if ClearTTSCache() == nil {
		t.Fatal("did not report directory error")
	}
	r.config.Dir = filepath.Join(dir, "absent")
	if err := ClearTTSCache(); err != nil {
		t.Fatal(err)
	}
	r.config.Dir = ""
	if err := ClearTTSCache(); err != nil {
		t.Fatal(err)
	}
}

func TestTTSProviderKind(t *testing.T) {
	t.Setenv("TTS_CUSTOM_ENDPOINT", "")
	t.Setenv("AZURE_TTS_KEY", "")
	t.Setenv("AZURE_TTS_REGION", "")
	if TTSProviderKind() != "microsoft" {
		t.Fatal("default provider")
	}
	t.Setenv("AZURE_TTS_KEY", "example")
	t.Setenv("AZURE_TTS_REGION", "westus")
	if TTSProviderKind() != "azure" {
		t.Fatal("azure provider")
	}
	t.Setenv("TTS_CUSTOM_ENDPOINT", "http://local.invalid/private")
	if TTSProviderKind() != "custom" {
		t.Fatal("custom provider")
	}
}
