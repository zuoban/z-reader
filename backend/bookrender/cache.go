package bookrender

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	defaultRenderCacheMaxBytes int64 = 512 * 1024 * 1024
	cacheSchemaVersion               = "v7"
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

var (
	cacheIDPattern  = regexp.MustCompile(`^[a-z0-9_-]{1,100}$`)
	cacheKeyPattern = regexp.MustCompile(`^([a-z0-9_-]{1,100}|~[0-9a-f]{32})\.(?:v6|` +
		cacheSchemaVersion + `)\.[0-9a-f]{32}$`)
	legacyCacheKey   = regexp.MustCompile(`^([\w-]+)(?:\.v[3-5]\.|-v[12]-)[a-f0-9]{16}$`)
	cacheFilePattern = regexp.MustCompile(`^(?:manifest\.json|sec-\d+(?:-search)?\.json|` +
		`pdf-p\d+(?:-text\.json|-w\d+\.png))$`)
	cacheTempPattern = regexp.MustCompile(`^\.tmp-(?:[0-9]{1,10}|[A-Z2-7]{26,})$`)
)

func cacheDigest(value string) string {
	sum := sha256.Sum256([]byte(value))
	return hex.EncodeToString(sum[:16])
}

func cacheBookID(id string) string {
	if cacheIDPattern.MatchString(id) {
		return id
	}
	return "~" + cacheDigest(id)
}

func BookVersionTag(contentHash string, size int64, modTime time.Time) string {
	if strings.TrimSpace(contentHash) != "" {
		return cacheDigest("hash:" + contentHash)
	}
	return cacheDigest(fmt.Sprintf("stat:%d:%d", size, modTime.UnixNano()))
}

func bookCacheKey(bookID, contentHash string, size int64, modTime time.Time) string {
	return cacheBookID(bookID) + "." + cacheSchemaVersion + "." + BookVersionTag(contentHash, size, modTime)
}

func (c *diskCache) openRoot(create bool) (*os.Root, error) {
	dir := filepath.Clean(c.dir)
	if create {
		if err := os.MkdirAll(dir, 0700); err != nil {
			return nil, err
		}
	}
	return openCacheDir(nil, dir)
}

func openCacheDir(parent *os.Root, path string) (*os.Root, error) {
	lstat, open := os.Lstat, os.OpenRoot
	if parent != nil {
		lstat, open = parent.Lstat, parent.OpenRoot
	}
	info, err := lstat(path)
	if err != nil {
		return nil, err
	}
	if !info.IsDir() {
		return nil, fs.ErrInvalid
	}
	dir, err := open(path)
	if err != nil {
		return nil, err
	}
	opened, err := dir.Stat(".")
	if err != nil || !os.SameFile(info, opened) {
		_ = dir.Close()
		return nil, fs.ErrInvalid
	}
	return dir, nil
}

func (c *diskCache) openEntryDir(key, filename string, create bool) (*os.Root, error) {
	if !cacheKeyPattern.MatchString(key) || !cacheFilePattern.MatchString(filename) {
		return nil, fs.ErrInvalid
	}
	root, err := c.openRoot(create)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	if create {
		if err := root.Mkdir(key, 0700); err != nil && !os.IsExist(err) {
			return nil, err
		}
	}
	return openCacheDir(root, key)
}

func (c *diskCache) readEntry(bookKey, filename string, touch bool, valid func([]byte) bool) ([]byte, bool) {
	if !c.enabled() {
		return nil, false
	}
	dir, err := c.openEntryDir(bookKey, filename, false)
	if err != nil {
		return nil, false
	}
	defer dir.Close()
	info, err := dir.Lstat(filename)
	if err != nil || !info.Mode().IsRegular() || info.Size() <= 0 ||
		info.Size() > c.maxBytes || info.Size() > math.MaxInt {
		return nil, false
	}
	file, err := dir.Open(filename)
	if err != nil {
		return nil, false
	}
	defer file.Close()
	opened, err := file.Stat()
	if err != nil || !os.SameFile(info, opened) || info.Size() != opened.Size() {
		return nil, false
	}
	data := make([]byte, info.Size())
	if _, err := io.ReadFull(file, data); err != nil || (valid != nil && !valid(data)) {
		return nil, false
	}
	if touch {
		if current, err := dir.Lstat(filename); err == nil && os.SameFile(info, current) {
			now := time.Now()
			_ = dir.Chtimes(filename, now, now)
		}
	}
	return data, true
}

func (c *diskCache) WriteBytes(bookKey, filename string, data []byte) error {
	if !c.enabled() || len(data) == 0 || int64(len(data)) > c.maxBytes {
		return nil
	}
	dir, err := c.openEntryDir(bookKey, filename, true)
	if err != nil {
		return err
	}
	defer dir.Close()
	tmpName := ".tmp-" + rand.Text()
	tmp, err := dir.OpenFile(tmpName, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	_, writeErr := tmp.Write(data)
	err = errors.Join(writeErr, tmp.Close())
	if err == nil {
		err = dir.Rename(tmpName, filename)
	}
	if err != nil {
		_ = dir.Remove(tmpName)
		return err
	}
	c.scheduleEviction(int64(len(data)))
	return nil
}

// ReadSearchJSON leaves the eviction order unchanged during a full-book scan.
func (c *diskCache) ReadSearchJSON(bookKey, filename string, dst any) bool {
	return c.readJSON(bookKey, filename, dst, false, nil)
}

func (c *diskCache) readJSON(bookKey, filename string, dst any, touch bool, valid func() bool) bool {
	_, ok := c.readEntry(bookKey, filename, touch, func(data []byte) bool {
		return !bytes.Equal(bytes.TrimSpace(data), []byte("null")) &&
			json.Unmarshal(data, dst) == nil && (valid == nil || valid())
	})
	return ok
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
	root, err := c.openRoot(false)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	defer root.Close()
	return walkCache(root, cacheBookID(bookID), func(dir *os.Root, entry cachedFileEntry) error {
		return dir.Remove(entry.name)
	})
}

func (c *diskCache) scheduleEviction(writtenBytes int64) {
	c.evictMu.Lock()
	select {
	case <-c.stopCh:
		c.evictMu.Unlock()
		return
	default:
	}
	c.writtenBytes += min(writtenBytes, math.MaxInt64-c.writtenBytes)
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
	key  string
	name string
	info os.FileInfo
}

func walkCache(root *os.Root, onlyBook string, visit func(*os.Root, cachedFileEntry) error) error {
	books, err := fs.ReadDir(root.FS(), ".")
	if err != nil {
		return err
	}
	var firstErr error
	for _, book := range books {
		if !book.IsDir() {
			continue
		}
		key := book.Name()
		match := cacheKeyPattern.FindStringSubmatch(key)
		if match == nil {
			match = legacyCacheKey.FindStringSubmatch(key)
		}
		if match == nil || (onlyBook != "" && match[1] != onlyBook) {
			continue
		}
		err := visitBookCache(root, key, visit)
		if err == nil && onlyBook != "" {
			_ = root.Remove(key)
		}
		if err != nil && !os.IsNotExist(err) && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}

func visitBookCache(root *os.Root, key string, visit func(*os.Root, cachedFileEntry) error) error {
	dir, err := openCacheDir(root, key)
	if err != nil {
		return err
	}
	defer dir.Close()
	files, err := fs.ReadDir(dir.FS(), ".")
	if err != nil {
		return err
	}
	now := time.Now()
	for _, file := range files {
		name := file.Name()
		temp := cacheTempPattern.MatchString(name)
		if !temp && !cacheFilePattern.MatchString(name) {
			continue
		}
		info, err := dir.Lstat(name)
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			return err
		}
		if !info.Mode().IsRegular() {
			continue
		}
		if temp {
			if now.Sub(info.ModTime()) > staleTempFileAge {
				_ = dir.Remove(name)
			}
			continue
		}
		if err := visit(dir, cachedFileEntry{key, name, info}); err != nil && !os.IsNotExist(err) {
			return err
		}
	}
	return nil
}

func (c *diskCache) evictOnce() int64 {
	if !c.enabled() || c.maxBytes <= 0 {
		return 0
	}
	root, err := c.openRoot(false)
	if err != nil {
		return 0
	}
	defer root.Close()
	var files []cachedFileEntry
	var totalBytes int64
	_ = walkCache(root, "", func(_ *os.Root, entry cachedFileEntry) error {
		files = append(files, entry)
		totalBytes += min(entry.info.Size(), math.MaxInt64-totalBytes)
		return nil
	})

	if totalBytes <= c.maxBytes {
		return totalBytes
	}

	// Evict oldest files down to 85% of maxBytes to avoid thrashing on every write.
	targetBytes := c.maxBytes/100*85 + c.maxBytes%100*85/100
	sort.Slice(files, func(left, right int) bool {
		return files[left].info.ModTime().Before(files[right].info.ModTime())
	})
	for _, entry := range files {
		if totalBytes <= targetBytes {
			break
		}
		if entry.evict(root) {
			totalBytes -= entry.info.Size()
		}
	}
	return totalBytes
}

func (entry cachedFileEntry) evict(root *os.Root) bool {
	dir, err := openCacheDir(root, entry.key)
	if err != nil {
		return false
	}
	defer dir.Close()
	current, err := dir.Lstat(entry.name)
	if err != nil || !os.SameFile(entry.info, current) ||
		!current.ModTime().Equal(entry.info.ModTime()) || current.Size() != entry.info.Size() {
		return false
	}
	if err := dir.Remove(entry.name); err != nil {
		return os.IsNotExist(err)
	}
	_ = root.Remove(entry.key)
	return true
}
