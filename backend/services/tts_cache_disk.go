package services

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"z-reader/backend/logger"
)

const (
	diskTTSCleanupMinInterval = 30 * time.Second
	diskTTSTouchMaxInterval   = 10 * time.Minute
)

type diskCacheEntry struct {
	size    int64
	modTime time.Time
}

func (r *ttsRuntimeState) ensureDiskIndexLocked(dir string) {
	if r.diskIndexLoaded && r.diskIndexDir == dir {
		return
	}
	r.diskIndexDir = dir
	r.diskIndex = make(map[string]diskCacheEntry)
	r.diskTotalBytes = 0
	r.diskIndexLoaded = true
	if dir == "" {
		return
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	now := time.Now()
	var boundaryKeys []string
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		name := entry.Name()
		if strings.HasPrefix(name, ".tts-audio-") || strings.HasPrefix(name, ".tts-bounds-") {
			if info, infoErr := entry.Info(); infoErr == nil && now.Sub(info.ModTime()) > time.Hour {
				removeStaleDiskCache(filepath.Join(dir, name))
			}
			continue
		}
		if strings.HasSuffix(name, ".boundaries.json") {
			boundaryKeys = append(boundaryKeys, strings.TrimSuffix(name, ".boundaries.json"))
			continue
		}
		if filepath.Ext(name) != ".audio" {
			continue
		}
		info, err := entry.Info()
		if err != nil {
			continue
		}
		key := strings.TrimSuffix(name, ".audio")
		audioPath := filepath.Join(dir, name)
		if now.Sub(info.ModTime()) > r.config.TTL || info.Size() <= 0 {
			removeStaleDiskCache(audioPath)
			removeDiskTTSBoundaries(audioPath)
			continue
		}
		r.diskIndex[key] = diskCacheEntry{size: info.Size(), modTime: info.ModTime()}
		r.diskTotalBytes += info.Size()
	}
	for _, key := range boundaryKeys {
		if _, ok := r.diskIndex[key]; !ok {
			removeStaleDiskCache(filepath.Join(dir, key+".boundaries.json"))
		}
	}
}

func (r *ttsRuntimeState) openDiskTTSCache(key string) (*os.File, os.FileInfo, bool) {
	dir := r.config.Dir
	if dir == "" {
		return nil, nil, false
	}

	r.diskIndexMu.Lock()
	r.ensureDiskIndexLocked(dir)
	meta, ok := r.diskIndex[key]
	if !ok {
		r.diskIndexMu.Unlock()
		return nil, nil, false
	}
	expired := time.Since(meta.modTime) > r.config.TTL || meta.size <= 0 || meta.size > int64(r.config.MaxBytes)
	if expired {
		delete(r.diskIndex, key)
		r.diskTotalBytes = max(0, r.diskTotalBytes-meta.size)
		r.diskIndexMu.Unlock()
		audioPath := diskTTSCachePath(r.config, key)
		removeStaleDiskCache(audioPath)
		removeDiskTTSBoundaries(audioPath)
		return nil, nil, false
	}
	r.diskIndexMu.Unlock()

	path := diskTTSCachePath(r.config, key)
	file, err := os.Open(path)
	if err != nil {
		r.removeDiskIndexEntry(dir, key)
		return nil, nil, false
	}
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() <= 0 ||
		info.Size() > int64(r.config.MaxBytes) || time.Since(info.ModTime()) > r.config.TTL {
		_ = file.Close()
		r.removeDiskIndexEntry(dir, key)
		return nil, nil, false
	}

	touchInterval := r.config.TTL / 4
	if touchInterval > diskTTSTouchMaxInterval {
		touchInterval = diskTTSTouchMaxInterval
	}
	if touchInterval <= 0 || time.Since(info.ModTime()) >= touchInterval {
		now := time.Now()
		if os.Chtimes(path, now, now) == nil {
			r.diskIndexMu.Lock()
			if r.diskIndexDir == dir {
				if cur, exists := r.diskIndex[key]; exists {
					cur.modTime = now
					r.diskIndex[key] = cur
				}
			}
			r.diskIndexMu.Unlock()
		}
	}
	return file, info, true
}

func (r *ttsRuntimeState) removeDiskIndexEntry(dir, key string) {
	r.diskIndexMu.Lock()
	if r.diskIndexDir == dir {
		if prev, ok := r.diskIndex[key]; ok {
			delete(r.diskIndex, key)
			r.diskTotalBytes = max(0, r.diskTotalBytes-prev.size)
		}
	}
	r.diskIndexMu.Unlock()
}

func (r *ttsRuntimeState) recordAndEvictDiskCache(key string, size int64, modTime time.Time) {
	dir := r.config.Dir
	if dir == "" {
		return
	}
	var toRemove []string
	r.diskIndexMu.Lock()
	r.ensureDiskIndexLocked(dir)
	if prev, ok := r.diskIndex[key]; ok {
		r.diskTotalBytes = max(0, r.diskTotalBytes-prev.size)
	}
	r.diskIndex[key] = diskCacheEntry{size: size, modTime: modTime}
	r.diskTotalBytes += size

	now := time.Now()
	if r.diskTotalBytes > int64(r.config.MaxBytes) || len(r.diskIndex) > r.config.MaxItems {
		targetBytes := (int64(r.config.MaxBytes)/100)*85 + ((int64(r.config.MaxBytes)%100)*85)/100
		targetItems := (r.config.MaxItems * 85) / 100
		if targetItems < 1 && r.config.MaxItems > 0 {
			targetItems = 1
		}
		type item struct {
			key     string
			size    int64
			modTime time.Time
		}
		items := make([]item, 0, len(r.diskIndex))
		for k, v := range r.diskIndex {
			if now.Sub(v.modTime) > r.config.TTL {
				delete(r.diskIndex, k)
				r.diskTotalBytes = max(0, r.diskTotalBytes-v.size)
				toRemove = append(toRemove, filepath.Join(dir, k+".audio"))
				continue
			}
			items = append(items, item{key: k, size: v.size, modTime: v.modTime})
		}
		if r.diskTotalBytes > targetBytes || len(r.diskIndex) > targetItems {
			slices.SortFunc(items, func(a, b item) int {
				return a.modTime.Compare(b.modTime)
			})
			for _, it := range items {
				if r.diskTotalBytes <= targetBytes && len(r.diskIndex) <= targetItems {
					break
				}
				delete(r.diskIndex, it.key)
				r.diskTotalBytes = max(0, r.diskTotalBytes-it.size)
				toRemove = append(toRemove, filepath.Join(dir, it.key+".audio"))
			}
		}
	}
	r.diskIndexMu.Unlock()

	for _, p := range toRemove {
		removeStaleDiskCache(p)
		removeDiskTTSBoundaries(p)
	}
}

func (r *ttsRuntimeState) commitDiskTTSCacheFile(key, tmpPath string, size int64) error {
	finalPath := diskTTSCachePath(r.config, key)
	if err := os.Rename(tmpPath, finalPath); err != nil {
		return err
	}
	r.recordAndEvictDiskCache(key, size, time.Now())
	return nil
}

func diskTTSCachePath(config ttsCacheConfig, key string) string {
	return filepath.Join(config.Dir, key+".audio")
}

func readDiskTTSCache(config ttsCacheConfig, key string) ([]byte, bool) {
	if config.Dir == "" {
		return nil, false
	}

	path := diskTTSCachePath(config, key)
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() <= 0 ||
		info.Size() > int64(config.MaxBytes) || time.Since(info.ModTime()) > config.TTL {
		return nil, false
	}
	file, err := os.Open(path)
	if err != nil {
		return nil, false
	}
	defer file.Close()
	current, err := file.Stat()
	if err != nil || !os.SameFile(info, current) || current.Size() != info.Size() {
		return nil, false
	}
	data := make([]byte, info.Size())
	if _, err := io.ReadFull(file, data); err != nil || len(data) == 0 {
		return nil, false
	}
	touchInterval := config.TTL / 4
	if touchInterval > diskTTSTouchMaxInterval {
		touchInterval = diskTTSTouchMaxInterval
	}
	if touchInterval <= 0 || time.Since(info.ModTime()) >= touchInterval {
		now := time.Now()
		_ = os.Chtimes(path, now, now)
	}
	return data, true
}

func shouldPersistDiskTTSCache(config ttsCacheConfig, data []byte) bool {
	return config.Dir != "" && len(data) > 0 && len(data) <= config.MaxBytes
}

func writeDiskTTSCacheFile(config ttsCacheConfig, key string, data []byte) error {
	if !shouldPersistDiskTTSCache(config, data) {
		return nil
	}

	tmp, err := os.CreateTemp(config.Dir, ".tts-audio-*")
	if errors.Is(err, os.ErrNotExist) {
		if mkErr := os.MkdirAll(config.Dir, 0700); mkErr != nil {
			return mkErr
		}
		tmp, err = os.CreateTemp(config.Dir, ".tts-audio-*")
	}
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	_, writeErr := tmp.Write(data)
	if err := errors.Join(writeErr, tmp.Close()); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), diskTTSCachePath(config, key))
}

func writeDiskTTSCache(config ttsCacheConfig, key string, data []byte) error {
	if err := writeDiskTTSCacheFile(config, key, data); err != nil {
		return err
	}
	if shouldPersistDiskTTSCache(config, data) {
		cleanupDiskTTSCache(config)
	}
	return nil
}

func (r *ttsRuntimeState) maybeCleanupDiskTTSCache() {
	if r.config.Dir == "" {
		return
	}
	stride := uint64(max(1, r.config.MaxItems/8))
	writes := r.diskWrites.Add(1)

	r.cleanupMu.Lock()
	if r.cleanupRunning {
		r.cleanupMu.Unlock()
		return
	}
	dueByCount := writes%stride == 0
	dueByTime := r.lastCleanup.IsZero() || time.Since(r.lastCleanup) >= diskTTSCleanupMinInterval
	if !dueByCount && !dueByTime {
		r.cleanupMu.Unlock()
		return
	}
	r.cleanupRunning = true
	r.cleanupMu.Unlock()

	defer func() {
		r.cleanupMu.Lock()
		r.lastCleanup = time.Now()
		r.cleanupRunning = false
		r.cleanupMu.Unlock()
	}()

	cleanupDiskTTSCache(r.config)
}

func cleanupDiskTTSCache(config ttsCacheConfig) {
	if config.Dir == "" {
		return
	}

	entries, err := os.ReadDir(config.Dir)
	if err != nil {
		return
	}

	var total int64
	type fileInfo struct {
		path    string
		size    int64
		modTime time.Time
	}
	files := make([]fileInfo, 0, len(entries))

	now := time.Now()
	liveKeys := make(map[string]struct{}, len(entries))
	var boundaryKeys []string
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		name := entry.Name()
		if strings.HasPrefix(name, ".tts-audio-") || strings.HasPrefix(name, ".tts-bounds-") {
			if info, infoErr := entry.Info(); infoErr == nil && now.Sub(info.ModTime()) > time.Hour {
				removeStaleDiskCache(filepath.Join(config.Dir, name))
			}
			continue
		}
		if strings.HasSuffix(name, ".boundaries.json") {
			boundaryKeys = append(boundaryKeys, strings.TrimSuffix(name, ".boundaries.json"))
			continue
		}
		if filepath.Ext(name) != ".audio" {
			continue
		}
		info, err := entry.Info()
		if err != nil {
			continue
		}
		path := filepath.Join(config.Dir, name)
		if now.Sub(info.ModTime()) > config.TTL {
			removeStaleDiskCache(path)
			removeDiskTTSBoundaries(path)
			continue
		}
		liveKeys[strings.TrimSuffix(name, ".audio")] = struct{}{}
		total += info.Size()
		files = append(files, fileInfo{path: path, size: info.Size(), modTime: info.ModTime()})
	}
	for _, key := range boundaryKeys {
		if _, ok := liveKeys[key]; !ok {
			removeStaleDiskCache(filepath.Join(config.Dir, key+".boundaries.json"))
		}
	}

	if total <= int64(config.MaxBytes) && len(files) <= config.MaxItems {
		return
	}

	// Evict down to an 85% low watermark to avoid thrashing on every subsequent write.
	targetBytes := (int64(config.MaxBytes)/100)*85 + ((int64(config.MaxBytes)%100)*85)/100
	targetItems := (config.MaxItems * 85) / 100
	if targetItems < 1 && config.MaxItems > 0 {
		targetItems = 1
	}

	// 按修改时间升序排序（最旧的在前），使用 O(n log n) 排序
	slices.SortFunc(files, func(a, b fileInfo) int {
		return a.modTime.Compare(b.modTime)
	})

	remaining := len(files)
	for _, file := range files {
		if total <= targetBytes && remaining <= targetItems {
			break
		}
		removeStaleDiskCache(file.path)
		removeDiskTTSBoundaries(file.path)
		total -= file.size
		remaining--
	}
}

func removeStaleDiskCache(path string) {
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		logger.Warn("Failed to remove TTS disk cache", "path", path, "error", err)
	}
}

// ClearTTSCache removes only Z Reader audio and timing files in the configured directory.
func ClearTTSCache() error {
	r := getTTSRuntime()
	if !r.cacheUse.TryLock() {
		return ErrTTSBusy
	}
	defer r.cacheUse.Unlock()
	r.waitDiskWrites()
	r.cache.mutex.Lock()
	clear(r.cache.items)
	r.cache.order.Init()
	r.cache.bytes = 0
	r.cache.mutex.Unlock()

	r.diskIndexMu.Lock()
	defer r.diskIndexMu.Unlock()
	r.diskIndexLoaded = false
	r.diskIndex = nil
	r.diskTotalBytes = 0
	dir := r.config.Dir
	if dir == "" {
		return nil
	}
	entries, err := os.ReadDir(dir)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	var failures error
	for _, entry := range entries {
		name := entry.Name()
		key, audio := strings.CutSuffix(name, ".audio")
		if !audio {
			var bounds bool
			key, bounds = strings.CutSuffix(name, ".boundaries.json")
			if !bounds {
				continue
			}
		}
		if !isValidTTSCacheKey(key) || !entry.Type().IsRegular() {
			continue
		}
		if err := os.Remove(filepath.Join(dir, name)); err != nil && !errors.Is(err, os.ErrNotExist) {
			failures = errors.Join(failures, err)
		}
	}
	return failures
}
