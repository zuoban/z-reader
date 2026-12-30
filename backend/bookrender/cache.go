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
	"strings"
	"sync"
	"time"

	"z-reader/backend/telemetry"
)

const (
	defaultRenderCacheMaxBytes int64 = 512 * 1024 * 1024
	cacheSchemaVersion               = "v7"
	staleTempFileAge                 = 10 * time.Minute
	cacheRescanInterval              = 10 * time.Minute
	cacheTouchInterval               = 10 * time.Minute

	maxManifestDiskBytes      int64 = 16 * 1024 * 1024
	maxSectionDiskBytes       int64 = 64 * 1024 * 1024
	maxSectionSearchDiskBytes int64 = 32 * 1024 * 1024
	maxPDFTextDiskBytes       int64 = 16 * 1024 * 1024
	maxPDFImageDiskBytes      int64 = maxResourceBytes
	maxCBZImageDiskBytes      int64 = maxResourceBytes
	maxMOBIIndexDiskBytes     int64 = mobiIndexMaxFileBytes
	maxSearchIndexDiskBytes   int64 = searchIndexHeaderSize + searchFilterBytes + searchIndexSlots*(1+searchFilterBytes)
)

func maxCacheFileBytes(filename string, cacheMax int64) int64 {
	if cacheMax <= 0 {
		return 0
	}
	limit := cacheMax
	switch {
	case filename == mobiIndexFilename:
		limit = maxMOBIIndexDiskBytes
	case filename == searchIndexFilename:
		limit = maxSearchIndexDiskBytes
	case filename == "manifest.json":
		limit = maxManifestDiskBytes
	case strings.HasPrefix(filename, "sec-") && strings.HasSuffix(filename, "-search.json"):
		limit = maxSectionSearchDiskBytes
	case strings.HasPrefix(filename, "sec-") && strings.HasSuffix(filename, ".json"):
		limit = maxSectionDiskBytes
	case strings.HasPrefix(filename, "pdf-p") && strings.HasSuffix(filename, ".png"):
		limit = maxPDFImageDiskBytes
	case strings.HasPrefix(filename, "pdf-p") && (strings.HasSuffix(filename, "-text.json") || strings.HasSuffix(filename, "-search.json")):
		limit = maxPDFTextDiskBytes
	case strings.HasPrefix(filename, "cbz-p"):
		limit = maxCBZImageDiskBytes
	}
	return min(cacheMax, limit)
}

// SchemaVersion returns the current render cache schema version for HTTP ETag and cache key alignment.
func SchemaVersion() string {
	return cacheSchemaVersion
}

type diskCache struct {
	dir      string
	maxBytes int64

	rootMu   sync.RWMutex
	root     *os.Root
	rootInfo os.FileInfo
	rootPath string

	evictMu      sync.Mutex
	evictRunning bool
	scannedAt    time.Time
	scannedBytes int64
	writtenBytes int64
	stopCh       chan struct{}
	closeOnce    sync.Once
	wg           sync.WaitGroup

	ledger    *diskCacheLedger
	evictOpMu sync.Mutex

	touchMu      sync.Mutex
	touchCh      chan ledgerEntryKey
	touchRunning bool
}

func newDiskCache(dir string, maxBytes int64) *diskCache {
	if maxBytes <= 0 {
		maxBytes = defaultRenderCacheMaxBytes
	}
	return &diskCache{
		dir:      dir,
		maxBytes: maxBytes,
		stopCh:   make(chan struct{}),
		ledger:   newDiskCacheLedger(),
	}
}

func (c *diskCache) Close() {
	if c == nil {
		return
	}
	c.closeOnce.Do(func() {
		c.evictMu.Lock()
		c.touchMu.Lock()
		close(c.stopCh)
		c.touchMu.Unlock()
		c.evictMu.Unlock()
	})
	c.wg.Wait()
	c.flushLedger()
	c.rootMu.Lock()
	if c.root != nil {
		_ = c.root.Close()
		c.root = nil
		c.rootInfo = nil
		c.rootPath = ""
	}
	c.rootMu.Unlock()
}

func (c *diskCache) enabled() bool {
	return c != nil && strings.TrimSpace(c.dir) != ""
}

var (
	cacheIDPattern  = regexp.MustCompile(`^[a-z0-9_-]{1,100}$`)
	cacheKeyPattern = regexp.MustCompile(`^([a-z0-9_-]{1,100}|~[0-9a-f]{32})\.(?:v6|` +
		cacheSchemaVersion + `)\.[0-9a-f]{32}$`)
	legacyCacheKey   = regexp.MustCompile(`^([\w-]+)(?:\.v[3-5]\.|-v[12]-)[a-f0-9]{16}$`)
	cacheFilePattern = regexp.MustCompile(`^(?:manifest\.json|search-index\.bin|mobi-index\.bin|sec-\d+(?:-search)?\.json|` +
		`pdf-p\d+(?:-(?:text|search)\.json|-w\d+\.png)|` +
		`cbz-p\d+(?:-w\d+)?\.(?:jpg|jpeg|png|gif|webp|img))$`)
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

func (c *diskCache) borrowRoot(create bool, fn func(*os.Root) error) error {
	dir := filepath.Clean(c.dir)
	info, err := os.Lstat(dir)
	if err != nil {
		if !create || !os.IsNotExist(err) {
			return err
		}
		if mkErr := os.MkdirAll(dir, 0700); mkErr != nil {
			return mkErr
		}
		info, err = os.Lstat(dir)
		if err != nil {
			return err
		}
	}
	if !info.IsDir() {
		return fs.ErrInvalid
	}

	c.rootMu.RLock()
	if c.root != nil && c.rootPath == dir && os.SameFile(c.rootInfo, info) {
		root := c.root
		err = fn(root)
		c.rootMu.RUnlock()
		return err
	}
	c.rootMu.RUnlock()

	c.rootMu.Lock()
	if c.root != nil && (c.rootPath != dir || !os.SameFile(c.rootInfo, info)) {
		_ = c.root.Close()
		c.root = nil
		c.rootInfo = nil
		c.rootPath = ""
	}
	if c.root == nil {
		opened, openErr := os.OpenRoot(dir)
		if openErr != nil {
			c.rootMu.Unlock()
			return openErr
		}
		stat, statErr := opened.Stat(".")
		if statErr != nil || !os.SameFile(info, stat) {
			_ = opened.Close()
			c.rootMu.Unlock()
			return fs.ErrInvalid
		}
		c.root = opened
		c.rootInfo = stat
		c.rootPath = dir
	}
	root := c.root
	c.rootMu.Unlock()

	c.rootMu.RLock()
	if c.root != root {
		c.rootMu.RUnlock()
		return c.borrowRoot(create, fn)
	}
	err = fn(root)
	c.rootMu.RUnlock()
	return err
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

func (c *diskCache) withEntryDir(key, filename string, create bool, fn func(*os.Root) error) error {
	if !cacheKeyPattern.MatchString(key) || !cacheFilePattern.MatchString(filename) {
		return fs.ErrInvalid
	}
	return c.withValidatedEntryDir(key, create, fn)
}

func (c *diskCache) withValidatedEntryDir(key string, create bool, fn func(*os.Root) error) error {
	var dir *os.Root
	err := c.borrowRoot(create, func(root *os.Root) error {
		opened, err := openCacheDir(root, key)
		if err != nil {
			if !create || !os.IsNotExist(err) {
				return err
			}
			if mkErr := root.Mkdir(key, 0700); mkErr != nil && !os.IsExist(mkErr) {
				return mkErr
			}
			opened, err = openCacheDir(root, key)
			if err != nil {
				return err
			}
		}
		dir = opened
		return nil
	})
	if err != nil {
		return err
	}
	defer dir.Close()
	return fn(dir)
}

func (c *diskCache) readFromDir(dir *os.Root, filename string, touch bool, valid func([]byte) bool) ([]byte, bool) {
	var check func([]byte, os.FileInfo) bool
	if valid != nil {
		check = func(data []byte, _ os.FileInfo) bool {
			return valid(data)
		}
	}
	data, _, ok := c.readFromDirWithInfo(dir, filename, touch, check)
	return data, ok
}

func (c *diskCache) readFromDirWithInfo(dir *os.Root, filename string, touch bool, valid func([]byte, os.FileInfo) bool) ([]byte, os.FileInfo, bool) {
	data, opened, _, ok := c.readFromDirWithTouch(dir, filename, touch, valid)
	return data, opened, ok
}

func (c *diskCache) readFromDirWithTouch(dir *os.Root, filename string, touch bool, valid func([]byte, os.FileInfo) bool) ([]byte, os.FileInfo, bool, bool) {
	limit := maxCacheFileBytes(filename, c.maxBytes)
	info, err := dir.Lstat(filename)
	if err != nil || !info.Mode().IsRegular() || info.Size() <= 0 ||
		info.Size() > limit || info.Size() > math.MaxInt {
		return nil, nil, false, false
	}
	file, err := dir.Open(filename)
	if err != nil {
		return nil, nil, false, false
	}
	defer file.Close()
	opened, err := file.Stat()
	if err != nil || !os.SameFile(info, opened) || info.Size() != opened.Size() || opened.Size() > limit {
		return nil, nil, false, false
	}
	data := make([]byte, info.Size())
	if _, err := io.ReadFull(file, data); err != nil || (valid != nil && !valid(data, opened)) {
		return nil, nil, false, false
	}
	touched := false
	if touch {
		now := time.Now()
		if now.Sub(opened.ModTime()) >= cacheTouchInterval {
			if current, err := dir.Lstat(filename); err == nil && os.SameFile(info, current) {
				if err := dir.Chtimes(filename, now, now); err == nil {
					if updated, statErr := dir.Lstat(filename); statErr == nil && os.SameFile(info, updated) {
						opened = updated
						touched = true
					}
				}
			}
		}
	}
	return data, opened, touched, true
}

func (c *diskCache) readEntry(bookKey, filename string, touch bool, valid func([]byte) bool) ([]byte, bool) {
	var check func([]byte, os.FileInfo) bool
	if valid != nil {
		check = func(data []byte, _ os.FileInfo) bool {
			return valid(data)
		}
	}
	data, _, ok := c.readEntryWithInfo(bookKey, filename, touch, check)
	return data, ok
}

func (c *diskCache) readEntryWithInfo(bookKey, filename string, touch bool, valid func([]byte, os.FileInfo) bool) ([]byte, os.FileInfo, bool) {
	if !c.enabled() {
		return nil, nil, false
	}
	var (
		data    []byte
		opened  os.FileInfo
		touched bool
		ok      bool
	)
	_ = c.withEntryDir(bookKey, filename, false, func(dir *os.Root) error {
		data, opened, touched, ok = c.readFromDirWithTouch(dir, filename, touch, valid)
		return nil
	})
	if ok && touched && opened != nil {
		c.recordTouch(bookKey, filename, opened)
	}
	telemetry.ObserveRenderCache(ok)
	return data, opened, ok
}

// withBookReader holds a single validated book directory handle across a batch of reads.
// The callback runs without holding rootMu so writes/eviction/Close inside or alongside it cannot deadlock.
func (c *diskCache) withBookReader(bookKey string, fn func(*diskCacheBookReader)) {
	if !c.enabled() || !cacheKeyPattern.MatchString(bookKey) {
		fn(nil)
		return
	}
	var dir *os.Root
	_ = c.borrowRoot(false, func(root *os.Root) error {
		opened, err := openCacheDir(root, bookKey)
		if err != nil {
			return err
		}
		dir = opened
		return nil
	})
	if dir == nil {
		fn(nil)
		return
	}
	defer dir.Close()
	fn(&diskCacheBookReader{cache: c, dir: dir})
}

type diskCacheBookReader struct {
	cache *diskCache
	dir   *os.Root
}

func (r *diskCacheBookReader) statFile(filename string) (os.FileInfo, bool) {
	if r == nil || !cacheFilePattern.MatchString(filename) {
		return nil, false
	}
	limit := maxCacheFileBytes(filename, r.cache.maxBytes)
	info, err := r.dir.Lstat(filename)
	if err != nil || !info.Mode().IsRegular() || info.Size() <= 0 ||
		info.Size() > limit || info.Size() > math.MaxInt {
		return nil, false
	}
	return info, true
}

func (r *diskCacheBookReader) readSearchJSONWithStat(filename string, info os.FileInfo, dst any) (result os.FileInfo, hit bool) {
	defer func() { telemetry.ObserveRenderCache(hit) }()
	if r == nil || info == nil || !cacheFilePattern.MatchString(filename) {
		return nil, false
	}
	limit := maxCacheFileBytes(filename, r.cache.maxBytes)
	file, err := r.dir.Open(filename)
	if err != nil {
		return nil, false
	}
	defer file.Close()
	opened, err := file.Stat()
	if err != nil || !os.SameFile(info, opened) || info.Size() != opened.Size() || opened.Size() > limit {
		return nil, false
	}
	data := make([]byte, info.Size())
	if _, err := io.ReadFull(file, data); err != nil {
		return nil, false
	}
	if bytes.Equal(bytes.TrimSpace(data), []byte("null")) || json.Unmarshal(data, dst) != nil {
		return nil, false
	}
	return opened, true
}

func (r *diskCacheBookReader) readSearchJSONWithInfo(filename string, dst any) (result os.FileInfo, hit bool) {
	info, ok := r.statFile(filename)
	if !ok {
		telemetry.ObserveRenderCache(false)
		return nil, false
	}
	return r.readSearchJSONWithStat(filename, info, dst)
}

func (r *diskCacheBookReader) readSearchJSON(filename string, dst any) bool {
	_, ok := r.readSearchJSONWithInfo(filename, dst)
	return ok
}

func (c *diskCache) WriteBytes(bookKey, filename string, data []byte) error {
	_, err := c.writeBytesWithInfo(bookKey, filename, data)
	return err
}

func (c *diskCache) writeBytesWithInfo(bookKey, filename string, data []byte) (os.FileInfo, error) {
	if !c.enabled() || len(data) == 0 {
		return nil, nil
	}
	if !cacheKeyPattern.MatchString(bookKey) || !cacheFilePattern.MatchString(filename) {
		return nil, fs.ErrInvalid
	}
	if int64(len(data)) > maxCacheFileBytes(filename, c.maxBytes) {
		return nil, nil
	}
	var (
		writtenInfo os.FileInfo
		statErr     error
		mutated     bool
	)
	err := c.withValidatedEntryDir(bookKey, true, func(dir *os.Root) error {
		c.ensureLedgerLoadedWithOptions(false)
		tmpName := ".tmp-" + rand.Text()
		tmp, err := dir.OpenFile(tmpName, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
		if err != nil {
			return err
		}
		_, writeErr := tmp.Write(data)
		if writeErr == nil {
			writtenInfo, statErr = tmp.Stat()
		}
		err = errors.Join(writeErr, tmp.Close())
		if err == nil {
			if dirtyErr := c.beginDiskMutation(); dirtyErr != nil {
				err = dirtyErr
			} else {
				mutated = true
				err = dir.Rename(tmpName, filename)
			}
		}
		if err != nil {
			_ = dir.Remove(tmpName)
			return err
		}
		return nil
	})
	shouldPersist := false
	var resultInfo os.FileInfo
	if mutated {
		if err == nil {
			if statErr == nil && writtenInfo != nil && writtenInfo.Mode().IsRegular() {
				resultInfo = writtenInfo
				shouldPersist = c.recordWriteEntry(bookKey, filename, writtenInfo)
			} else if statErr != nil && !os.IsNotExist(statErr) {
				c.markUntrackedMutation()
			}
		}
		c.endDiskMutation()
	}
	if err != nil {
		return nil, err
	}
	if shouldPersist {
		_ = c.persistLedger(false)
	}
	c.scheduleEviction(int64(len(data)))
	return resultInfo, nil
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

func encodeCacheJSON(value any) ([]byte, error) {
	var data bytes.Buffer
	encoder := json.NewEncoder(&data)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(value); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(data.Bytes(), []byte("\n")), nil
}

func (c *diskCache) WriteJSON(bookKey, filename string, value any) error {
	_, err := c.writeJSONWithInfo(bookKey, filename, value)
	return err
}

func (c *diskCache) writeJSONWithInfo(bookKey, filename string, value any) (os.FileInfo, error) {
	if !c.enabled() {
		return nil, nil
	}
	data, err := encodeCacheJSON(value)
	if err != nil {
		return nil, err
	}
	return c.writeBytesWithInfo(bookKey, filename, data)
}

func (c *diskCache) PurgeBook(bookID string) error {
	return c.PurgeBooks([]string{bookID})
}

func (c *diskCache) PurgeBooks(bookIDs []string) error {
	if !c.enabled() || len(bookIDs) == 0 {
		return nil
	}
	targets := make(map[string]struct{}, len(bookIDs))
	for _, id := range bookIDs {
		targets[cacheBookID(id)] = struct{}{}
	}

	// Load clean ledger before setting the dirty marker so clean restarts keep fullScans == 0.
	c.loadLedgerIfPresent()

	var matchingKeys []string
	scanErr := c.borrowRoot(false, func(root *os.Root) error {
		books, err := fs.ReadDir(root.FS(), ".")
		if err != nil {
			return err
		}
		for _, book := range books {
			if !book.IsDir() {
				continue
			}
			key := book.Name()
			bookID, ok := parseCacheBookKey(key)
			if !ok {
				continue
			}
			if _, want := targets[bookID]; want {
				matchingKeys = append(matchingKeys, key)
			}
		}
		return nil
	})
	if os.IsNotExist(scanErr) {
		c.purgeLedgerBooks(targets)
		return nil
	}
	if scanErr != nil {
		c.purgeLedgerBooks(targets)
		return scanErr
	}
	if len(matchingKeys) == 0 {
		c.purgeLedgerBooks(targets)
		return nil
	}

	mutated := c.beginDiskMutation() == nil
	err := c.borrowRoot(false, func(root *os.Root) error {
		var firstErr error
		for _, key := range matchingKeys {
			rmErr := visitBookCache(root, key, func(dir *os.Root, entry cachedFileEntry) error {
				return dir.Remove(entry.name)
			})
			if rmErr == nil {
				_ = root.Remove(key)
			} else if !os.IsNotExist(rmErr) && firstErr == nil {
				firstErr = rmErr
			}
		}
		return firstErr
	})
	removed := c.purgeLedgerBooksInMemory(targets)
	if err != nil && !os.IsNotExist(err) {
		c.markUntrackedMutation()
	}
	if mutated {
		c.endDiskMutation()
	}
	if removed > 0 || mutated {
		_ = c.persistLedger(true)
	}
	if os.IsNotExist(err) {
		return nil
	}
	return err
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
	remaining := c.maxBytes - c.scannedBytes
	if remaining < 0 {
		remaining = 0
	}
	if c.evictRunning ||
		(c.writtenBytes <= remaining && (!c.scannedAt.IsZero() && time.Since(c.scannedAt) < cacheRescanInterval)) {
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
			remaining := c.maxBytes - c.scannedBytes
			if remaining < 0 {
				remaining = 0
			}
			if c.writtenBytes == 0 || c.writtenBytes <= remaining {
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
	var targets map[string]struct{}
	if onlyBook != "" {
		targets = map[string]struct{}{onlyBook: {}}
	}
	return walkCacheSet(root, targets, visit)
}

func walkCacheSet(root *os.Root, onlyBooks map[string]struct{}, visit func(*os.Root, cachedFileEntry) error) error {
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
		if match == nil {
			continue
		}
		if onlyBooks != nil {
			if _, ok := onlyBooks[match[1]]; !ok {
				continue
			}
		}
		err := visitBookCache(root, key, visit)
		if err == nil && onlyBooks != nil {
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
	return c.evictIncremental()
}

func (entry cachedFileEntry) evict(root *os.Root) bool {
	dir, err := openCacheDir(root, entry.key)
	if err != nil {
		return false
	}
	defer dir.Close()
	if !entry.evictFromDir(dir) {
		return false
	}
	_ = root.Remove(entry.key)
	return true
}

func (entry cachedFileEntry) evictFromDir(dir *os.Root) bool {
	current, err := dir.Lstat(entry.name)
	if err != nil || !os.SameFile(entry.info, current) ||
		!current.ModTime().Equal(entry.info.ModTime()) || current.Size() != entry.info.Size() {
		return false
	}
	if err := dir.Remove(entry.name); err != nil {
		return os.IsNotExist(err)
	}
	telemetry.RecordRenderEviction()
	return true
}
