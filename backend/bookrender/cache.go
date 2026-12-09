package bookrender

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	defaultRenderCacheMaxBytes int64 = 512 * 1024 * 1024
	cacheSchemaVersion               = "v5"
	staleTempFileAge                 = 10 * time.Minute
	cacheRescanInterval              = time.Minute
)

// SchemaVersion returns the current render cache schema version for HTTP ETag and cache key alignment.
func SchemaVersion() string {
	return cacheSchemaVersion
}

type diskCache struct {
	dir      string
	maxBytes int64

	evictMu      sync.Mutex
	evictRunning bool
	scannedAt    time.Time
	scannedBytes int64
	writtenBytes int64
	stopCh       chan struct{}
	closeOnce    sync.Once
	wg           sync.WaitGroup
}

func newDiskCache(dir string, maxBytes int64) *diskCache {
	if maxBytes <= 0 {
		maxBytes = defaultRenderCacheMaxBytes
	}
	return &diskCache{
		dir:      dir,
		maxBytes: maxBytes,
		stopCh:   make(chan struct{}),
	}
}

func (c *diskCache) Close() {
	if c == nil {
		return
	}
	c.closeOnce.Do(func() {
		c.evictMu.Lock()
		close(c.stopCh)
		c.evictMu.Unlock()
	})
	c.wg.Wait()
}

func (c *diskCache) enabled() bool {
	return c != nil && strings.TrimSpace(c.dir) != ""
}

func bookCacheKey(bookID, contentHash string, size int64, modTime time.Time) string {
	safeID := sanitizeCacheSegment(bookID)
	tag := strings.TrimSpace(contentHash)
	if len(tag) > 16 {
		tag = tag[:16]
	}
	if tag == "" {
		sum := sha256.Sum256([]byte(fmt.Sprintf("%d:%d", size, modTime.UnixNano())))
		tag = hex.EncodeToString(sum[:8])
	}
	tag = sanitizeCacheSegment(tag)
	return fmt.Sprintf("%s.%s.%s", safeID, cacheSchemaVersion, tag)
}

func sanitizeCacheSegment(raw string) string {
	var b strings.Builder
	b.Grow(len(raw))
	for _, r := range raw {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9', r == '-', r == '_':
			b.WriteRune(r)
		default:
			b.WriteByte('_')
		}
	}
	if b.Len() == 0 {
		return "book"
	}
	return b.String()
}

func (c *diskCache) entryPath(bookKey, filename string) string {
	return filepath.Join(c.dir, bookKey, filename)
}

func (c *diskCache) ReadBytes(bookKey, filename string) ([]byte, bool) {
	return c.readBytes(bookKey, filename, true)
}

func (c *diskCache) readBytes(bookKey, filename string, touch bool) ([]byte, bool) {
	if !c.enabled() {
		return nil, false
	}
	target := c.entryPath(bookKey, filename)
	data, err := os.ReadFile(target)
	if err != nil {
		return nil, false
	}
	if touch {
		now := time.Now()
		_ = os.Chtimes(target, now, now)
	}
	return data, true
}

func (c *diskCache) WriteBytes(bookKey, filename string, data []byte) error {
	if !c.enabled() {
		return nil
	}
	bookDir := filepath.Join(c.dir, bookKey)
	if err := os.MkdirAll(bookDir, 0755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(bookDir, ".tmp-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	target := filepath.Join(bookDir, filename)
	if err := os.Rename(tmpName, target); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	c.scheduleEviction(int64(len(data)))
	return nil
}

func (c *diskCache) ReadJSON(bookKey, filename string, dst any) bool {
	return c.readJSON(bookKey, filename, dst, true)
}

// ReadSearchJSON leaves the eviction order unchanged during a full-book scan.
func (c *diskCache) ReadSearchJSON(bookKey, filename string, dst any) bool {
	return c.readJSON(bookKey, filename, dst, false)
}

func (c *diskCache) readJSON(bookKey, filename string, dst any, touch bool) bool {
	data, ok := c.readBytes(bookKey, filename, touch)
	if !ok {
		return false
	}
	return json.Unmarshal(data, dst) == nil
}

func (c *diskCache) WriteJSON(bookKey, filename string, value any) error {
	if !c.enabled() {
		return nil
	}
	var data bytes.Buffer
	encoder := json.NewEncoder(&data)
	// These files are decoded by the engine before any response is serialized.
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(value); err != nil {
		return err
	}
	return c.WriteBytes(bookKey, filename, data.Bytes())
}

func (c *diskCache) PurgeBook(bookID string) error {
	if !c.enabled() {
		return nil
	}
	safeID := sanitizeCacheSegment(bookID)
	dotPrefix := safeID + "."
	legacyPrefix := safeID + "-v"
	entries, err := os.ReadDir(c.dir)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	var firstErr error
	for _, entry := range entries {
		name := entry.Name()
		if !strings.HasPrefix(name, dotPrefix) && !strings.HasPrefix(name, legacyPrefix) {
			continue
		}
		if err := os.RemoveAll(filepath.Join(c.dir, name)); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}

func (c *diskCache) scheduleEviction(writtenBytes int64) {
	c.evictMu.Lock()
	select {
	case <-c.stopCh:
		c.evictMu.Unlock()
		return
	default:
	}
	c.writtenBytes += writtenBytes
	if c.evictRunning ||
		(c.writtenBytes <= c.maxBytes-c.scannedBytes && time.Since(c.scannedAt) < cacheRescanInterval) {
		c.evictMu.Unlock()
		return
	}
	c.evictRunning = true
	c.writtenBytes = 0
	c.wg.Add(1)
	c.evictMu.Unlock()

	go func() {
		defer c.wg.Done()
		for {
			remainingBytes := c.evictOnce()
			c.evictMu.Lock()
			c.scannedAt = time.Now()
			c.scannedBytes = remainingBytes
			select {
			case <-c.stopCh:
				c.evictRunning = false
				c.evictMu.Unlock()
				return
			default:
			}
			if c.writtenBytes == 0 || c.writtenBytes <= c.maxBytes-c.scannedBytes {
				c.evictRunning = false
				c.evictMu.Unlock()
				return
			}
			c.writtenBytes = 0
			c.evictMu.Unlock()
		}
	}()
}

type cachedFileEntry struct {
	path    string
	size    int64
	modTime time.Time
}

func (c *diskCache) evictOnce() int64 {
	if !c.enabled() || c.maxBytes <= 0 {
		return 0
	}
	var files []cachedFileEntry
	var totalBytes int64
	now := time.Now()
	_ = filepath.WalkDir(c.dir, func(path string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		info, statErr := d.Info()
		if statErr != nil || !info.Mode().IsRegular() {
			return nil
		}
		if strings.HasPrefix(d.Name(), ".tmp-") {
			if now.Sub(info.ModTime()) > staleTempFileAge {
				_ = os.Remove(path)
			}
			return nil
		}
		files = append(files, cachedFileEntry{
			path:    path,
			size:    info.Size(),
			modTime: info.ModTime(),
		})
		totalBytes += info.Size()
		return nil
	})

	if totalBytes <= c.maxBytes {
		return totalBytes
	}

	// Evict oldest files down to 85% of maxBytes to avoid thrashing on every write.
	targetBytes := (c.maxBytes * 85) / 100
	sort.Slice(files, func(i, j int) bool {
		return files[i].modTime.Before(files[j].modTime)
	})
	for _, f := range files {
		if totalBytes <= targetBytes {
			break
		}
		if err := os.Remove(f.path); err == nil {
			totalBytes -= f.size
			dir := filepath.Dir(f.path)
			if dir != c.dir {
				_ = os.Remove(dir) // Only removes if empty.
			}
		}
	}
	return totalBytes
}
