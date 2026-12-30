package bookrender

import (
	"crypto/rand"
	"encoding/binary"
	"errors"
	"hash/crc32"
	"io"
	"math"
	"math/bits"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"
)

const (
	// Stored outside diskCache's cacheKeyPattern/legacyCacheKey namespace so
	// 512 MiB render-cache eviction never removes the library search index.
	libraryIndexDirName       = "library-search-index"
	libraryIndexFilename      = "index.bin"
	libraryIndexMagic         = "ZRLI"
	libraryIndexFormatVersion = 1
	libraryIndexHeaderSize    = 24
	libraryIndexTrailerSize   = 4

	libraryBookFlagComplete uint8 = 1 << 0
	libraryBookFlagHasText  uint8 = 1 << 1
	libraryBookAllFlags           = libraryBookFlagComplete | libraryBookFlagHasText

	defaultMaxGramsPerBook      = 500_000
	defaultMaxIndexMemoryBytes  = 256 << 20 // 256 MiB soft ceiling
	defaultFlushDirtyThreshold  = 64
	defaultFlushDebounce        = 2 * time.Second
	defaultCompactMinTombstones = 64
	defaultCompactMaxTombstones = 4096
	maxQueryIntersectPostings   = 64

	estimatedTermOverheadBytes = 64
	estimatedBookOverheadBytes = 128

	gramRuneBits = 21
	gramRuneMask = (1 << gramRuneBits) - 1
)

type libraryIndexDecision uint8

const (
	libraryIndexUnindexed libraryIndexDecision = iota // 未建索引、版本不匹配或索引损坏 -> 必须降级原扫描
	libraryIndexNoText                                // 已索引且确认无正文 -> 可直接计 NoText 跳过
	libraryIndexNoMatch                               // 已索引且确认无匹配 -> 可直接 O(1) 跳过
	libraryIndexCandidate                             // 候选匹配 -> 必须走原文精确匹配核验
)

func (d libraryIndexDecision) String() string {
	switch d {
	case libraryIndexUnindexed:
		return "unindexed"
	case libraryIndexNoText:
		return "no_text"
	case libraryIndexNoMatch:
		return "no_match"
	case libraryIndexCandidate:
		return "candidate"
	default:
		return "unknown"
	}
}

// Gram keys pack 1-, 2-, and 3-grams of valid Unicode runes (0..0x10FFFF, 21 bits each)
// into a single uint64 with zero collisions:
//   - 1-gram (c):       bits 63..62 = 00, bits 0..20 = c
//   - 2-gram (b, c):    bits 63..62 = 01, bits 21..41 = b, bits 0..20 = c
//   - 3-gram (a, b, c): bit 63 = 1, bits 42..62 = a, bits 21..41 = b, bits 0..20 = c
func makeGram1(c rune) uint64 {
	return uint64(c)
}

func makeGram2(b, c rune) uint64 {
	return (uint64(1) << 62) | (uint64(b) << gramRuneBits) | uint64(c)
}

func makeGram3(a, b, c rune) uint64 {
	return (uint64(1) << 63) | (uint64(a) << (2 * gramRuneBits)) | (uint64(b) << gramRuneBits) | uint64(c)
}

func isValidGramKey(g uint64) bool {
	switch g >> 62 {
	case 0:
		return g <= unicode.MaxRune
	case 1:
		if (g>>42)&((1<<20)-1) != 0 {
			return false
		}
		b := (g >> gramRuneBits) & gramRuneMask
		c := g & gramRuneMask
		return b <= unicode.MaxRune && c <= unicode.MaxRune
	default:
		a := (g >> (2 * gramRuneBits)) & gramRuneMask
		b := (g >> gramRuneBits) & gramRuneMask
		c := g & gramRuneMask
		return a <= unicode.MaxRune && b <= unicode.MaxRune && c <= unicode.MaxRune
	}
}

// foldRuneForLibraryIndex matches the rune-by-rune lowercase folding used in
// sanitize.go's textSearchMatcher.matches (lines 1930-1955).
func foldRuneForLibraryIndex(r rune) rune {
	if r < utf8.RuneSelf {
		if 'A' <= r && r <= 'Z' {
			return r + ('a' - 'A')
		}
		return r
	}
	if (r >= 0x3000 && r <= 0x9FFF) || (r >= 0xAC00 && r <= 0xD7AF) || r >= 0x20000 {
		return r
	}
	r = unicode.ToLower(r)
	if r < 0 || r > unicode.MaxRune {
		return utf8.RuneError
	}
	return r
}

// isSpecialCaseFoldingRune reports runes whose full-Unicode case folding or
// combining behavior is subtle enough that queries containing them must fall
// back conservatively to full candidate verification to guarantee zero false negatives.
func isSpecialCaseFoldingRune(r rune) bool {
	switch r {
	case utf8.RuneError,
		'\u0130', // İ (Latin Capital Letter I With Dot Above)
		'\u0131', // ı (Latin Small Letter Dotless I)
		'\u00DF', // ß (Latin Small Letter Sharp S)
		'\u1E9E', // ẞ (Latin Capital Letter Sharp S)
		'\u017F', // ſ (Latin Small Letter Long S)
		'\u212A', // K (Kelvin Sign)
		'\u212B': // Å (Angstrom Sign)
		return true
	}
	if unicode.Is(unicode.Mn, r) || unicode.Is(unicode.Mc, r) || unicode.Is(unicode.Me, r) {
		return true
	}
	lowered := strings.ToLower(string(r))
	first, size := utf8.DecodeRuneInString(lowered)
	if size != len(lowered) || first != foldRuneForLibraryIndex(r) {
		return true
	}
	return false
}

const (
	gramSeenCacheBits     = 12
	gramSeenCacheSize     = 1 << gramSeenCacheBits // 4096 slots (32 KiB, L1-resident)
	gramSeenCacheMask     = gramSeenCacheSize - 1
	gramHashMult          = uint64(0x9e3779b97f4a7c15)
	maxPooledGramMapSize  = 16384
	maxPooledGramSliceLen = 16384
)

type gramSeenTable [gramSeenCacheSize]uint64

var gramSeenPool = sync.Pool{
	New: func() any { return new(gramSeenTable) },
}

var gramMapPool = sync.Pool{
	New: func() any { return make(map[uint64]struct{}, 256) },
}

var gramSlicePool = sync.Pool{
	New: func() any {
		s := make([]uint64, 0, 256)
		return &s
	},
}

func releaseGramSlice(p *[]uint64) {
	if p == nil {
		return
	}
	if cap(*p) <= maxPooledGramSliceLen {
		*p = (*p)[:0]
		gramSlicePool.Put(p)
	}
}

// libraryBookGramCollector accumulates deduplicated 1-, 2-, and 3-grams across
// all sections/pages of a single book without concatenating the book's full text.
type libraryBookGramCollector struct {
	grams      map[uint64]struct{}
	seen       *gramSeenTable
	asciiSeen  [2]uint64
	hasText    bool
	incomplete bool
	overflowed bool
	maxGrams   int
}

func newLibraryBookGramCollector() *libraryBookGramCollector {
	return &libraryBookGramCollector{
		maxGrams: defaultMaxGramsPerBook,
	}
}

// Release returns the collector's scratch tables to pools.
// Calling Release is optional (GC reclaims unpooled tables) and safe to call multiple times.
// Callers must not inspect c.grams after Release.
func (c *libraryBookGramCollector) Release() {
	if c == nil {
		return
	}
	if c.seen != nil {
		clear(c.seen[:])
		gramSeenPool.Put(c.seen)
		c.seen = nil
	}
	if c.grams != nil {
		if len(c.grams) <= maxPooledGramMapSize {
			clear(c.grams)
			gramMapPool.Put(c.grams)
		}
		c.grams = nil
	}
}

func (c *libraryBookGramCollector) MarkOverflowed() {
	if c == nil {
		return
	}
	c.hasText = true
	c.overflowed = true
	c.Release()
}

// MergeGrams merges pre-extracted gram keys (from a fused section scan) into
// the collector while enforcing the exact same unique-gram limit as AddText.
func (c *libraryBookGramCollector) MergeGrams(grams []uint64) {
	if c == nil || len(grams) == 0 {
		return
	}
	c.hasText = true
	if c.incomplete || c.overflowed {
		return
	}
	limit := c.maxGrams
	if limit <= 0 {
		limit = defaultMaxGramsPerBook
	}
	dst := c.grams
	if dst == nil {
		dst = gramMapPool.Get().(map[uint64]struct{})
		c.grams = dst
	}
	seen := c.seen
	if seen == nil {
		seen = gramSeenPool.Get().(*gramSeenTable)
		c.seen = seen
	}
	ascii0, ascii1 := c.asciiSeen[0], c.asciiSeen[1]
	for _, g := range grams {
		var inserted bool
		if g < utf8.RuneSelf {
			if g < 64 {
				bit := uint64(1) << g
				if ascii0&bit == 0 {
					ascii0 |= bit
					dst[g] = struct{}{}
					inserted = true
				}
			} else {
				bit := uint64(1) << (g - 64)
				if ascii1&bit == 0 {
					ascii1 |= bit
					dst[g] = struct{}{}
					inserted = true
				}
			}
		} else {
			slot := (g * gramHashMult) >> (64 - gramSeenCacheBits)
			if seen[slot] != g {
				seen[slot] = g
				dst[g] = struct{}{}
				inserted = true
			}
		}
		if inserted && len(dst) > limit {
			c.asciiSeen[0], c.asciiSeen[1] = ascii0, ascii1
			c.overflowed = true
			c.Release()
			return
		}
	}
	c.asciiSeen[0], c.asciiSeen[1] = ascii0, ascii1
}

func (c *libraryBookGramCollector) HasText() bool {
	if c == nil {
		return false
	}
	return c.hasText
}

// MarkIncomplete marks the collected book as incomplete (e.g. a PDF with plain-only
// or unmerged structured pages, or a skipped section). Incomplete books are never
// marked complete in the inverted index and always fall back to libraryIndexUnindexed.
func (c *libraryBookGramCollector) MarkIncomplete() {
	if c == nil {
		return
	}
	c.incomplete = true
	c.grams = nil
	c.Release()
}

func (c *libraryBookGramCollector) Incomplete() bool {
	if c == nil {
		return true
	}
	return c.incomplete || c.overflowed
}

func (c *libraryBookGramCollector) Overflowed() bool {
	if c == nil {
		return false
	}
	return c.overflowed
}

func (c *libraryBookGramCollector) GramCount() int {
	if c == nil {
		return 0
	}
	return len(c.grams)
}

func (c *libraryBookGramCollector) AddText(text string) {
	if c == nil || text == "" {
		return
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
		return
	}
	c.hasText = true
	if c.incomplete || c.overflowed {
		return
	}
	limit := c.maxGrams
	if limit <= 0 {
		limit = defaultMaxGramsPerBook
	}
	grams := c.grams
	if grams == nil {
		grams = gramMapPool.Get().(map[uint64]struct{})
		c.grams = grams
	}
	seen := c.seen
	if seen == nil {
		seen = gramSeenPool.Get().(*gramSeenTable)
		c.seen = seen
	}
	ascii0, ascii1 := c.asciiSeen[0], c.asciiSeen[1]

	var prev2, prev1 rune
	seenRunes := 0
	for i := 0; i < len(text); {
		var r rune
		var inserted bool
		b := text[i]
		if b < utf8.RuneSelf {
			if 'A' <= b && b <= 'Z' {
				b += 'a' - 'A'
			}
			r = rune(b)
			i++
			if b < 64 {
				bit := uint64(1) << b
				if ascii0&bit == 0 {
					ascii0 |= bit
					grams[uint64(b)] = struct{}{}
					inserted = true
				}
			} else {
				bit := uint64(1) << (b - 64)
				if ascii1&bit == 0 {
					ascii1 |= bit
					grams[uint64(b)] = struct{}{}
					inserted = true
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
				grams[g1] = struct{}{}
				inserted = true
			}
		}

		if seenRunes >= 1 {
			g2 := makeGram2(prev1, r)
			slot2 := (g2 * gramHashMult) >> (64 - gramSeenCacheBits)
			if seen[slot2] != g2 {
				seen[slot2] = g2
				grams[g2] = struct{}{}
				inserted = true
			}
			if seenRunes >= 2 {
				g3 := makeGram3(prev2, prev1, r)
				slot3 := (g3 * gramHashMult) >> (64 - gramSeenCacheBits)
				if seen[slot3] != g3 {
					seen[slot3] = g3
					grams[g3] = struct{}{}
					inserted = true
				}
			}
		}
		prev2, prev1 = prev1, r
		seenRunes++
		if inserted && len(grams) > limit {
			c.asciiSeen[0], c.asciiSeen[1] = ascii0, ascii1
			c.overflowed = true
			c.grams = nil
			c.Release()
			return
		}
	}
	c.asciiSeen[0], c.asciiSeen[1] = ascii0, ascii1
}

func (c *libraryBookGramCollector) AddPlainBlocks(blocks []PlainBlock) {
	if c == nil {
		return
	}
	for _, blk := range blocks {
		c.AddText(blk.Text)
	}
}

func (c *libraryBookGramCollector) AddPDFSpans(spans []PDFTextSpan) {
	if c == nil {
		return
	}
	for _, span := range spans {
		c.AddText(span.Text)
	}
}

// postingList stores an ascending list of uint32 docIDs.
// Singleton lists (count == 1) store the sole docID inline in last with zero heap
// allocations; lists with count >= 2 store delta+uvarint encoded docIDs in data.
type postingList struct {
	count uint32
	last  uint32
	data  []byte
}

func (p *postingList) appendDocID(docID uint32) int {
	if docID == 0 {
		return 0
	}
	if p.count == 0 {
		p.count = 1
		p.last = docID
		return 0
	}
	if docID <= p.last {
		return 0
	}
	if p.count == 1 {
		buf := make([]byte, 0, 8)
		buf = binary.AppendUvarint(buf, uint64(p.last))
		buf = binary.AppendUvarint(buf, uint64(docID-p.last))
		p.data = buf
		p.last = docID
		p.count = 2
		return len(buf)
	}
	oldLen := len(p.data)
	p.data = binary.AppendUvarint(p.data, uint64(docID-p.last))
	p.last = docID
	p.count++
	return len(p.data) - oldLen
}

func decodeUvarintFast(b []byte, i int) (uint64, int, bool) {
	if i >= len(b) {
		return 0, i, false
	}
	v := b[i]
	if v < 0x80 {
		return uint64(v), i + 1, true
	}
	u, n := binary.Uvarint(b[i:])
	if n <= 0 {
		return 0, i, false
	}
	return u, i + n, true
}

type libraryBookRecord struct {
	bookID       string
	versionTag   string
	format       string
	sectionCount int
	docID        uint32 // 0 when !complete or !hasText
	complete     bool
	hasText      bool
}

type libraryQueryPlan struct {
	conservativeAll bool
	compactEpoch    uint64
	maxDocID        uint32
	hasAnyCandidate bool
	candidateBits   []uint64
	candidateCount  int
}

func (p *libraryQueryPlan) ConservativeAll() bool {
	if p == nil {
		return true
	}
	return p.conservativeAll
}

func (p *libraryQueryPlan) CandidateCount() int {
	if p == nil {
		return 0
	}
	return p.candidateCount
}

type libraryIndexStats struct {
	IndexedBooks         int
	ActiveBooks          int
	NoTextBooks          int
	IncompleteBooks      int
	Tombstones           int
	TermCount            int
	PostingBytes         int64
	EstimatedMemoryBytes int64
	CorruptFallbackCount int64
	DiskBytes            int64
	Compactions          int64
	Flushes              int64
}

// libraryInvertedIndex is a concurrent-safe, persistent cross-book ngram inverted
// index for conservative library-wide full-text prefiltering.
//
// Lock ordering (strictly enforced): flushMu -> mu -> bgMu.
type libraryInvertedIndex struct {
	dir                  string
	maxMemoryBytes       int64
	maxDiskBytes         int64
	flushDirtyThreshold  int
	flushDebounce        time.Duration
	compactMinTombstones int
	compactMaxTombstones int

	flushMu sync.Mutex

	mu                   sync.RWMutex
	books                map[string]libraryBookRecord
	postings             map[uint64]postingList
	tombstones           []uint64
	tombstoneCount       int
	nextDocID            uint32
	completeBookCount    int
	activeDocCount       int
	postingPayloadBytes  int64
	compactEpoch         uint64
	mutationSeq          uint64
	flushedSeq           uint64
	dirtyOps             int
	corruptFallbackCount int64
	diskBytes            int64
	compactions          int64
	flushes              int64

	bgMu               sync.Mutex
	closed             bool
	bgStarted          bool
	immediateRequested bool
	wakeCh             chan struct{}
	stopCh             chan struct{}
	bgWg               sync.WaitGroup
}

func newLibraryInvertedIndex(cacheDir string) *libraryInvertedIndex {
	var indexDir string
	if trimmed := strings.TrimSpace(cacheDir); trimmed != "" {
		indexDir = filepath.Join(filepath.Clean(trimmed), libraryIndexDirName)
	}
	idx := &libraryInvertedIndex{
		dir:                  indexDir,
		maxMemoryBytes:       defaultMaxIndexMemoryBytes,
		maxDiskBytes:         defaultMaxIndexMemoryBytes,
		flushDirtyThreshold:  defaultFlushDirtyThreshold,
		flushDebounce:        defaultFlushDebounce,
		compactMinTombstones: defaultCompactMinTombstones,
		compactMaxTombstones: defaultCompactMaxTombstones,
		books:                make(map[string]libraryBookRecord),
		postings:             make(map[uint64]postingList),
		wakeCh:               make(chan struct{}, 1),
		stopCh:               make(chan struct{}),
	}
	if idx.dir != "" {
		idx.loadFromDisk()
	}
	return idx
}

func (idx *libraryInvertedIndex) Close() error {
	if idx == nil {
		return nil
	}
	idx.bgMu.Lock()
	if !idx.closed {
		idx.closed = true
		close(idx.stopCh)
	}
	idx.bgMu.Unlock()

	idx.bgWg.Wait()
	return idx.Flush()
}

func (idx *libraryInvertedIndex) Flush() error {
	if idx == nil || idx.dir == "" {
		return nil
	}
	idx.flushMu.Lock()
	defer idx.flushMu.Unlock()

	idx.mu.RLock()
	seq := idx.mutationSeq
	if seq == idx.flushedSeq {
		idx.mu.RUnlock()
		return nil
	}
	snapDirtyOps := idx.dirtyOps
	encoded := idx.encodeSnapshotLocked()
	idx.mu.RUnlock()

	if err := idx.writeSnapshotFile(encoded); err != nil {
		return err
	}

	idx.mu.Lock()
	if seq > idx.flushedSeq {
		idx.flushedSeq = seq
	}
	if idx.mutationSeq == idx.flushedSeq {
		idx.dirtyOps = 0
	} else if idx.dirtyOps >= snapDirtyOps {
		idx.dirtyOps -= snapDirtyOps
	} else {
		idx.dirtyOps = 0
	}
	idx.diskBytes = int64(len(encoded))
	idx.flushes++
	idx.mu.Unlock()
	return nil
}

func (idx *libraryInvertedIndex) Compact() {
	if idx == nil {
		return
	}
	idx.mu.Lock()
	if idx.tombstoneCount == 0 {
		idx.mu.Unlock()
		return
	}
	idx.compactLocked()
	idx.mutationSeq++
	idx.dirtyOps++
	immediate := idx.dirtyOps >= idx.flushDirtyThreshold
	idx.mu.Unlock()

	idx.scheduleAsyncFlush(immediate)
}

func (idx *libraryInvertedIndex) UpsertBook(
	bookID, versionTag, format string, sectionCount int, collector *libraryBookGramCollector,
) {
	if idx == nil || bookID == "" || versionTag == "" {
		return
	}
	if sectionCount < 0 {
		sectionCount = 0
	}

	idx.mu.Lock()
	if collector == nil || collector.Incomplete() {
		hasText := collector != nil && collector.HasText()
		if prev, ok := idx.books[bookID]; ok {
			if !prev.complete && prev.hasText == hasText &&
				prev.versionTag == versionTag && prev.format == format && prev.sectionCount == sectionCount {
				idx.mu.Unlock()
				return
			}
			idx.detachBookLocked(prev)
		}
		idx.books[bookID] = libraryBookRecord{
			bookID:       bookID,
			versionTag:   versionTag,
			format:       format,
			sectionCount: sectionCount,
			complete:     false,
			hasText:      hasText,
		}
		if idx.shouldCompactLocked() {
			idx.compactLocked()
		}
		immediate := idx.markDirtyLocked(1)
		idx.mu.Unlock()
		idx.scheduleAsyncFlush(immediate)
		return
	}

	if !collector.HasText() || len(collector.grams) == 0 {
		if prev, ok := idx.books[bookID]; ok {
			if prev.complete && !prev.hasText &&
				prev.versionTag == versionTag && prev.format == format && prev.sectionCount == sectionCount {
				idx.mu.Unlock()
				return
			}
			idx.detachBookLocked(prev)
		}
		idx.books[bookID] = libraryBookRecord{
			bookID:       bookID,
			versionTag:   versionTag,
			format:       format,
			sectionCount: sectionCount,
			complete:     true,
			hasText:      false,
		}
		idx.completeBookCount++
		if idx.shouldCompactLocked() {
			idx.compactLocked()
		}
		immediate := idx.markDirtyLocked(1)
		idx.mu.Unlock()
		idx.scheduleAsyncFlush(immediate)
		return
	}

	// Detach any prior record for bookID before checking the memory ceiling so
	// updating an existing book can reclaim its own superseded postings via compaction.
	if prev, ok := idx.books[bookID]; ok {
		delete(idx.books, bookID)
		idx.detachBookLocked(prev)
	}

	// Enforce soft memory ceiling before inserting postings. If we exceed the
	// ceiling even after reclaiming tombstones, fall back to marking this book
	// incomplete so ClassifyBook returns libraryIndexUnindexed (zero false negatives).
	if idx.maxMemoryBytes > 0 {
		estAdded := idx.estimateUpsertBytesLocked(collector.grams)
		if idx.estimatedMemoryBytesLocked()+estAdded > idx.maxMemoryBytes {
			if idx.tombstoneCount > 0 {
				idx.compactLocked()
				estAdded = idx.estimateUpsertBytesLocked(collector.grams)
			}
			if idx.estimatedMemoryBytesLocked()+estAdded > idx.maxMemoryBytes {
				idx.books[bookID] = libraryBookRecord{
					bookID:       bookID,
					versionTag:   versionTag,
					format:       format,
					sectionCount: sectionCount,
					complete:     false,
					hasText:      true,
				}
				immediate := idx.markDirtyLocked(1)
				idx.mu.Unlock()
				idx.scheduleAsyncFlush(immediate)
				return
			}
		}
	}

	if idx.nextDocID == math.MaxUint32 {
		if idx.tombstoneCount > 0 {
			idx.compactLocked()
		}
		if idx.nextDocID == math.MaxUint32 {
			idx.books[bookID] = libraryBookRecord{
				bookID:       bookID,
				versionTag:   versionTag,
				format:       format,
				sectionCount: sectionCount,
				complete:     false,
				hasText:      true,
			}
			immediate := idx.markDirtyLocked(1)
			idx.mu.Unlock()
			idx.scheduleAsyncFlush(immediate)
			return
		}
	}

	docID := idx.nextDocID + 1
	idx.nextDocID = docID
	for gram := range collector.grams {
		pl := idx.postings[gram]
		added := pl.appendDocID(docID)
		idx.postings[gram] = pl
		idx.postingPayloadBytes += int64(added)
	}

	idx.books[bookID] = libraryBookRecord{
		bookID:       bookID,
		versionTag:   versionTag,
		format:       format,
		sectionCount: sectionCount,
		docID:        docID,
		complete:     true,
		hasText:      true,
	}
	idx.completeBookCount++
	idx.activeDocCount++

	if idx.shouldCompactLocked() {
		idx.compactLocked()
	}
	immediate := idx.markDirtyLocked(1)
	idx.mu.Unlock()
	idx.scheduleAsyncFlush(immediate)
}

func (idx *libraryInvertedIndex) PurgeBook(bookID string) {
	if idx == nil || bookID == "" {
		return
	}
	idx.mu.Lock()
	prev, ok := idx.books[bookID]
	if !ok {
		idx.mu.Unlock()
		return
	}
	delete(idx.books, bookID)
	idx.detachBookLocked(prev)
	if idx.shouldCompactLocked() {
		idx.compactLocked()
	}
	immediate := idx.markDirtyLocked(1)
	idx.mu.Unlock()
	idx.scheduleAsyncFlush(immediate)
}

func (idx *libraryInvertedIndex) PurgeBooks(bookIDs []string) {
	if idx == nil || len(bookIDs) == 0 {
		return
	}
	idx.mu.Lock()
	removed := 0
	for _, bookID := range bookIDs {
		if bookID == "" {
			continue
		}
		prev, ok := idx.books[bookID]
		if !ok {
			continue
		}
		delete(idx.books, bookID)
		idx.detachBookLocked(prev)
		removed++
	}
	if removed == 0 {
		idx.mu.Unlock()
		return
	}
	if idx.shouldCompactLocked() {
		idx.compactLocked()
	}
	immediate := idx.markDirtyLocked(removed)
	idx.mu.Unlock()
	idx.scheduleAsyncFlush(immediate)
}

func (idx *libraryInvertedIndex) PrepareQuery(query string) *libraryQueryPlan {
	if idx == nil {
		return &libraryQueryPlan{conservativeAll: true}
	}
	trimmed := strings.TrimSpace(query)
	if trimmed == "" || !utf8.ValidString(trimmed) {
		return idx.conservativeQueryPlan()
	}

	queryRunes := make([]rune, 0, utf8.RuneCountInString(trimmed))
	for _, r := range trimmed {
		if isSpecialCaseFoldingRune(r) {
			return idx.conservativeQueryPlan()
		}
		queryRunes = append(queryRunes, foldRuneForLibraryIndex(r))
	}
	if len(queryRunes) == 0 {
		return idx.conservativeQueryPlan()
	}

	// Build required query gram keys before acquiring RLock.
	var grams []uint64
	switch len(queryRunes) {
	case 1:
		grams = []uint64{makeGram1(queryRunes[0])}
	case 2:
		g2 := makeGram2(queryRunes[0], queryRunes[1])
		g1a := makeGram1(queryRunes[0])
		g1b := makeGram1(queryRunes[1])
		if g1a == g1b {
			grams = []uint64{g2, g1a}
		} else {
			grams = []uint64{g2, g1a, g1b}
		}
	default:
		n := len(queryRunes) - 2
		grams = make([]uint64, 0, n)
		if n <= 8 {
			for i := 0; i < n; i++ {
				g := makeGram3(queryRunes[i], queryRunes[i+1], queryRunes[i+2])
				if !slices.Contains(grams, g) {
					grams = append(grams, g)
				}
			}
		} else {
			seen := make(map[uint64]struct{}, n)
			for i := 0; i < n; i++ {
				g := makeGram3(queryRunes[i], queryRunes[i+1], queryRunes[i+2])
				if _, dup := seen[g]; !dup {
					seen[g] = struct{}{}
					grams = append(grams, g)
				}
			}
		}
	}

	idx.mu.RLock()
	defer idx.mu.RUnlock()

	plan := &libraryQueryPlan{
		compactEpoch: idx.compactEpoch,
		maxDocID:     idx.nextDocID,
	}
	if idx.activeDocCount == 0 || idx.nextDocID == 0 {
		return plan
	}

	// O(1) existence check for every required gram: any missing gram guarantees zero matches.
	lists := make([]postingList, 0, len(grams))
	for _, g := range grams {
		pl, ok := idx.postings[g]
		if !ok || pl.count == 0 {
			return plan
		}
		lists = append(lists, pl)
	}

	// For 2-rune queries, every book containing 2-gram(r0, r1) also contains
	// 1-gram(r0) and 1-gram(r1). Having already verified all three exist, keep
	// the 2-gram list (plus any unexpectedly shorter list) sorted shortest-first.
	if len(queryRunes) == 2 && len(lists) > 1 {
		g2Count := lists[0].count
		filtered := lists[:1]
		for _, pl := range lists[1:] {
			if pl.count < g2Count {
				filtered = append(filtered, pl)
			}
		}
		lists = filtered
	}

	if len(lists) > 1 {
		slices.SortFunc(lists, func(a, b postingList) int {
			if a.count < b.count {
				return -1
			}
			if a.count > b.count {
				return 1
			}
			return 0
		})
	}
	if len(lists) > maxQueryIntersectPostings {
		// All unique 3-grams were checked for existence above; intersecting the
		// shortest lists remains strictly conservative (zero false negatives).
		lists = lists[:maxQueryIntersectPostings]
	}

	cands := idx.decodeActivePostingsLocked(lists[0])
	if len(cands) == 0 {
		return plan
	}
	for _, pl := range lists[1:] {
		cands = intersectSortedDocIDs(cands, pl)
		if len(cands) == 0 {
			return plan
		}
	}

	maxCand := cands[len(cands)-1]
	bits := make([]uint64, int(maxCand>>6)+1)
	for _, id := range cands {
		bits[id>>6] |= 1 << (id & 63)
	}
	plan.hasAnyCandidate = true
	plan.candidateBits = bits
	plan.candidateCount = len(cands)
	return plan
}

// ClassifyBook decides in O(1) with zero heap allocations whether bookID at
// versionTag can be skipped or must be scanned/verified.
func (idx *libraryInvertedIndex) ClassifyBook(
	plan *libraryQueryPlan, bookID, versionTag string,
) libraryIndexDecision {
	if idx == nil || plan == nil || bookID == "" || versionTag == "" {
		return libraryIndexUnindexed
	}
	idx.mu.RLock()
	rec, ok := idx.books[bookID]
	if !ok || !rec.complete || rec.versionTag != versionTag {
		idx.mu.RUnlock()
		return libraryIndexUnindexed
	}
	if !rec.hasText {
		idx.mu.RUnlock()
		return libraryIndexNoText
	}
	if plan.conservativeAll || plan.compactEpoch != idx.compactEpoch || rec.docID > plan.maxDocID {
		idx.mu.RUnlock()
		return libraryIndexCandidate
	}
	idx.mu.RUnlock()

	if !plan.hasAnyCandidate || rec.docID == 0 {
		return libraryIndexNoMatch
	}
	wordIdx := int(rec.docID >> 6)
	if wordIdx < len(plan.candidateBits) && (plan.candidateBits[wordIdx]&(1<<(rec.docID&63))) != 0 {
		return libraryIndexCandidate
	}
	return libraryIndexNoMatch
}

func (idx *libraryInvertedIndex) Stats() libraryIndexStats {
	if idx == nil {
		return libraryIndexStats{}
	}
	idx.mu.RLock()
	defer idx.mu.RUnlock()

	incomplete := len(idx.books) - idx.completeBookCount
	noText := idx.completeBookCount - idx.activeDocCount
	return libraryIndexStats{
		IndexedBooks:         idx.completeBookCount,
		ActiveBooks:          idx.activeDocCount,
		NoTextBooks:          noText,
		IncompleteBooks:      incomplete,
		Tombstones:           idx.tombstoneCount,
		TermCount:            len(idx.postings),
		PostingBytes:         idx.postingPayloadBytes,
		EstimatedMemoryBytes: idx.estimatedMemoryBytesLocked(),
		CorruptFallbackCount: idx.corruptFallbackCount,
		DiskBytes:            idx.diskBytes,
		Compactions:          idx.compactions,
		Flushes:              idx.flushes,
	}
}

func (idx *libraryInvertedIndex) conservativeQueryPlan() *libraryQueryPlan {
	idx.mu.RLock()
	plan := &libraryQueryPlan{
		conservativeAll: true,
		compactEpoch:    idx.compactEpoch,
		maxDocID:        idx.nextDocID,
		hasAnyCandidate: idx.activeDocCount > 0,
		candidateCount:  idx.activeDocCount,
	}
	idx.mu.RUnlock()
	return plan
}

func (idx *libraryInvertedIndex) detachBookLocked(prev libraryBookRecord) {
	if prev.docID != 0 {
		idx.setTombstoneLocked(prev.docID)
		idx.activeDocCount--
	}
	if prev.complete {
		idx.completeBookCount--
	}
}

func (idx *libraryInvertedIndex) setTombstoneLocked(docID uint32) {
	if docID == 0 {
		return
	}
	wordIdx := int(docID >> 6)
	if wordIdx >= len(idx.tombstones) {
		grown := make([]uint64, wordIdx+1)
		copy(grown, idx.tombstones)
		idx.tombstones = grown
	}
	mask := uint64(1) << (docID & 63)
	if idx.tombstones[wordIdx]&mask == 0 {
		idx.tombstones[wordIdx] |= mask
		idx.tombstoneCount++
	}
}

func (idx *libraryInvertedIndex) isTombstonedLocked(docID uint32) bool {
	wordIdx := int(docID >> 6)
	return wordIdx < len(idx.tombstones) && (idx.tombstones[wordIdx]&(1<<(docID&63))) != 0
}

func (idx *libraryInvertedIndex) shouldCompactLocked() bool {
	if idx.tombstoneCount == 0 {
		return false
	}
	if idx.tombstoneCount >= idx.compactMaxTombstones {
		return true
	}
	return idx.tombstoneCount >= idx.compactMinTombstones && idx.tombstoneCount >= idx.activeDocCount
}

func (idx *libraryInvertedIndex) estimatedMemoryBytesLocked() int64 {
	return int64(len(idx.postings))*estimatedTermOverheadBytes +
		idx.postingPayloadBytes +
		int64(len(idx.books))*estimatedBookOverheadBytes +
		int64(len(idx.tombstones))*8
}

func (idx *libraryInvertedIndex) estimateUpsertBytesLocked(grams map[uint64]struct{}) int64 {
	var added int64 = estimatedBookOverheadBytes
	for g := range grams {
		if pl, exists := idx.postings[g]; !exists {
			added += estimatedTermOverheadBytes
		} else if pl.count == 1 {
			added += 8 // transitions singleton -> delta slice
		} else {
			added += 3 // upper-bound typical delta uvarint
		}
	}
	return added
}

func (idx *libraryInvertedIndex) markDirtyLocked(ops int) bool {
	idx.mutationSeq++
	idx.dirtyOps += ops
	return idx.dirtyOps >= idx.flushDirtyThreshold
}

func (idx *libraryInvertedIndex) decodeActivePostingsLocked(pl postingList) []uint32 {
	if pl.count == 0 {
		return nil
	}
	if pl.count == 1 {
		if idx.isTombstonedLocked(pl.last) {
			return nil
		}
		return []uint32{pl.last}
	}
	out := make([]uint32, 0, pl.count)
	var cur uint32
	pos := 0
	data := pl.data
	for pos < len(data) {
		delta, nextPos, ok := decodeUvarintFast(data, pos)
		if !ok {
			break
		}
		pos = nextPos
		cur += uint32(delta)
		if !idx.isTombstonedLocked(cur) {
			out = append(out, cur)
		}
	}
	return out
}

func intersectSortedDocIDs(cands []uint32, pl postingList) []uint32 {
	if len(cands) == 0 || pl.count == 0 {
		return cands[:0]
	}
	minCand := cands[0]
	maxCand := cands[len(cands)-1]
	if pl.last < minCand {
		return cands[:0]
	}
	if pl.count == 1 {
		if _, found := slices.BinarySearch(cands, pl.last); found {
			cands[0] = pl.last
			return cands[:1]
		}
		return cands[:0]
	}

	out := 0
	ci := 0
	var cur uint32
	pos := 0
	data := pl.data
	for pos < len(data) && ci < len(cands) {
		delta, nextPos, ok := decodeUvarintFast(data, pos)
		if !ok {
			break
		}
		pos = nextPos
		cur += uint32(delta)
		if cur > maxCand {
			break
		}
		for ci < len(cands) && cands[ci] < cur {
			ci++
		}
		if ci < len(cands) && cands[ci] == cur {
			cands[out] = cur
			out++
			ci++
		}
	}
	return cands[:out]
}

func (idx *libraryInvertedIndex) compactLocked() {
	if idx.tombstoneCount == 0 {
		return
	}

	type activeBookRef struct {
		bookID string
		oldID  uint32
	}
	active := make([]activeBookRef, 0, idx.activeDocCount)
	for id, rec := range idx.books {
		if rec.complete && rec.hasText && rec.docID != 0 && !idx.isTombstonedLocked(rec.docID) {
			active = append(active, activeBookRef{bookID: id, oldID: rec.docID})
		}
	}
	if len(active) == 0 {
		idx.postings = make(map[uint64]postingList)
		idx.postingPayloadBytes = 0
		idx.tombstones = nil
		idx.tombstoneCount = 0
		idx.nextDocID = 0
		idx.activeDocCount = 0
		idx.compactEpoch++
		idx.compactions++
		return
	}

	// Preserve docID order so remapped posting lists remain strictly ascending without re-sorting.
	slices.SortFunc(active, func(a, b activeBookRef) int {
		if a.oldID < b.oldID {
			return -1
		}
		if a.oldID > b.oldID {
			return 1
		}
		return 0
	})

	remap := make([]uint32, int(idx.nextDocID)+1)
	for i, ref := range active {
		newID := uint32(i + 1)
		remap[ref.oldID] = newID
		rec := idx.books[ref.bookID]
		rec.docID = newID
		idx.books[ref.bookID] = rec
	}

	type compactedEntry struct {
		gram  uint64
		count uint32
		last  uint32
		start int
		end   int
	}
	entries := make([]compactedEntry, 0, len(idx.postings))
	slab := make([]byte, 0, int(idx.postingPayloadBytes))

	for gram, pl := range idx.postings {
		if pl.count == 0 {
			continue
		}
		if pl.count == 1 {
			if int(pl.last) < len(remap) {
				if newID := remap[pl.last]; newID != 0 {
					entries = append(entries, compactedEntry{
						gram:  gram,
						count: 1,
						last:  newID,
					})
				}
			}
			continue
		}

		var (
			oldCur   uint32
			newCount uint32
			firstNew uint32
			lastNew  uint32
			startOff = len(slab)
			pos      = 0
			data     = pl.data
		)
		for pos < len(data) {
			delta, nextPos, ok := decodeUvarintFast(data, pos)
			if !ok {
				break
			}
			pos = nextPos
			oldCur += uint32(delta)
			if int(oldCur) >= len(remap) {
				continue
			}
			newID := remap[oldCur]
			if newID == 0 {
				continue
			}
			switch newCount {
			case 0:
				firstNew = newID
				lastNew = newID
				newCount = 1
			case 1:
				slab = binary.AppendUvarint(slab, uint64(firstNew))
				slab = binary.AppendUvarint(slab, uint64(newID-firstNew))
				lastNew = newID
				newCount = 2
			default:
				slab = binary.AppendUvarint(slab, uint64(newID-lastNew))
				lastNew = newID
				newCount++
			}
		}
		switch newCount {
		case 0:
			continue
		case 1:
			entries = append(entries, compactedEntry{
				gram:  gram,
				count: 1,
				last:  firstNew,
			})
		default:
			entries = append(entries, compactedEntry{
				gram:  gram,
				count: newCount,
				last:  lastNew,
				start: startOff,
				end:   len(slab),
			})
		}
	}

	slab = slices.Clip(slab)
	newPostings := make(map[uint64]postingList, len(entries))
	for _, e := range entries {
		var data []byte
		if e.count >= 2 {
			data = slab[e.start:e.end:e.end]
		}
		newPostings[e.gram] = postingList{
			count: e.count,
			last:  e.last,
			data:  data,
		}
	}

	idx.postings = newPostings
	idx.postingPayloadBytes = int64(len(slab))
	idx.tombstones = nil
	idx.tombstoneCount = 0
	idx.nextDocID = uint32(len(active))
	idx.activeDocCount = len(active)
	idx.compactEpoch++
	idx.compactions++
}

func (idx *libraryInvertedIndex) scheduleAsyncFlush(immediate bool) {
	if idx == nil || idx.dir == "" {
		return
	}
	idx.bgMu.Lock()
	if idx.closed {
		idx.bgMu.Unlock()
		return
	}
	if immediate {
		idx.immediateRequested = true
	}
	if !idx.bgStarted {
		idx.bgStarted = true
		idx.bgWg.Add(1)
		go idx.backgroundLoop()
	}
	select {
	case idx.wakeCh <- struct{}{}:
	default:
	}
	idx.bgMu.Unlock()
}

func (idx *libraryInvertedIndex) isDirty() bool {
	idx.mu.RLock()
	dirty := idx.mutationSeq != idx.flushedSeq
	idx.mu.RUnlock()
	return dirty
}

func (idx *libraryInvertedIndex) needsImmediateFlush() bool {
	idx.mu.RLock()
	need := idx.mutationSeq != idx.flushedSeq && idx.dirtyOps >= idx.flushDirtyThreshold
	idx.mu.RUnlock()
	return need
}

func (idx *libraryInvertedIndex) backgroundLoop() {
	defer idx.bgWg.Done()

	var (
		timer   *time.Timer
		timerCh <-chan time.Time
	)
	stopTimer := func() {
		if timer != nil {
			timer.Stop()
			timer = nil
			timerCh = nil
		}
	}
	defer stopTimer()

	for {
		select {
		case <-idx.stopCh:
			return
		case <-idx.wakeCh:
			idx.bgMu.Lock()
			immediate := idx.immediateRequested
			idx.immediateRequested = false
			idx.bgMu.Unlock()

			if immediate && idx.needsImmediateFlush() {
				stopTimer()
				_ = idx.Flush()
				continue
			}
			if !idx.isDirty() {
				stopTimer()
				continue
			}
			if timer == nil {
				debounce := idx.flushDebounce
				if debounce <= 0 {
					debounce = defaultFlushDebounce
				}
				timer = time.NewTimer(debounce)
				timerCh = timer.C
			}
		case <-timerCh:
			timer = nil
			timerCh = nil
			if idx.isDirty() {
				_ = idx.Flush()
			}
		}
	}
}

func (idx *libraryInvertedIndex) encodeSnapshotLocked() []byte {
	grams := make([]uint64, 0, len(idx.postings))
	for g, pl := range idx.postings {
		if pl.count > 0 {
			grams = append(grams, g)
		}
	}
	slices.Sort(grams)

	bookIDs := make([]string, 0, len(idx.books))
	for id := range idx.books {
		bookIDs = append(bookIDs, id)
	}
	slices.Sort(bookIDs)

	estSize := libraryIndexHeaderSize +
		len(idx.tombstones)*8 +
		len(bookIDs)*96 +
		len(grams)*8 +
		int(idx.postingPayloadBytes) +
		libraryIndexTrailerSize
	buf := make([]byte, libraryIndexHeaderSize, estSize)

	copy(buf[0:4], libraryIndexMagic)
	buf[4] = libraryIndexFormatVersion
	buf[5] = 0
	buf[6] = 0
	buf[7] = 0
	binary.LittleEndian.PutUint32(buf[8:12], idx.nextDocID)
	binary.LittleEndian.PutUint32(buf[12:16], uint32(len(bookIDs)))
	binary.LittleEndian.PutUint32(buf[16:20], uint32(len(idx.tombstones)))
	binary.LittleEndian.PutUint32(buf[20:24], uint32(len(grams)))

	for _, word := range idx.tombstones {
		buf = binary.LittleEndian.AppendUint64(buf, word)
	}

	for _, id := range bookIDs {
		rec := idx.books[id]
		var flags uint8
		if rec.complete {
			flags |= libraryBookFlagComplete
		}
		if rec.hasText {
			flags |= libraryBookFlagHasText
		}
		buf = append(buf, flags)
		buf = binary.AppendUvarint(buf, uint64(rec.docID))
		buf = binary.AppendUvarint(buf, uint64(rec.sectionCount))
		buf = binary.AppendUvarint(buf, uint64(len(rec.bookID)))
		buf = append(buf, rec.bookID...)
		buf = binary.AppendUvarint(buf, uint64(len(rec.versionTag)))
		buf = append(buf, rec.versionTag...)
		buf = binary.AppendUvarint(buf, uint64(len(rec.format)))
		buf = append(buf, rec.format...)
	}

	var prevGram uint64
	for _, g := range grams {
		pl := idx.postings[g]
		delta := g - prevGram
		prevGram = g
		buf = binary.AppendUvarint(buf, delta)
		buf = binary.AppendUvarint(buf, uint64(pl.count))
		if pl.count == 1 {
			buf = binary.AppendUvarint(buf, uint64(pl.last))
		} else {
			buf = binary.AppendUvarint(buf, uint64(len(pl.data)))
			buf = append(buf, pl.data...)
		}
	}

	crc := crc32.ChecksumIEEE(buf)
	buf = binary.LittleEndian.AppendUint32(buf, crc)
	return buf
}

func (idx *libraryInvertedIndex) writeSnapshotFile(data []byte) error {
	if err := os.MkdirAll(idx.dir, 0700); err != nil {
		return err
	}
	dir, err := openCacheDir(nil, idx.dir)
	if err != nil {
		return err
	}
	defer dir.Close()

	tmpName := ".tmp-" + rand.Text()
	tmp, err := dir.OpenFile(tmpName, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	n, writeErr := tmp.Write(data)
	if writeErr == nil && n != len(data) {
		writeErr = io.ErrShortWrite
	}
	var syncErr error
	if writeErr == nil {
		syncErr = tmp.Sync()
	}
	closeErr := tmp.Close()
	err = errors.Join(writeErr, syncErr, closeErr)
	if err == nil {
		err = dir.Rename(tmpName, libraryIndexFilename)
	}
	if err != nil {
		_ = dir.Remove(tmpName)
		return err
	}
	return nil
}

func (idx *libraryInvertedIndex) loadFromDisk() {
	info, err := os.Lstat(idx.dir)
	if err != nil {
		if os.IsNotExist(err) {
			return
		}
		idx.corruptFallbackCount++
		return
	}
	if !info.IsDir() {
		idx.corruptFallbackCount++
		return
	}

	dir, err := openCacheDir(nil, idx.dir)
	if err != nil {
		idx.corruptFallbackCount++
		return
	}
	defer dir.Close()

	fInfo, err := dir.Lstat(libraryIndexFilename)
	if err != nil {
		if os.IsNotExist(err) {
			return
		}
		idx.corruptFallbackCount++
		return
	}
	if !fInfo.Mode().IsRegular() || fInfo.Size() <= 0 ||
		(idx.maxDiskBytes > 0 && fInfo.Size() > idx.maxDiskBytes) ||
		fInfo.Size() > math.MaxInt {
		idx.corruptFallbackCount++
		return
	}

	f, err := dir.Open(libraryIndexFilename)
	if err != nil {
		idx.corruptFallbackCount++
		return
	}
	defer f.Close()

	opened, err := f.Stat()
	if err != nil || !os.SameFile(fInfo, opened) || opened.Size() != fInfo.Size() {
		idx.corruptFallbackCount++
		return
	}

	data := make([]byte, fInfo.Size())
	if _, err := io.ReadFull(f, data); err != nil {
		idx.corruptFallbackCount++
		return
	}

	if !idx.decodeAndInstallSnapshot(data) {
		idx.corruptFallbackCount++
		return
	}
	idx.diskBytes = fInfo.Size()
}

func readSnapshotUvarint(data []byte, off *int, end int) (uint64, bool) {
	if *off >= end {
		return 0, false
	}
	v := data[*off]
	if v < 0x80 {
		*off++
		return uint64(v), true
	}
	u, n := binary.Uvarint(data[*off:end])
	if n <= 0 {
		return 0, false
	}
	*off += n
	return u, true
}

func readSnapshotString(data []byte, off *int, end int) (string, bool) {
	n, ok := readSnapshotUvarint(data, off, end)
	if !ok || n > uint64(end-*off) {
		return "", false
	}
	s := string(data[*off : *off+int(n)])
	*off += int(n)
	return s, true
}

func readSnapshotFormat(data []byte, off *int, end int) (string, bool) {
	n, ok := readSnapshotUvarint(data, off, end)
	if !ok || n > uint64(end-*off) {
		return "", false
	}
	raw := data[*off : *off+int(n)]
	*off += int(n)
	switch string(raw) {
	case "":
		return "", true
	case "epub":
		return "epub", true
	case "pdf":
		return "pdf", true
	case "mobi":
		return "mobi", true
	case "azw3":
		return "azw3", true
	case "cbz":
		return "cbz", true
	default:
		return string(raw), true
	}
}

func (idx *libraryInvertedIndex) decodeAndInstallSnapshot(data []byte) bool {
	if len(data) < libraryIndexHeaderSize+libraryIndexTrailerSize {
		return false
	}
	if string(data[0:4]) != libraryIndexMagic ||
		data[4] != libraryIndexFormatVersion ||
		data[5] != 0 || data[6] != 0 || data[7] != 0 {
		return false
	}
	payloadEnd := len(data) - libraryIndexTrailerSize
	wantCRC := binary.LittleEndian.Uint32(data[payloadEnd:])
	if crc32.ChecksumIEEE(data[:payloadEnd]) != wantCRC {
		return false
	}

	nextDocID := binary.LittleEndian.Uint32(data[8:12])
	bookCount := binary.LittleEndian.Uint32(data[12:16])
	tombstoneWords := binary.LittleEndian.Uint32(data[16:20])
	termCount := binary.LittleEndian.Uint32(data[20:24])

	off := libraryIndexHeaderSize

	// Validate and decode tombstone bitset.
	if nextDocID == 0 {
		if tombstoneWords != 0 {
			return false
		}
	} else if tombstoneWords > (nextDocID>>6)+1 {
		return false
	}
	if uint64(tombstoneWords)*8 > uint64(payloadEnd-off) {
		return false
	}
	var tombstones []uint64
	tombstoneCount := 0
	if tombstoneWords > 0 {
		tombstones = make([]uint64, tombstoneWords)
		maxWordIdx := int(nextDocID >> 6)
		maxBitInLastWord := nextDocID & 63
		for i := range int(tombstoneWords) {
			w := binary.LittleEndian.Uint64(data[off : off+8])
			off += 8
			if i == 0 && (w&1) != 0 {
				return false // docID 0 is never valid
			}
			if i == maxWordIdx && maxBitInLastWord < 63 && (w>>(maxBitInLastWord+1)) != 0 {
				return false // bit set above nextDocID
			}
			tombstones[i] = w
			tombstoneCount += bits.OnesCount64(w)
		}
	}
	if tombstoneCount > int(nextDocID) {
		return false
	}

	isTombstoned := func(docID uint32) bool {
		w := int(docID >> 6)
		return w < len(tombstones) && (tombstones[w]&(1<<(docID&63))) != 0
	}

	// Validate and decode book metadata records.
	if uint64(bookCount)*8 > uint64(payloadEnd-off) {
		return false
	}
	books := make(map[string]libraryBookRecord, bookCount)
	var seenDocIDs []uint64
	if nextDocID > 0 {
		seenDocIDs = make([]uint64, int(nextDocID>>6)+1)
	}
	completeBookCount := 0
	activeDocCount := 0

	for range int(bookCount) {
		if off >= payloadEnd {
			return false
		}
		flags := data[off]
		off++
		if flags&^libraryBookAllFlags != 0 {
			return false
		}
		complete := flags&libraryBookFlagComplete != 0
		hasText := flags&libraryBookFlagHasText != 0

		rawDocID, ok := readSnapshotUvarint(data, &off, payloadEnd)
		if !ok || rawDocID > uint64(nextDocID) {
			return false
		}
		rawSecCount, ok := readSnapshotUvarint(data, &off, payloadEnd)
		if !ok || rawSecCount > math.MaxInt {
			return false
		}
		bookID, ok := readSnapshotString(data, &off, payloadEnd)
		if !ok || bookID == "" {
			return false
		}
		versionTag, ok := readSnapshotString(data, &off, payloadEnd)
		if !ok || versionTag == "" {
			return false
		}
		format, ok := readSnapshotFormat(data, &off, payloadEnd)
		if !ok {
			return false
		}
		if _, dup := books[bookID]; dup {
			return false
		}

		docID := uint32(rawDocID)
		if !complete || !hasText {
			if docID != 0 {
				return false
			}
		} else {
			if docID == 0 || isTombstoned(docID) {
				return false
			}
			w := int(docID >> 6)
			mask := uint64(1) << (docID & 63)
			if seenDocIDs[w]&mask != 0 {
				return false
			}
			seenDocIDs[w] |= mask
			activeDocCount++
		}
		if complete {
			completeBookCount++
		}
		books[bookID] = libraryBookRecord{
			bookID:       bookID,
			versionTag:   versionTag,
			format:       format,
			sectionCount: int(rawSecCount),
			docID:        docID,
			complete:     complete,
			hasText:      hasText,
		}
	}

	// Validate and decode postings.
	if uint64(termCount)*3 > uint64(payloadEnd-off) {
		return false
	}
	if idx.maxMemoryBytes > 0 && int64(termCount)*estimatedTermOverheadBytes > idx.maxMemoryBytes {
		return false
	}

	type decodedTerm struct {
		gram     uint64
		count    uint32
		last     uint32
		rawStart int
		rawEnd   int
	}
	terms := make([]decodedTerm, 0, termCount)
	var (
		prevGram          uint64
		totalPayloadBytes int64
	)

	for i := range int(termCount) {
		delta, ok := readSnapshotUvarint(data, &off, payloadEnd)
		if !ok {
			return false
		}
		if i > 0 && (delta == 0 || delta > math.MaxUint64-prevGram) {
			return false
		}
		gram := prevGram + delta
		prevGram = gram
		if !isValidGramKey(gram) {
			return false
		}

		docCount, ok := readSnapshotUvarint(data, &off, payloadEnd)
		if !ok || docCount == 0 || docCount > uint64(nextDocID) {
			return false
		}

		if docCount == 1 {
			soleDocID, ok := readSnapshotUvarint(data, &off, payloadEnd)
			if !ok || soleDocID == 0 || soleDocID > uint64(nextDocID) {
				return false
			}
			terms = append(terms, decodedTerm{
				gram:  gram,
				count: 1,
				last:  uint32(soleDocID),
			})
			continue
		}

		payloadLen, ok := readSnapshotUvarint(data, &off, payloadEnd)
		if !ok || payloadLen < 2 || payloadLen > uint64(payloadEnd-off) {
			return false
		}
		rawStart := off
		rawEnd := off + int(payloadLen)
		off = rawEnd

		pBytes := data[rawStart:rawEnd]
		var cur uint64
		pos := 0
		for range docCount {
			d, nextPos, ok := decodeUvarintFast(pBytes, pos)
			if !ok || d == 0 || d > uint64(nextDocID)-cur {
				return false
			}
			pos = nextPos
			cur += d
		}
		if pos != len(pBytes) {
			return false
		}
		totalPayloadBytes += int64(payloadLen)
		terms = append(terms, decodedTerm{
			gram:     gram,
			count:    uint32(docCount),
			last:     uint32(cur),
			rawStart: rawStart,
			rawEnd:   rawEnd,
		})
	}

	if off != payloadEnd {
		return false
	}

	estMem := int64(len(terms))*estimatedTermOverheadBytes +
		totalPayloadBytes +
		int64(len(books))*estimatedBookOverheadBytes +
		int64(len(tombstones))*8
	if idx.maxMemoryBytes > 0 && estMem > idx.maxMemoryBytes {
		return false
	}

	slab := make([]byte, totalPayloadBytes)
	postings := make(map[uint64]postingList, len(terms))
	slabOff := 0
	for _, t := range terms {
		var pData []byte
		if t.count >= 2 {
			n := copy(slab[slabOff:], data[t.rawStart:t.rawEnd])
			pData = slab[slabOff : slabOff+n : slabOff+n]
			slabOff += n
		}
		postings[t.gram] = postingList{
			count: t.count,
			last:  t.last,
			data:  pData,
		}
	}

	idx.books = books
	idx.postings = postings
	idx.tombstones = tombstones
	idx.tombstoneCount = tombstoneCount
	idx.nextDocID = nextDocID
	idx.completeBookCount = completeBookCount
	idx.activeDocCount = activeDocCount
	idx.postingPayloadBytes = totalPayloadBytes
	return true
}
