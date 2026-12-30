package bookrender

import (
	"container/list"
	"strings"
	"sync"
	"sync/atomic"
)

const (
	defaultHotCacheMaxBytes     int64 = 48 * 1024 * 1024 // 48 MiB RAM hot tier total
	defaultHotTextPoolMaxBytes  int64 = 16 * 1024 * 1024 // 16 MiB structured text/metadata pool
	defaultHotMediaPoolMaxBytes int64 = 32 * 1024 * 1024 // 32 MiB image/binary media pool
	maxHotCacheSingleEntryLen   int64 = 4 * 1024 * 1024  // 4 MiB cap per item
)

type hotCacheKey struct {
	bookKey  string
	filename string
}

// hotManifestMeta stores validated manifest header metadata alongside cached
// manifest JSON bytes so hot hits can verify identity and title/author in O(1)
// without re-running json.Unmarshal.
type hotManifestMeta struct {
	bookID      string
	contentHash string
	format      string
	title       string
	author      string
}

type hotCacheEntry struct {
	key         hotCacheKey
	bookID      string
	data        []byte
	contentType string
	meta        *hotManifestMeta
	size        int64
}

// hotCacheStats reports current occupancy and hard limits for both isolated hot pools.
type hotCacheStats struct {
	TextBytes     int64
	TextMaxBytes  int64
	TextEntries   int
	MediaBytes    int64
	MediaMaxBytes int64
	MediaEntries  int
	TotalBytes    int64
	MaxBytes      int64
}

type hotBytePool struct {
	mu          sync.Mutex
	maxBytes    int64
	maxEntryLen int64
	curBytes    int64
	lru         *list.List
	items       map[hotCacheKey]*list.Element
	byBook      map[string]map[hotCacheKey]*list.Element
}

func newHotBytePool(maxBytes, maxEntryLen int64) *hotBytePool {
	if maxBytes < 0 {
		maxBytes = 0
	}
	if maxEntryLen <= 0 {
		maxEntryLen = maxHotCacheSingleEntryLen
	}
	return &hotBytePool{
		maxBytes:    maxBytes,
		maxEntryLen: maxEntryLen,
		lru:         list.New(),
		items:       make(map[hotCacheKey]*list.Element),
		byBook:      make(map[string]map[hotCacheKey]*list.Element),
	}
}

func (p *hotBytePool) get(bookKey, filename string) ([]byte, string, *hotManifestMeta, bool) {
	if p == nil || p.maxBytes <= 0 || bookKey == "" || filename == "" {
		return nil, "", nil, false
	}
	key := hotCacheKey{bookKey: bookKey, filename: filename}
	p.mu.Lock()
	elem, ok := p.items[key]
	if !ok {
		p.mu.Unlock()
		return nil, "", nil, false
	}
	p.lru.MoveToFront(elem)
	entry := elem.Value.(*hotCacheEntry)
	data, ct, meta := entry.data, entry.contentType, entry.meta
	p.mu.Unlock()
	return data, ct, meta, true
}

func (p *hotBytePool) put(
	bookID, bookKey, filename, contentType string,
	data []byte,
	meta *hotManifestMeta,
) {
	if p == nil || p.maxBytes <= 0 || bookKey == "" || filename == "" || len(data) == 0 {
		return
	}
	size := int64(len(data))
	key := hotCacheKey{bookKey: bookKey, filename: filename}
	if size > p.maxEntryLen || size > p.maxBytes {
		p.mu.Lock()
		if existing, ok := p.items[key]; ok {
			p.removeElemLocked(existing)
		}
		p.mu.Unlock()
		return
	}

	var metaCopy *hotManifestMeta
	if meta != nil {
		cp := *meta
		metaCopy = &cp
	}

	p.mu.Lock()
	defer p.mu.Unlock()

	if existing, ok := p.items[key]; ok {
		entry := existing.Value.(*hotCacheEntry)
		if entry.bookID != bookID {
			if entry.bookID != "" {
				if set := p.byBook[entry.bookID]; set != nil {
					delete(set, key)
					if len(set) == 0 {
						delete(p.byBook, entry.bookID)
					}
				}
			}
			entry.bookID = bookID
			if bookID != "" {
				set := p.byBook[bookID]
				if set == nil {
					set = make(map[hotCacheKey]*list.Element)
					p.byBook[bookID] = set
				}
				set[key] = existing
			}
		}
		p.curBytes -= entry.size
		entry.data = data
		entry.contentType = contentType
		entry.meta = metaCopy
		entry.size = size
		p.curBytes += size
		p.lru.MoveToFront(existing)
	} else {
		entry := &hotCacheEntry{
			key:         key,
			bookID:      bookID,
			data:        data,
			contentType: contentType,
			meta:        metaCopy,
			size:        size,
		}
		elem := p.lru.PushFront(entry)
		p.items[key] = elem
		if bookID != "" {
			set := p.byBook[bookID]
			if set == nil {
				set = make(map[hotCacheKey]*list.Element)
				p.byBook[bookID] = set
			}
			set[key] = elem
		}
		p.curBytes += size
	}

	for p.curBytes > p.maxBytes {
		oldest := p.lru.Back()
		if oldest == nil {
			break
		}
		p.removeElemLocked(oldest)
	}
}

func (p *hotBytePool) removeElemLocked(elem *list.Element) {
	entry := p.lru.Remove(elem).(*hotCacheEntry)
	delete(p.items, entry.key)
	if entry.bookID != "" {
		if set := p.byBook[entry.bookID]; set != nil {
			delete(set, entry.key)
			if len(set) == 0 {
				delete(p.byBook, entry.bookID)
			}
		}
	}
	p.curBytes -= entry.size
}

func (p *hotBytePool) purge(bookID string) {
	if p == nil {
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if bookID == "" {
		p.lru.Init()
		clear(p.items)
		clear(p.byBook)
		p.curBytes = 0
		return
	}
	set := p.byBook[bookID]
	if len(set) == 0 {
		return
	}
	for _, elem := range set {
		entry := p.lru.Remove(elem).(*hotCacheEntry)
		delete(p.items, entry.key)
		p.curBytes -= entry.size
	}
	delete(p.byBook, bookID)
}

func (p *hotBytePool) stats() (curBytes, maxBytes int64, entries int) {
	if p == nil {
		return 0, 0, 0
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.curBytes, p.maxBytes, len(p.items)
}

func isHotTextFilename(filename string) bool {
	if strings.HasPrefix(filename, "res:") {
		return false
	}
	return filename == "manifest.json" ||
		strings.HasPrefix(filename, "sec-") ||
		strings.HasSuffix(filename, "-text.json") ||
		strings.HasSuffix(filename, "-search.json")
}

// hotByteCache is a strictly bounded dual-pool in-memory LRU cache placed in
// front of diskCache. Structured text/metadata (manifests, chapters, PDF text)
// and binary media (PDF/CBZ page images, static resources) live in isolated
// pools with independent locks so image bursts cannot evict or contend with
// navigation metadata.
type hotByteCache struct {
	textPool  *hotBytePool
	mediaPool *hotBytePool
	onHit     atomic.Pointer[func(bookKey, filename string)]
}

func newHotByteCache(maxBytes int64) *hotByteCache {
	if maxBytes <= 0 {
		maxBytes = defaultHotCacheMaxBytes
	}
	var textMax, mediaMax int64
	if maxBytes == defaultHotCacheMaxBytes {
		textMax = defaultHotTextPoolMaxBytes
		mediaMax = defaultHotMediaPoolMaxBytes
	} else {
		textMax = maxBytes / 3
		mediaMax = maxBytes - textMax
	}
	return newHotByteCacheWithPools(textMax, mediaMax)
}

func newHotByteCacheWithPools(textMaxBytes, mediaMaxBytes int64) *hotByteCache {
	return &hotByteCache{
		textPool:  newHotBytePool(textMaxBytes, maxHotCacheSingleEntryLen),
		mediaPool: newHotBytePool(mediaMaxBytes, maxHotCacheSingleEntryLen),
	}
}

func (c *hotByteCache) poolFor(filename string) *hotBytePool {
	if isHotTextFilename(filename) {
		return c.textPool
	}
	return c.mediaPool
}

// setOnHit registers an optional callback invoked outside pool locks whenever
// a hot-cache lookup succeeds, enabling throttled async disk-LRU touches.
func (c *hotByteCache) setOnHit(fn func(bookKey, filename string)) {
	if c == nil {
		return
	}
	if fn == nil {
		c.onHit.Store(nil)
		return
	}
	cb := fn
	c.onHit.Store(&cb)
}

func (c *hotByteCache) notifyHit(bookKey, filename string) {
	if cb := c.onHit.Load(); cb != nil && *cb != nil {
		(*cb)(bookKey, filename)
	}
}

func (c *hotByteCache) get(bookKey, filename string) ([]byte, string, bool) {
	data, ct, _, hit := c.getWithMeta(bookKey, filename)
	return data, ct, hit
}

// getWithMeta returns cached bytes, content type, and an immutable snapshot of
// optional manifest metadata attached via putWithMeta.
func (c *hotByteCache) getWithMeta(bookKey, filename string) ([]byte, string, *hotManifestMeta, bool) {
	if c == nil || bookKey == "" || filename == "" {
		return nil, "", nil, false
	}
	data, ct, meta, hit := c.poolFor(filename).get(bookKey, filename)
	if hit {
		c.notifyHit(bookKey, filename)
	}
	return data, ct, meta, hit
}

func (c *hotByteCache) put(bookID, bookKey, filename, contentType string, data []byte) {
	c.putWithMeta(bookID, bookKey, filename, contentType, data, nil)
}

func (c *hotByteCache) putWithMeta(
	bookID, bookKey, filename, contentType string,
	data []byte,
	meta *hotManifestMeta,
) {
	if c == nil || bookKey == "" || filename == "" || len(data) == 0 {
		return
	}
	c.poolFor(filename).put(bookID, bookKey, filename, contentType, data, meta)
}

func (c *hotByteCache) purge(bookID string) {
	if c == nil {
		return
	}
	c.textPool.purge(bookID)
	c.mediaPool.purge(bookID)
}

func (c *hotByteCache) stats() hotCacheStats {
	if c == nil {
		return hotCacheStats{}
	}
	textBytes, textMax, textEntries := c.textPool.stats()
	mediaBytes, mediaMax, mediaEntries := c.mediaPool.stats()
	return hotCacheStats{
		TextBytes:     textBytes,
		TextMaxBytes:  textMax,
		TextEntries:   textEntries,
		MediaBytes:    mediaBytes,
		MediaMaxBytes: mediaMax,
		MediaEntries:  mediaEntries,
		TotalBytes:    textBytes + mediaBytes,
		MaxBytes:      textMax + mediaMax,
	}
}
