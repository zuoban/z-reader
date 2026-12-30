package bookrender

import (
	"os"
	"slices"
	"sync"
	"sync/atomic"
	"unsafe"

	"z-reader/backend/models"
)

const (
	maxMemoizedMOBIBytes   = 16 << 20
	maxMemoizedMOBIEntries = 16
)

// Small LRU of recent decoded editions per engine. No file handles, decode dictionaries or rendered HTML.
type mobiSectionMemo struct {
	mu               sync.Mutex
	entries          []*mobiMemoEntry
	totalBytes       int64
	diskIndexHits    atomic.Int64
	diskIndexMisses  atomic.Int64
	diskIndexCorrupt atomic.Int64
}

type mobiMemoEntry struct {
	bookID, contentHash string
	info                os.FileInfo
	size                int64
	mu                  sync.Mutex
	sections            *mobiSections
}

func (e *mobiMemoEntry) matches(book *models.Book, info os.FileInfo) bool {
	return e != nil && e.bookID == book.ID && e.contentHash == book.ContentHash &&
		e.info.Size() == info.Size() && e.info.ModTime().Equal(info.ModTime()) && os.SameFile(e.info, info)
}

func (m *mobiSectionMemo) read(book *models.Book, file *os.File, info os.FileInfo) (*mobiSections, error) {
	return m.readWithCache(nil, "", book, file, info)
}

func (m *mobiSectionMemo) readWithCache(
	cache *diskCache, cacheKey string, book *models.Book, file *os.File, info os.FileInfo,
) (*mobiSections, error) {
	sections, err := m.loadWithCache(cache, cacheKey, book, info, func() (*mobiSections, error) {
		container, err := openMOBIContainer(file, info.Size())
		if err != nil {
			return nil, err
		}
		return container.decodeSections()
	})
	if err != nil {
		return nil, err
	}
	return sections.bindPagedSource(file, info.Size()), nil
}

func (m *mobiSectionMemo) promoteLocked(idx int) {
	if idx <= 0 || idx >= len(m.entries) {
		return
	}
	entry := m.entries[idx]
	copy(m.entries[1:idx+1], m.entries[:idx])
	m.entries[0] = entry
}

func (m *mobiSectionMemo) removeEntryLocked(entry *mobiMemoEntry) int {
	idx := slices.Index(m.entries, entry)
	if idx < 0 {
		return -1
	}
	m.totalBytes -= entry.size
	entry.size = 0
	m.entries = slices.Delete(m.entries, idx, idx+1)
	return idx
}

func (m *mobiSectionMemo) evictOverflowLocked(keep *mobiMemoEntry) {
	for i := len(m.entries) - 1; i >= 0 && (len(m.entries) > maxMemoizedMOBIEntries || m.totalBytes > maxMemoizedMOBIBytes); i-- {
		candidate := m.entries[i]
		if candidate == keep || candidate.size == 0 {
			continue
		}
		m.totalBytes -= candidate.size
		candidate.size = 0
		m.entries = slices.Delete(m.entries, i, i+1)
	}
}

func (m *mobiSectionMemo) load(
	book *models.Book, info os.FileInfo, decode func() (*mobiSections, error),
) (*mobiSections, error) {
	return m.loadWithCache(nil, "", book, info, decode)
}

func (m *mobiSectionMemo) loadWithCache(
	cache *diskCache, cacheKey string, book *models.Book, info os.FileInfo, decode func() (*mobiSections, error),
) (*mobiSections, error) {
	m.mu.Lock()
	var entry *mobiMemoEntry
	for idx, existing := range m.entries {
		if existing.matches(book, info) {
			entry = existing
			m.promoteLocked(idx)
			break
		}
	}
	if entry == nil {
		entry = &mobiMemoEntry{bookID: book.ID, contentHash: book.ContentHash, info: info}
		m.entries = append([]*mobiMemoEntry{entry}, m.entries...)
	}
	m.mu.Unlock()

	// Coalesce cold reads of this edition without blocking a different book or a purge.
	entry.mu.Lock()
	defer entry.mu.Unlock()
	if entry.sections != nil {
		return entry.sections, nil
	}

	var (
		sections *mobiSections
		fromDisk bool
	)
	useDisk := cache.enabled() && cacheKey != ""
	if useDisk {
		var sawDiskFile bool
		_, ok := cache.readEntry(cacheKey, mobiIndexFilename, true, func(raw []byte) bool {
			sawDiskFile = true
			decoded, valid := decodeMOBIPagedIndex(raw, info.Size(), book.ContentHash)
			if !valid {
				return false
			}
			sections = decoded
			return true
		})
		if ok && sections != nil {
			fromDisk = true
			m.diskIndexHits.Add(1)
		} else if sawDiskFile {
			m.diskIndexCorrupt.Add(1)
		} else {
			m.diskIndexMisses.Add(1)
		}
	}

	if !fromDisk {
		var err error
		sections, err = decode()
		if err != nil {
			m.mu.Lock()
			m.removeEntryLocked(entry)
			m.mu.Unlock()
			return nil, err
		}
	}

	cached := sections.detachPagedSource()
	size := cached.backingBytes()
	stillTracked := false
	m.mu.Lock()
	if idx := slices.Index(m.entries, entry); idx >= 0 {
		stillTracked = true
		if size > maxMemoizedMOBIBytes {
			m.removeEntryLocked(entry)
		} else {
			m.totalBytes += size - entry.size
			entry.size = size
			m.promoteLocked(idx)
			m.evictOverflowLocked(entry)
		}
	}
	m.mu.Unlock()

	if !fromDisk && useDisk && stillTracked && cached.isKF8 && cached.paged != nil && size <= maxMemoizedMOBIBytes {
		if encoded, ok := encodeMOBIPagedIndex(cached, info.Size(), book.ContentHash); ok {
			_ = cache.WriteBytes(cacheKey, mobiIndexFilename, encoded)
		}
	}

	// A detached entry is reachable only by requests already using it.
	entry.sections = cached
	return cached, nil
}

func (m *mobiSectionMemo) purge(bookID string) {
	m.mu.Lock()
	if bookID == "" {
		m.entries = nil
		m.totalBytes = 0
	} else {
		kept := m.entries[:0]
		for _, entry := range m.entries {
			if entry.bookID == bookID {
				m.totalBytes -= entry.size
				entry.size = 0
				continue
			}
			kept = append(kept, entry)
		}
		for i := len(kept); i < len(m.entries); i++ {
			m.entries[i] = nil
		}
		m.entries = kept
	}
	m.mu.Unlock()
}

func mobiSliceBytes[T any](s []T) int64 {
	var elem T
	return int64(cap(s)) * int64(unsafe.Sizeof(elem))
}

func mobiTOCBytes(items []ManifestTOCItem) int64 {
	total := mobiSliceBytes(items)
	for _, item := range items {
		total += int64(len(item.Label)+len(item.Href)+len(item.Anchor)) + mobiTOCBytes(item.Subitems)
	}
	return total
}

func (t *mobiHuffCDICTable) backingBytes() int64 {
	if t == nil {
		return 0
	}
	return int64(unsafe.Sizeof(*t)) + mobiSliceBytes(t.dict) + int64(cap(t.arena))
}

func (p *mobiPagedText) backingBytes() int64 {
	if p == nil {
		return 0
	}
	return int64(unsafe.Sizeof(*p)) + mobiSliceBytes(p.pdbOffsets) +
		mobiSliceBytes(p.textRecordEnds) + p.huff.backingBytes()
}

func (s *mobiSections) backingBytes() int64 {
	return int64(cap(s.rawText)) + s.paged.backingBytes() +
		mobiSliceBytes(s.mobi6Sections) + mobiSliceBytes(s.mobi6Filepos) +
		mobiSliceBytes(s.mobi6NCXTargets) + mobiTOCBytes(s.mobi6TOC) +
		mobiSliceBytes(s.kf8FDST) + mobiSliceBytes(s.kf8Frags) + mobiSliceBytes(s.kf8Secs) +
		mobiSliceBytes(s.kf8FIDs)
}
