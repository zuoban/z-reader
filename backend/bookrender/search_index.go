package bookrender

import (
	"container/list"
	"context"
	"iter"
	"strings"
	"sync"
	"sync/atomic"
	"unicode"
)

// Reserve the full cost of a book on admission, but allocate each filter only
// after scanning that section. The allowance includes the pointer and padding.
const (
	searchIndexBytes    = 16 << 20
	searchFilterBytes   = 2048 - 8 // leave room for flags in a 2 KiB allocation
	searchIndexSlots    = searchIndexBytes / (searchFilterBytes + 64)
	maxSearchIndexBooks = 64
)

type searchIndexMemo struct {
	mu    sync.Mutex
	books list.List
	slots int
}

type bookSearchIndex struct {
	key      string
	sections []atomic.Pointer[sectionFilter]
}

// The render key already includes book ID, schema and content hash (or file
// metadata for legacy books). Eviction detaches the index from active readers.
func (m *searchIndexMemo) get(key string, count int) *bookSearchIndex {
	count = min(count, searchIndexSlots)
	m.mu.Lock()
	defer m.mu.Unlock()
	for el := m.books.Front(); el != nil; el = el.Next() {
		index := el.Value.(*bookSearchIndex)
		if index.key == key && len(index.sections) == count {
			m.books.MoveToFront(el)
			return index
		}
	}
	for m.slots+count > searchIndexSlots || m.books.Len() >= maxSearchIndexBooks {
		old := m.books.Remove(m.books.Back()).(*bookSearchIndex)
		m.slots -= len(old.sections)
	}
	index := &bookSearchIndex{key: key, sections: make([]atomic.Pointer[sectionFilter], count)}
	m.books.PushFront(index)
	m.slots += count
	return index
}

func (m *searchIndexMemo) purge(bookID string) {
	prefix := cacheBookID(bookID) + "."
	m.mu.Lock()
	defer m.mu.Unlock()
	for el := m.books.Front(); el != nil; {
		next := el.Next()
		index := el.Value.(*bookSearchIndex)
		if bookID == "" || strings.HasPrefix(index.key, prefix) {
			m.books.Remove(el)
			m.slots -= len(index.sections)
		}
		el = next
	}
}

// A negative filter can rule out a section. Collisions and grams in different
// blocks only cause extra work, since the text matcher verifies every candidate.
type sectionFilter struct {
	bits    [searchFilterBytes / 8]uint64
	hasText bool
	plain   bool // a PDF prefilter must yield to structured text when available
}

func (index *bookSearchIndex) section(i int) *sectionFilter {
	if i >= len(index.sections) {
		return nil
	}
	return index.sections[i].Load()
}

func gramBit(a, b, c rune) uint32 {
	h := (uint32(a)*16777619+uint32(b))*16777619 + uint32(c)
	return uint32(uint64(h*2654435761) * (searchFilterBytes * 8) >> 32)
}

func (f *sectionFilter) mayMatch(query []rune) bool {
	var a, b rune
	for _, c := range query {
		bit := gramBit(a, b, c)
		if f.bits[bit/64]&(1<<(bit%64)) == 0 {
			return false
		}
		a, b = b, c
	}
	return true
}

func (f *sectionFilter) add(ctx context.Context, text string) error {
	f.hasText = f.hasText || strings.TrimSpace(text) != ""
	var a, b rune
	nextCheck := 0
	for i, c := range text {
		if i >= nextCheck {
			if err := ctx.Err(); err != nil {
				return err
			}
			nextCheck = i + 4096
		}
		if !isCaselessRuneForSearch(c) {
			c = unicode.ToLower(c)
		}
		for _, bit := range [...]uint32{gramBit(0, 0, c), gramBit(0, b, c), gramBit(a, b, c)} {
			f.bits[bit/64] |= 1 << (bit % 64)
		}
		a, b = b, c
	}
	return nil
}

// Publish only complete, immutable filters. A concurrent plain-text scan cannot
// replace a structured PDF index, even if it finishes later.
func (index *bookSearchIndex) record(
	ctx context.Context, i int, plain *pdfSearchText, blocks iter.Seq[PlainBlock],
) error {
	if i >= len(index.sections) {
		return nil
	}
	old := index.section(i)
	if old != nil && (!old.plain || plain != nil) {
		return nil
	}
	f := &sectionFilter{plain: plain != nil}
	if plain != nil {
		if err := f.add(ctx, *plain.Text); err != nil {
			return err
		}
	} else {
		for block := range blocks {
			if err := f.add(ctx, block.Text); err != nil {
				return err
			}
		}
	}
	if f.plain {
		index.sections[i].CompareAndSwap(nil, f)
	} else {
		index.sections[i].Store(f)
	}
	return nil
}
