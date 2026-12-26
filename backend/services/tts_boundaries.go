package services

import (
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// TTSBoundary stores a single word or sentence timing event returned by the provider.
type TTSBoundary struct {
	OffsetMs float64 `json:"o"`
	DurMs    float64 `json:"d"`
	Text     string  `json:"t"`
}

// TTSBoundaries holds optional exact timing metadata aligned to a cached audio file.
type TTSBoundaries struct {
	Words     []TTSBoundary `json:"w,omitempty"`
	Sentences []TTSBoundary `json:"s,omitempty"`
}

func (b *TTSBoundaries) empty() bool {
	return b == nil || (len(b.Words) == 0 && len(b.Sentences) == 0)
}

func diskTTSBoundariesPath(config ttsCacheConfig, key string) string {
	return filepath.Join(config.Dir, key+".boundaries.json")
}

func isValidTTSCacheKey(key string) bool {
	if len(key) != 64 {
		return false
	}
	for i := 0; i < len(key); i++ {
		c := key[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

func jsonMarshalBoundaries(boundaries *TTSBoundaries) ([]byte, error) {
	return json.Marshal(boundaries)
}

func writeDiskTTSBoundariesFile(config ttsCacheConfig, key string, boundaries *TTSBoundaries) error {
	if config.Dir == "" || boundaries.empty() || !isValidTTSCacheKey(key) {
		return nil
	}
	data, err := jsonMarshalBoundaries(boundaries)
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(config.Dir, ".tts-bounds-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpName)
		}
	}()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, diskTTSBoundariesPath(config, key)); err != nil {
		return err
	}
	cleanup = false
	return nil
}

// hasDiskTTSBoundaries checks sidecar existence without reading the file into memory.
func hasDiskTTSBoundaries(config ttsCacheConfig, key string) bool {
	if config.Dir == "" || !isValidTTSCacheKey(key) {
		return false
	}
	info, err := os.Lstat(diskTTSBoundariesPath(config, key))
	return err == nil && info.Mode().IsRegular() && info.Size() > 0 && time.Since(info.ModTime()) <= config.TTL
}

// ReadTTSBoundariesJSONState returns cached boundary JSON from disk (inFlight=false),
// or partial live boundaries from an active WS synthesis flight (inFlight=true).
func ReadTTSBoundariesJSONState(key string) (data []byte, inFlight bool, ok bool) {
	if raw, found := ReadTTSBoundariesJSON(key); found {
		return raw, false, true
	}
	if !isValidTTSCacheKey(key) {
		return nil, false, false
	}
	ttsStreams.mu.Lock()
	flight := ttsStreams.flights[key]
	ttsStreams.mu.Unlock()
	if flight == nil {
		return nil, false, false
	}
	raw, found := flight.snapshotLiveBoundariesJSON()
	if !found {
		return nil, false, false
	}
	return raw, true, true
}

// ReadTTSBoundariesJSON returns cached boundary JSON for a 64-hex cache key, or nil if absent.
func ReadTTSBoundariesJSON(key string) ([]byte, bool) {
	if !isValidTTSCacheKey(key) {
		return nil, false
	}
	runtime := getTTSRuntime()
	if runtime.config.Dir == "" {
		return nil, false
	}
	root, err := os.OpenRoot(runtime.config.Dir)
	if err != nil {
		return nil, false
	}
	defer root.Close()
	const maxBytes = 2 * 1024 * 1024
	name := key + ".boundaries.json"
	info, err := root.Lstat(name)
	if err != nil || !info.Mode().IsRegular() || info.Size() <= 0 ||
		info.Size() > maxBytes || time.Since(info.ModTime()) > runtime.config.TTL {
		return nil, false
	}
	file, err := root.Open(name)
	if err != nil {
		return nil, false
	}
	defer file.Close()
	opened, err := file.Stat()
	if err != nil || !os.SameFile(info, opened) {
		return nil, false
	}
	data, err := io.ReadAll(io.LimitReader(file, maxBytes+1))
	if err != nil || len(data) == 0 || len(data) > maxBytes {
		return nil, false
	}
	return data, true
}

func removeDiskTTSBoundaries(audioPath string) {
	if strings.HasSuffix(audioPath, ".audio") {
		removeStaleDiskCache(strings.TrimSuffix(audioPath, ".audio") + ".boundaries.json")
	}
}
