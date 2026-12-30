package bookrender

import (
	"container/list"
	"sync"
)

const (
	defaultHotCacheMaxBytes   int64 = 48 * 1024 * 1024 // 48 MiB RAM hot tier
	maxHotCacheSingleEntryLen int64 = 4 * 1024 * 1024  // 4 MiB cap per item
)

type hotCacheKey struct {
	bookKey  string
	filename string
}

type hotCacheEntry struct {
	key         hotCacheKey
	bookID      string
	data        []byte
	contentType string
	size        int64
}

// hotByteCache is a bounded in-memory LRU cache placed in front of diskCache so
// warm reads of manifests, sections, PDF text/images, and small resources return
// in sub-microsecond time with zero filesystem syscalls.
type hotByteCache struct {
	mu       sync.Mutex
	maxBytes int64
	curBytes int64
	lru      *list.List
	items    map[hotCacheKey]*list.Element
	byBook   map[string]map[hotCacheKey]*list.Element
}

func newHotByteCache(maxBytes int64) *hotByteCache {
	if maxBytes <= 0 {
		maxBytes = defaultHotCacheMaxBytes
	}
	return &hotByteCache{
		maxBytes: maxBytes,
		lru:      list.New(),
		items:    make(map[hotCacheKey]*list.Element),
		byBook:   make(map[string]map[hotCacheKey]*list.Element),
	}
}

func (c *hotByteCache) get(bookKey, filename string) ([]byte, string, bool) {
	if c == nil || bookKey == "" || filename == "" {
		return nil, "", false
	}
	key := hotCacheKey{bookKey: bookKey, filename: filename}
	c.mu.Lock()
	elem, ok := c.items[key]
	if !ok {
		c.mu.Unlock()
		return nil, "", false
	}
	c.lru.MoveToFront(elem)
	entry := elem.Value.(*hotCacheEntry)
	data, ct := entry.data, entry.contentType
	c.mu.Unlock()
	return data, ct, true
}

func (c *hotByteCache) put(bookID, bookKey, filename, contentType string, data []byte) {
	if c == nil || bookKey == "" || filename == "" || len(data) == 0 {
		return
	}
	size := int64(len(data))
	if size > maxHotCacheSingleEntryLen || size > c.maxBytes {
		return
	}
	key := hotCacheKey{bookKey: bookKey, filename: filename}
	c.mu.Lock()
	defer c.mu.Unlock()

	if existing, ok := c.items[key]; ok {
		entry := existing.Value.(*hotCacheEntry)
		c.curBytes -= entry.size
		entry.data = data
		entry.contentType = contentType
		entry.size = size
		c.curBytes += size
		c.lru.MoveToFront(existing)
	} else {
		entry := &hotCacheEntry{
			key:         key,
			bookID:      bookID,
			data:        data,
			contentType: contentType,
			size:        size,
		}
		elem := c.lru.PushFront(entry)
		c.items[key] = elem
		if bookID != "" {
			set := c.byBook[bookID]
			if set == nil {
				set = make(map[hotCacheKey]*list.Element)
				c.byBook[bookID] = set
			}
			set[key] = elem
		}
		c.curBytes += size
	}

	for c.curBytes > c.maxBytes {
		oldest := c.lru.Back()
		if oldest == nil {
			break
		}
		c.removeElemLocked(oldest)
	}
}

func (c *hotByteCache) removeElemLocked(elem *list.Element) {
	entry := c.lru.Remove(elem).(*hotCacheEntry)
	delete(c.items, entry.key)
	if entry.bookID != "" {
		if set := c.byBook[entry.bookID]; set != nil {
			delete(set, entry.key)
			if len(set) == 0 {
				delete(c.byBook, entry.bookID)
			}
		}
	}
	c.curBytes -= entry.size
}

func (c *hotByteCache) purge(bookID string) {
	if c == nil {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if bookID == "" {
		c.lru.Init()
		clear(c.items)
		clear(c.byBook)
		c.curBytes = 0
		return
	}
	set := c.byBook[bookID]
	if len(set) == 0 {
		return
	}
	for _, elem := range set {
		entry := c.lru.Remove(elem).(*hotCacheEntry)
		delete(c.items, entry.key)
		c.curBytes -= entry.size
	}
	delete(c.byBook, bookID)
}
