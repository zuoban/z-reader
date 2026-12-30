package bookrender

import (
	"container/list"
	"context"
	"encoding/binary"
	"hash/crc32"
	"iter"
	"os"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode"
	"unicode/utf8"
)

// Reserve the full cost of a book on admission, but allocate each filter only
// after scanning that section. The allowance includes the pointer and padding.
const (
	searchIndexBytes         = 16 << 20
	searchFilterBytes        = 2048 - 8 // leave room for flags in a 2 KiB allocation
	searchIndexSlots         = searchIndexBytes / (searchFilterBytes + 64)
	maxSearchIndexBooks      = 64
	maxSearchSummaryBooks    = 1024 // ~2 MiB total in RAM for book-level summary filters
	searchIndexFilename      = "search-index.bin"
	searchIndexMagic         = "ZRSI"
	searchIndexFormatVersion = 1
	searchIndexHeaderSize    = 16
)

const (
	searchIndexFlagComplete uint8 = 1 << 0
	searchIndexFlagHasText  uint8 = 1 << 1
	searchIndexFlagIsPaged  uint8 = 1 << 2
	searchIndexAllFlags           = searchIndexFlagComplete | searchIndexFlagHasText | searchIndexFlagIsPaged

	sectionFlagPresent uint8 = 1 << 0
	sectionFlagHasText uint8 = 1 << 1
	sectionFlagPlain   uint8 = 1 << 2
	sectionFlagHasBits uint8 = 1 << 3
	sectionAllFlags          = sectionFlagPresent | sectionFlagHasText | sectionFlagPlain | sectionFlagHasBits
)

type searchFilterBits [searchFilterBytes / 8]uint64

func (b *searchFilterBits) mayMatch(query []rune) bool {
	var x, y rune
	for _, c := range query {
		bit := gramBit(x, y, c)
		if b[bit/64]&(1<<(bit%64)) == 0 {
			return false
		}
		x, y = y, c
	}
	return true
}

func (b *searchFilterBits) orFrom(other *searchFilterBits) {
	for i := range b {
		b[i] |= other[i]
	}
}

func (b *searchFilterBits) encodeTo(dst []byte) {
	for i, word := range b {
		binary.LittleEndian.PutUint64(dst[i*8:], word)
	}
}

func (b *searchFilterBits) decodeFrom(src []byte) {
	for i := range b {
		b[i] = binary.LittleEndian.Uint64(src[i*8:])
	}
}

type searchIndexMemo struct {
	mu    sync.Mutex
	books list.List
	slots int
}

type bookSearchIndex struct {
	key                 string
	totalSections       int
	sections            []atomic.Pointer[sectionFilter]
	diskLoaded          atomic.Bool
	complete            atomic.Bool
	version             atomic.Uint64
	persistedVersion    atomic.Uint64
	persistMu           sync.Mutex
	persistedPresent    int
	persistedStructured int
}

// The render key already includes book ID, schema and content hash (or file
// metadata for legacy books). Eviction detaches the index from active readers.
func (m *searchIndexMemo) get(key string, count int) *bookSearchIndex {
	capped := min(count, searchIndexSlots)
	m.mu.Lock()
	defer m.mu.Unlock()
	for el := m.books.Front(); el != nil; el = el.Next() {
		index := el.Value.(*bookSearchIndex)
		if index.key == key && index.totalSections == count && len(index.sections) == capped {
			m.books.MoveToFront(el)
			return index
		}
	}
	for m.slots+capped > searchIndexSlots || m.books.Len() >= maxSearchIndexBooks {
		old := m.books.Remove(m.books.Back()).(*bookSearchIndex)
		m.slots -= len(old.sections)
	}
	index := &bookSearchIndex{
		key:           key,
		totalSections: count,
		sections:      make([]atomic.Pointer[sectionFilter], capped),
	}
	m.books.PushFront(index)
	m.slots += capped
	return index
}

func (m *searchIndexMemo) peek(key string, count int) *bookSearchIndex {
	m.mu.Lock()
	defer m.mu.Unlock()
	for el := m.books.Front(); el != nil; el = el.Next() {
		index := el.Value.(*bookSearchIndex)
		if index.key == key && (count <= 0 || index.totalSections == count) {
			return index
		}
	}
	return nil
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

type diskCacheWriteMark struct {
	scannedAt    time.Time
	scannedBytes int64
	writtenBytes int64
	evictRunning bool
}

// bookSearchSummary holds the book-level union Bloom filter and metadata for
// fast miss rejection without retaining per-section filters for every book.
type bookSearchSummary struct {
	key             string
	bits            searchFilterBits
	sectionCount    int
	complete        bool
	hasText         bool
	isPaged         bool
	hasPlain        bool // Derived from section flags, including when decoding only a summary.
	structuredPages []uint64
	dirSynced       bool
	syncedDirInfo   os.FileInfo
	syncedMark      diskCacheWriteMark
}

func (s *bookSearchSummary) mayMatch(query []rune) bool {
	return s.bits.mayMatch(query)
}

func (s *bookSearchSummary) isStructured(page int) bool {
	if s == nil || page < 0 || page >= s.sectionCount {
		return false
	}
	if !s.hasPlain {
		return true
	}
	idx := page / 64
	if idx >= len(s.structuredPages) {
		return false
	}
	return s.structuredPages[idx]&(1<<(uint(page)%64)) != 0
}

func (s *bookSearchSummary) withDirSync(dirInfo os.FileInfo, mark diskCacheWriteMark) *bookSearchSummary {
	cp := *s
	cp.dirSynced = true
	cp.syncedDirInfo = dirInfo
	cp.syncedMark = mark
	return &cp
}

type searchSummaryMemo struct {
	mu      sync.Mutex
	order   list.List
	entries map[string]*list.Element
}

func (m *searchSummaryMemo) get(key string) *bookSearchSummary {
	m.mu.Lock()
	defer m.mu.Unlock()
	el, ok := m.entries[key]
	if !ok {
		return nil
	}
	m.order.MoveToFront(el)
	return el.Value.(*bookSearchSummary)
}

func (m *searchSummaryMemo) contains(key string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	_, ok := m.entries[key]
	return ok
}

func (m *searchSummaryMemo) put(summary *bookSearchSummary) {
	if summary == nil || summary.key == "" {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.entries == nil {
		m.entries = make(map[string]*list.Element, 64)
	}
	if el, ok := m.entries[summary.key]; ok {
		el.Value = summary
		m.order.MoveToFront(el)
		return
	}
	el := m.order.PushFront(summary)
	m.entries[summary.key] = el
	for len(m.entries) > maxSearchSummaryBooks {
		oldest := m.order.Back()
		if oldest == nil {
			break
		}
		evicted := m.order.Remove(oldest).(*bookSearchSummary)
		delete(m.entries, evicted.key)
	}
}

func (m *searchSummaryMemo) purge(bookID string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if bookID == "" {
		m.entries = nil
		m.order.Init()
		return
	}
	prefix := cacheBookID(bookID) + "."
	for el := m.order.Front(); el != nil; {
		next := el.Next()
		summary := el.Value.(*bookSearchSummary)
		if strings.HasPrefix(summary.key, prefix) {
			m.order.Remove(el)
			delete(m.entries, summary.key)
		}
		el = next
	}
}

func (m *searchSummaryMemo) len() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.entries)
}

// A negative filter can rule out a section. Collisions and grams in different
// blocks only cause extra work, since the text matcher verifies every candidate.
type sectionFilter struct {
	bits    searchFilterBits
	hasText bool
	plain   bool // a PDF prefilter must yield to structured text when available
}

func (index *bookSearchIndex) section(i int) *sectionFilter {
	if i < 0 || i >= len(index.sections) {
		return nil
	}
	return index.sections[i].Load()
}

func (index *bookSearchIndex) mergeSection(i int, f *sectionFilter) bool {
	if f == nil || i < 0 || i >= len(index.sections) {
		return false
	}
	for {
		old := index.sections[i].Load()
		if old == nil {
			if index.sections[i].CompareAndSwap(nil, f) {
				index.version.Add(1)
				return true
			}
			continue
		}
		if !old.plain || f.plain {
			return false
		}
		if index.sections[i].CompareAndSwap(old, f) {
			index.version.Add(1)
			return true
		}
	}
}

func gramBit(a, b, c rune) uint32 {
	h := (uint32(a)*16777619+uint32(b))*16777619 + uint32(c)
	return uint32(uint64(h*2654435761) * (searchFilterBytes * 8) >> 32)
}

func (f *sectionFilter) mayMatch(query []rune) bool {
	return f.bits.mayMatch(query)
}

func (f *sectionFilter) add(ctx context.Context, text string) error {
	if strings.TrimSpace(text) == "" {
		return ctx.Err()
	}
	f.hasText = true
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
	if i < 0 || i >= len(index.sections) {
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
	index.mergeSection(i, f)
	return nil
}

func buildPDFSpansFilter(ctx context.Context, spans []PDFTextSpan) (*sectionFilter, error) {
	f := &sectionFilter{plain: false}
	for _, span := range spans {
		if err := f.add(ctx, span.Text); err != nil {
			return nil, err
		}
	}
	return f, nil
}

func buildPlainBlocksFilter(ctx context.Context, blocks []PlainBlock) (*sectionFilter, error) {
	f, _, _, err := buildSectionFilterAndGrams(ctx, blocks, false, 0)
	return f, err
}

// buildSectionFilterAndGrams builds a section's Bloom filter and (optionally)
// extracts its normalized 1-, 2-, and 3-gram keys in a single UTF-8/case-fold
// pass. Within a section, repeated grams hit the local L1 seen table and skip
// redundant Bloom bit hashing and gram appends without changing either output.
func buildSectionFilterAndGrams(
	ctx context.Context, blocks []PlainBlock, collectGrams bool, maxGrams int,
) (*sectionFilter, *[]uint64, bool, error) {
	f := &sectionFilter{plain: false}
	if len(blocks) == 0 {
		return f, nil, false, ctx.Err()
	}
	if maxGrams <= 0 {
		maxGrams = defaultMaxGramsPerBook
	}
	seen := gramSeenPool.Get().(*gramSeenTable)
	defer func() {
		clear(seen[:])
		gramSeenPool.Put(seen)
	}()

	var (
		localPtr   *[]uint64
		local      []uint64
		overflowed bool
	)
	if collectGrams {
		localPtr = gramSlicePool.Get().(*[]uint64)
		local = (*localPtr)[:0]
	}

	var ascii0, ascii1 uint64
	for _, blk := range blocks {
		text := blk.Text
		if text == "" {
			continue
		}
		hasNonSpace := false
		for i := 0; i < len(text); {
			b := text[i]
			if b < utf8.RuneSelf {
				if b != ' ' && b != '\t' && b != '\n' && b != '\r' && b != '\v' && b != '\f' {
					hasNonSpace = true
					break
				}
				i++
			} else {
				r, size := utf8.DecodeRuneInString(text[i:])
				if !unicode.IsSpace(r) {
					hasNonSpace = true
					break
				}
				i += size
			}
		}
		if !hasNonSpace {
			if err := ctx.Err(); err != nil {
				releaseGramSlice(localPtr)
				return nil, nil, false, err
			}
			continue
		}
		f.hasText = true

		var a, b rune
		seenRunes := 0
		nextCheck := 0
		for i := 0; i < len(text); {
			if i >= nextCheck {
				if err := ctx.Err(); err != nil {
					releaseGramSlice(localPtr)
					return nil, nil, false, err
				}
				nextCheck = i + 4096
			}
			var r rune
			ch := text[i]
			if ch < utf8.RuneSelf {
				if 'A' <= ch && ch <= 'Z' {
					ch += 'a' - 'A'
				}
				r = rune(ch)
				i++
				if ch < 64 {
					bit := uint64(1) << ch
					if ascii0&bit == 0 {
						ascii0 |= bit
						gb := gramBit(0, 0, r)
						f.bits[gb/64] |= 1 << (gb % 64)
						if collectGrams && !overflowed {
							local = append(local, uint64(ch))
						}
					}
				} else {
					bit := uint64(1) << (ch - 64)
					if ascii1&bit == 0 {
						ascii1 |= bit
						gb := gramBit(0, 0, r)
						f.bits[gb/64] |= 1 << (gb % 64)
						if collectGrams && !overflowed {
							local = append(local, uint64(ch))
						}
					}
				}
			} else {
				char, size := utf8.DecodeRuneInString(text[i:])
				i += size
				if (char >= 0x3000 && char <= 0x9FFF) || (char >= 0xAC00 && char <= 0xD7AF) || char >= 0x20000 {
					r = char
				} else {
					r = unicode.ToLower(char)
					if r < 0 || r > unicode.MaxRune {
						r = utf8.RuneError
					}
				}
				g1 := makeGram1(r)
				slot1 := (g1 * gramHashMult) >> (64 - gramSeenCacheBits)
				if seen[slot1] != g1 {
					seen[slot1] = g1
					gb := gramBit(0, 0, r)
					f.bits[gb/64] |= 1 << (gb % 64)
					if collectGrams && !overflowed {
						local = append(local, g1)
					}
				}
			}

			if seenRunes >= 1 {
				g2 := makeGram2(b, r)
				slot2 := (g2 * gramHashMult) >> (64 - gramSeenCacheBits)
				if seen[slot2] != g2 {
					seen[slot2] = g2
					gb := gramBit(0, b, r)
					f.bits[gb/64] |= 1 << (gb % 64)
					if collectGrams && !overflowed {
						local = append(local, g2)
					}
				}
				if seenRunes >= 2 {
					g3 := makeGram3(a, b, r)
					slot3 := (g3 * gramHashMult) >> (64 - gramSeenCacheBits)
					if seen[slot3] != g3 {
						seen[slot3] = g3
						gb := gramBit(a, b, r)
						f.bits[gb/64] |= 1 << (gb % 64)
						if collectGrams && !overflowed {
							local = append(local, g3)
						}
					}
				}
			}
			a, b = b, r
			seenRunes++

			if collectGrams && !overflowed && len(local) > maxGrams {
				slices.Sort(local)
				local = slices.Compact(local)
				if len(local) > maxGrams {
					overflowed = true
					releaseGramSlice(localPtr)
					localPtr = nil
					local = nil
				}
			}
		}
	}
	if localPtr != nil {
		*localPtr = local
	}
	return f, localPtr, overflowed, nil
}

func searchIndexCRC(data []byte) uint32 {
	return crc32.Update(crc32.ChecksumIEEE(data[:12]), crc32.IEEETable, data[16:])
}

func buildSearchSummary(key string, sections []*sectionFilter, isPaged bool) (
	summary *bookSearchSummary, presentCount, structuredCount, bitsCount int,
) {
	n := len(sections)
	if n == 0 || n > searchIndexSlots {
		return nil, 0, 0, 0
	}
	var (
		summaryBits     searchFilterBits
		hasText         bool
		structuredPages []uint64
	)
	if isPaged {
		structuredPages = make([]uint64, (n+63)/64)
	}
	for i, f := range sections {
		if f == nil {
			continue
		}
		presentCount++
		if !f.plain {
			structuredCount++
			if isPaged {
				structuredPages[i/64] |= 1 << (uint(i) % 64)
			}
		}
		if f.hasText {
			hasText = true
			bitsCount++
			summaryBits.orFrom(&f.bits)
		}
	}
	if presentCount == 0 {
		return nil, 0, 0, 0
	}
	hasPlain := structuredCount < presentCount
	if !hasPlain {
		structuredPages = nil
	}
	summary = &bookSearchSummary{
		key:             key,
		bits:            summaryBits,
		sectionCount:    n,
		complete:        presentCount == n,
		hasText:         hasText,
		isPaged:         isPaged,
		hasPlain:        hasPlain,
		structuredPages: structuredPages,
	}
	return summary, presentCount, structuredCount, bitsCount
}

func (index *bookSearchIndex) snapshotSummary(isPaged bool) (
	snap []*sectionFilter, summary *bookSearchSummary, presentCount, structuredCount, bitsCount int,
) {
	n := len(index.sections)
	if n == 0 || index.totalSections <= 0 || index.totalSections > searchIndexSlots || n != index.totalSections {
		return nil, nil, 0, 0, 0
	}
	snap = make([]*sectionFilter, n)
	for i := range n {
		snap[i] = index.sections[i].Load()
	}
	summary, presentCount, structuredCount, bitsCount = buildSearchSummary(index.key, snap, isPaged)
	if summary == nil {
		return nil, nil, 0, 0, 0
	}
	return snap, summary, presentCount, structuredCount, bitsCount
}

func encodeSearchIndex(snap []*sectionFilter, summary *bookSearchSummary, bitsCount int) []byte {
	n := len(snap)
	size := searchIndexHeaderSize + searchFilterBytes + n + bitsCount*searchFilterBytes
	buf := make([]byte, size)
	copy(buf[0:4], searchIndexMagic)
	buf[4] = searchIndexFormatVersion
	var flags uint8
	if summary.complete {
		flags |= searchIndexFlagComplete
	}
	if summary.hasText {
		flags |= searchIndexFlagHasText
	}
	if summary.isPaged {
		flags |= searchIndexFlagIsPaged
	}
	buf[5] = flags
	binary.LittleEndian.PutUint32(buf[8:12], uint32(n))
	summary.bits.encodeTo(buf[searchIndexHeaderSize : searchIndexHeaderSize+searchFilterBytes])

	off := searchIndexHeaderSize + searchFilterBytes
	for _, f := range snap {
		if f == nil {
			buf[off] = 0
			off++
			continue
		}
		sflags := sectionFlagPresent
		if f.plain {
			sflags |= sectionFlagPlain
		}
		if f.hasText {
			sflags |= sectionFlagHasText | sectionFlagHasBits
		}
		buf[off] = sflags
		off++
		if f.hasText {
			f.bits.encodeTo(buf[off : off+searchFilterBytes])
			off += searchFilterBytes
		}
	}
	binary.LittleEndian.PutUint32(buf[12:16], searchIndexCRC(buf))
	return buf
}

func decodeSearchIndex(
	cacheKey string, data []byte, wantSections bool,
) (summary *bookSearchSummary, sections []*sectionFilter, presentCount, structuredCount int, ok bool) {
	if len(data) < searchIndexHeaderSize+searchFilterBytes {
		return nil, nil, 0, 0, false
	}
	if string(data[0:4]) != searchIndexMagic || data[4] != searchIndexFormatVersion {
		return nil, nil, 0, 0, false
	}
	flags := data[5]
	if flags&^searchIndexAllFlags != 0 || data[6] != 0 || data[7] != 0 {
		return nil, nil, 0, 0, false
	}
	sectionCount := binary.LittleEndian.Uint32(data[8:12])
	if sectionCount == 0 || sectionCount > searchIndexSlots {
		return nil, nil, 0, 0, false
	}
	wantCRC := binary.LittleEndian.Uint32(data[12:16])
	if searchIndexCRC(data) != wantCRC {
		return nil, nil, 0, 0, false
	}

	complete := flags&searchIndexFlagComplete != 0
	headerHasText := flags&searchIndexFlagHasText != 0
	isPaged := flags&searchIndexFlagIsPaged != 0

	n := int(sectionCount)
	if wantSections {
		sections = make([]*sectionFilter, n)
	}
	var structuredPages []uint64
	if isPaged {
		structuredPages = make([]uint64, (n+63)/64)
	}
	off := searchIndexHeaderSize + searchFilterBytes
	anyHasText := false
	for i := range n {
		if off >= len(data) {
			return nil, nil, 0, 0, false
		}
		sflags := data[off]
		off++
		if sflags&^sectionAllFlags != 0 {
			return nil, nil, 0, 0, false
		}
		present := sflags&sectionFlagPresent != 0
		secHasText := sflags&sectionFlagHasText != 0
		secPlain := sflags&sectionFlagPlain != 0
		secHasBits := sflags&sectionFlagHasBits != 0
		if !present {
			if complete || sflags != 0 {
				return nil, nil, 0, 0, false
			}
			continue
		}
		if secHasText && !secHasBits {
			return nil, nil, 0, 0, false
		}
		if secHasBits && len(data)-off < searchFilterBytes {
			return nil, nil, 0, 0, false
		}
		presentCount++
		if !secPlain {
			structuredCount++
			if isPaged {
				structuredPages[i/64] |= 1 << (uint(i) % 64)
			}
		}
		if secHasText {
			anyHasText = true
		}
		if wantSections {
			f := &sectionFilter{hasText: secHasText, plain: secPlain}
			if secHasBits {
				f.bits.decodeFrom(data[off : off+searchFilterBytes])
			}
			sections[i] = f
		}
		if secHasBits {
			off += searchFilterBytes
		}
	}
	if off != len(data) || anyHasText != headerHasText || presentCount == 0 {
		return nil, nil, 0, 0, false
	}

	hasPlain := structuredCount < presentCount
	if !hasPlain {
		structuredPages = nil
	}
	summary = &bookSearchSummary{
		key:             cacheKey,
		sectionCount:    n,
		complete:        complete,
		hasText:         headerHasText,
		isPaged:         isPaged,
		hasPlain:        hasPlain,
		structuredPages: structuredPages,
	}
	summary.bits.decodeFrom(data[searchIndexHeaderSize : searchIndexHeaderSize+searchFilterBytes])
	return summary, sections, presentCount, structuredCount, true
}
