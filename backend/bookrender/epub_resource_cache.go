package bookrender

import (
	"archive/zip"
	"compress/flate"
	"container/list"
	"errors"
	"hash/crc32"
	"io"
	"math"
	"os"
	"path"
	"strings"
	"sync"
	"sync/atomic"

	"z-reader/backend/internal/epubzip"
)

const (
	maxMemoizedEPUBResourceBooks     = 8
	maxMemoizedEPUBPackageBooks      = 8
	maxMemoizedEPUBCSSPerBook        = 64
	maxMemoizedEPUBCSSBytesPerBook   = 1024 * 1024
	maxMemoizedMOBIResourceBooks     = 8
	maxMemoizedSearchEntries         = 2048
	maxMemoizedSearchBytes           = 16 * 1024 * 1024
	maxMemoizedValidatedCacheEntries = 2048

	// Small EPUBs resolve zip.File.DataOffset eagerly while the archive is already
	// open; larger archives defer per-entry local-header reads via epubBoundReaderAt
	// without keeping any *os.File reference alive in the cache.
	epubEagerDataOffsetLimit = 64

	epubDataOffsetUnresolved = 0
	epubDataOffsetInvalid    = -1
)

var errEPUBDirectFallback = errors.New("epub direct zip read fallback")

type epubEOFReader struct{}

// Intentionally omit io.ByteReader so flate.Reset reuses its internal rBuf while
// detaching the caller's SectionReader/*os.File with zero allocations.
func (epubEOFReader) Read([]byte) (int, error) { return 0, io.EOF }

var epubFlatePool sync.Pool

func acquireFlateReader(r io.Reader) io.ReadCloser {
	if pooled, ok := epubFlatePool.Get().(io.ReadCloser); ok {
		if resetter, ok := pooled.(flate.Resetter); ok && resetter.Reset(r, nil) == nil {
			return pooled
		}
		_ = pooled.Close()
	}
	return flate.NewReader(r)
}

func releaseFlateReader(rc io.ReadCloser, reusable bool) {
	err := rc.Close()
	if reusable && err == nil {
		// Detach the caller's SectionReader/*os.File before returning to the pool.
		if resetter, ok := rc.(flate.Resetter); ok && resetter.Reset(epubEOFReader{}, nil) == nil {
			epubFlatePool.Put(rc)
		}
	}
}

// epubBoundReaderAt delegates ReadAt to the active request's *os.File while
// openEPUBArchiveWithZip or resolveDataOffset holds exclusive ownership, and
// stays nil at rest so cached zip.File entries never retain an open FD.
type epubBoundReaderAt struct {
	r io.ReaderAt
}

func (b *epubBoundReaderAt) ReadAt(p []byte, off int64) (int, error) {
	if b.r == nil {
		return 0, io.EOF
	}
	return b.r.ReadAt(p, off)
}

type epubZipResourceEntry struct {
	name             string
	compressedSize   uint64
	uncompressedSize uint64
	crc32            uint32
	method           uint16
	canRead          bool
	isTextOnly       bool
}

type epubResourceIndex struct {
	key         string
	bookID      string
	info        os.FileInfo
	ordered     []epubZipResourceEntry
	dataOffsets []atomic.Int64 // 0=unresolved, -1=invalid, >0 => dataOffset+1
	exact       map[string]int
	folded      map[string]int
	foldedOnce  sync.Once

	resolveMu  sync.Mutex
	bound      *epubBoundReaderAt
	lazyFiles  []*zip.File
	unresolved int
}

func sameEPUBFileInfo(a, b os.FileInfo) bool {
	if a == nil || b == nil {
		return false
	}
	return os.SameFile(a, b) &&
		a.Size() == b.Size() &&
		a.ModTime().Equal(b.ModTime())
}

func (idx *epubResourceIndex) matches(info os.FileInfo) bool {
	return sameEPUBFileInfo(idx.info, info)
}

func (idx *epubResourceIndex) lookupPos(name string) (int, bool) {
	cleaned := cleanZipPath(name)
	if cleaned == "." || cleaned == ".." || strings.HasPrefix(cleaned, "../") {
		return -1, false
	}
	if pos, ok := idx.exact[cleaned]; ok {
		return pos, true
	}
	idx.foldedOnce.Do(func() {
		idx.folded = make(map[string]int, len(idx.exact))
		for pos, entry := range idx.ordered {
			folded := epubzip.FoldName(cleanZipPath(entry.name))
			if _, exists := idx.folded[folded]; !exists {
				idx.folded[folded] = pos
			}
		}
	})
	if pos, ok := idx.folded[epubzip.FoldName(cleaned)]; ok {
		return pos, true
	}
	return -1, false
}

func (idx *epubResourceIndex) lookup(name string) (*epubZipResourceEntry, bool) {
	pos, ok := idx.lookupPos(name)
	if !ok {
		return nil, false
	}
	return &idx.ordered[pos], true
}

func isSkippableResourceExt(name string) bool {
	switch strings.ToLower(path.Ext(name)) {
	case ".xhtml", ".html", ".htm", ".xml", ".opf", ".ncx", ".css", ".js", ".mjs", ".json", ".txt",
		".ttf", ".otf", ".woff", ".woff2", ".eot":
		return true
	default:
		return false
	}
}

func isInternalEPUBTextExt(name string) bool {
	switch strings.ToLower(path.Ext(name)) {
	case ".xhtml", ".html", ".htm", ".css", ".ncx", ".xml":
		return true
	default:
		return false
	}
}

func validEPUBDataOffset(fileSize, dataOff int64, compressedSize uint64) bool {
	return dataOff >= 0 && dataOff < math.MaxInt64 &&
		compressedSize <= uint64(fileSize) &&
		dataOff <= fileSize-int64(compressedSize)
}

func buildEPUBResourceIndex(cacheKey, bookID string, info os.FileInfo, zr *zip.Reader) *epubResourceIndex {
	return buildEPUBResourceIndexWithBound(cacheKey, bookID, info, zr, nil, epubEagerDataOffsetLimit)
}

func buildEPUBResourceIndexWithBound(
	cacheKey, bookID string,
	info os.FileInfo,
	zr *zip.Reader,
	bound *epubBoundReaderAt,
	eagerLimit int,
) *epubResourceIndex {
	capHint := min(len(zr.File), maxEPUBArchiveEntries)
	ordered := make([]epubZipResourceEntry, 0, capHint)
	exact := make(map[string]int, capHint)
	lazy := bound != nil && len(zr.File) > eagerLimit
	var lazyFiles []*zip.File
	if lazy {
		lazyFiles = make([]*zip.File, 0, capHint)
	}
	fileSize := int64(0)
	if info != nil {
		fileSize = info.Size()
	}

	idx := &epubResourceIndex{
		key:         cacheKey,
		bookID:      bookID,
		info:        info,
		exact:       exact,
		dataOffsets: make([]atomic.Int64, 0, capHint),
	}
	unresolved := 0
	for _, zf := range zr.File {
		if strings.HasSuffix(zf.Name, "/") {
			continue
		}
		cleaned := cleanZipPath(zf.Name)
		if _, exists := exact[cleaned]; exists {
			continue
		}
		entry := epubZipResourceEntry{
			name:             zf.Name,
			compressedSize:   zf.CompressedSize64,
			uncompressedSize: zf.UncompressedSize64,
			crc32:            zf.CRC32,
			method:           zf.Method,
		}
		var initOffset int64
		var lazyFile *zip.File
		if zf.Flags&1 == 0 && (zf.Method == zip.Store || zf.Method == zip.Deflate) {
			isRes := !isSkippableResourceExt(cleaned) && zf.UncompressedSize64 <= uint64(maxResourceBytes)
			isText := !isRes && isInternalEPUBTextExt(cleaned) && zf.UncompressedSize64 <= uint64(maxEPUBTextEntryBytes)
			if isRes || isText {
				entry.canRead = true
				entry.isTextOnly = isText
				if lazy {
					lazyFile = zf
					unresolved++
				} else if offset, err := zf.DataOffset(); err == nil &&
					(info == nil || validEPUBDataOffset(fileSize, offset, zf.CompressedSize64)) {
					initOffset = offset + 1
				} else {
					initOffset = epubDataOffsetInvalid
				}
			}
		}
		pos := len(ordered)
		ordered = append(ordered, entry)
		exact[cleaned] = pos
		idx.dataOffsets = append(idx.dataOffsets, atomic.Int64{})
		if initOffset != 0 {
			idx.dataOffsets[pos].Store(initOffset)
		}
		if lazy {
			lazyFiles = append(lazyFiles, lazyFile)
		}
	}
	idx.ordered = ordered
	if lazy && unresolved > 0 {
		bound.r = nil
		idx.bound = bound
		idx.lazyFiles = lazyFiles
		idx.unresolved = unresolved
	} else if bound != nil {
		bound.r = nil
	}
	return idx
}

func readExactAt(r io.ReaderAt, dst []byte, offset int64) error {
	if offset < 0 {
		return io.ErrUnexpectedEOF
	}
	n, err := r.ReadAt(dst, offset)
	if n == len(dst) && (err == nil || err == io.EOF) {
		return nil
	}
	if err != nil {
		return err
	}
	return io.ErrUnexpectedEOF
}

func (idx *epubResourceIndex) resolveDataOffset(file *os.File, pos int) (int64, bool) {
	if v := idx.dataOffsets[pos].Load(); v != epubDataOffsetUnresolved {
		if v == epubDataOffsetInvalid {
			return -1, false
		}
		return v - 1, true
	}
	if file == nil || idx.info == nil {
		return -1, false
	}
	idx.resolveMu.Lock()
	defer idx.resolveMu.Unlock()
	if v := idx.dataOffsets[pos].Load(); v != epubDataOffsetUnresolved {
		if v == epubDataOffsetInvalid {
			return -1, false
		}
		return v - 1, true
	}
	if idx.bound == nil || pos >= len(idx.lazyFiles) || idx.lazyFiles[pos] == nil {
		idx.dataOffsets[pos].Store(epubDataOffsetInvalid)
		return -1, false
	}
	zf := idx.lazyFiles[pos]
	idx.bound.r = file
	dataOff, err := zf.DataOffset()
	idx.bound.r = nil
	if err != nil {
		if errors.Is(err, zip.ErrFormat) {
			idx.markResolvedLocked(pos, epubDataOffsetInvalid)
		}
		return -1, false
	}
	entry := &idx.ordered[pos]
	if !validEPUBDataOffset(idx.info.Size(), dataOff, entry.compressedSize) {
		idx.markResolvedLocked(pos, epubDataOffsetInvalid)
		return -1, false
	}
	idx.markResolvedLocked(pos, dataOff+1)
	return dataOff, true
}

func (idx *epubResourceIndex) markResolvedLocked(pos int, stored int64) {
	idx.dataOffsets[pos].Store(stored)
	if pos < len(idx.lazyFiles) && idx.lazyFiles[pos] != nil {
		idx.lazyFiles[pos] = nil
		idx.unresolved--
		if idx.unresolved <= 0 {
			idx.lazyFiles = nil
			idx.bound = nil
		}
	}
}

func (idx *epubResourceIndex) readRawZipEntry(file *os.File, pos int, maxBytes int64) ([]byte, error) {
	entry := &idx.ordered[pos]
	if !entry.canRead || entry.uncompressedSize > uint64(maxBytes) ||
		entry.compressedSize > uint64(maxEPUBExpandedBytes) {
		return nil, errEPUBDirectFallback
	}
	dataOff, ok := idx.resolveDataOffset(file, pos)
	if !ok {
		return nil, errEPUBDirectFallback
	}
	var data []byte
	switch entry.method {
	case zip.Store:
		if entry.compressedSize != entry.uncompressedSize {
			return nil, errEPUBDirectFallback
		}
		data = make([]byte, int(entry.uncompressedSize))
		if len(data) > 0 {
			if err := readExactAt(file, data, dataOff); err != nil {
				return nil, errEPUBDirectFallback
			}
		}
	case zip.Deflate:
		section := io.NewSectionReader(file, dataOff, int64(entry.compressedSize))
		rc := acquireFlateReader(section)
		reusable := false
		defer func() {
			releaseFlateReader(rc, reusable)
		}()
		var err error
		if entry.uncompressedSize <= 1<<20 && entry.uncompressedSize < uint64(maxBytes) {
			buf := make([]byte, int(entry.uncompressedSize)+1)
			used := 0
			for used < len(buf) {
				n, readErr := rc.Read(buf[used:])
				used += n
				if readErr == io.EOF {
					data = buf[:used]
					reusable = true
					break
				}
				if readErr != nil {
					return nil, errEPUBDirectFallback
				}
			}
			if data == nil {
				return nil, errEPUBDirectFallback
			}
		} else {
			limit := min(maxBytes, int64(entry.uncompressedSize))
			data, err = io.ReadAll(io.LimitReader(rc, limit+1))
			if err != nil || int64(len(data)) > limit {
				return nil, errEPUBDirectFallback
			}
			reusable = true
		}
		if uint64(len(data)) != entry.uncompressedSize {
			return nil, errEPUBDirectFallback
		}
	default:
		return nil, errEPUBDirectFallback
	}
	if entry.crc32 != 0 && crc32.ChecksumIEEE(data) != entry.crc32 {
		return nil, zip.ErrChecksum
	}
	return data, nil
}

func (idx *epubResourceIndex) readRawByPath(file *os.File, relPath string, maxBytes int64) (data []byte, found, ok bool) {
	cleaned := cleanZipPath(relPath)
	if cleaned == "." || cleaned == ".." || strings.HasPrefix(cleaned, "../") {
		return nil, false, false
	}
	pos, exists := idx.lookupPos(cleaned)
	if !exists {
		return nil, false, false
	}
	raw, err := idx.readRawZipEntry(file, pos, maxBytes)
	return raw, true, err == nil
}

func (idx *epubResourceIndex) readEntry(file *os.File, relPath string) (*ResourceData, bool, error) {
	cleaned := cleanZipPath(relPath)
	if cleaned == "." || cleaned == ".." || strings.HasPrefix(cleaned, "../") {
		return nil, true, ErrResourceNotFound
	}
	pos, ok := idx.lookupPos(cleaned)
	if !ok {
		return nil, true, ErrResourceNotFound
	}
	entry := &idx.ordered[pos]
	if !entry.canRead {
		// Encrypted, unsupported-method, or skipped non-image entries are not served as resources.
		if isSkippableResourceExt(cleaned) || entry.uncompressedSize > uint64(maxResourceBytes) {
			return nil, true, ErrResourceNotFound
		}
		return nil, false, nil
	}
	if entry.isTextOnly {
		return nil, true, ErrResourceNotFound
	}
	if entry.uncompressedSize > uint64(maxResourceBytes) {
		return nil, true, ErrResourceNotFound
	}
	data, err := idx.readRawZipEntry(file, pos, maxResourceBytes)
	if err != nil {
		if errors.Is(err, zip.ErrChecksum) {
			return nil, true, zip.ErrChecksum
		}
		return nil, false, nil
	}
	contentType := detectSafeResourceType(cleaned, data)
	if contentType == "" {
		return nil, true, ErrResourceNotFound
	}
	return &ResourceData{
		Data:        data,
		ContentType: contentType,
	}, true, nil
}

type epubResourceCall struct {
	bookID string
	info   os.FileInfo
	done   chan struct{}
	idx    *epubResourceIndex
	err    error
	purged bool
}

type epubResourceMemo struct {
	mu       sync.Mutex
	order    list.List
	entries  map[string]*list.Element
	inflight map[string][]*epubResourceCall
}

func (m *epubResourceMemo) getLocked(cacheKey string, info os.FileInfo) *epubResourceIndex {
	el, ok := m.entries[cacheKey]
	if !ok {
		return nil
	}
	idx := el.Value.(*epubResourceIndex)
	if !idx.matches(info) {
		m.order.Remove(el)
		delete(m.entries, cacheKey)
		return nil
	}
	m.order.MoveToFront(el)
	return idx
}

func (m *epubResourceMemo) putLocked(idx *epubResourceIndex) {
	if idx == nil {
		return
	}
	if m.entries == nil {
		m.entries = make(map[string]*list.Element, maxMemoizedEPUBResourceBooks)
	}
	if el, ok := m.entries[idx.key]; ok {
		el.Value = idx
		m.order.MoveToFront(el)
		return
	}
	el := m.order.PushFront(idx)
	m.entries[idx.key] = el
	for len(m.entries) > maxMemoizedEPUBResourceBooks {
		oldest := m.order.Back()
		if oldest == nil {
			break
		}
		evicted := m.order.Remove(oldest).(*epubResourceIndex)
		delete(m.entries, evicted.key)
	}
}

func (m *epubResourceMemo) removeInflightLocked(cacheKey string, target *epubResourceCall) {
	calls := m.inflight[cacheKey]
	for i, call := range calls {
		if call == target {
			last := len(calls) - 1
			calls[i] = calls[last]
			calls[last] = nil
			calls = calls[:last]
			if len(calls) == 0 {
				delete(m.inflight, cacheKey)
			} else {
				m.inflight[cacheKey] = calls
			}
			return
		}
	}
}

func (m *epubResourceMemo) get(cacheKey string, info os.FileInfo) *epubResourceIndex {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.getLocked(cacheKey, info)
}

func (m *epubResourceMemo) put(idx *epubResourceIndex) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.putLocked(idx)
}

// getOrLoad coalesces concurrent cold index builds for the same (cacheKey, file identity)
// without holding the mutex across archive I/O or retaining purged entries.
func (m *epubResourceMemo) getOrLoad(
	cacheKey, bookID string, info os.FileInfo, load func() (*epubResourceIndex, error),
) (*epubResourceIndex, error) {
	m.mu.Lock()
	if idx := m.getLocked(cacheKey, info); idx != nil {
		m.mu.Unlock()
		return idx, nil
	}
	for _, inflight := range m.inflight[cacheKey] {
		if sameEPUBFileInfo(inflight.info, info) {
			m.mu.Unlock()
			<-inflight.done
			return inflight.idx, inflight.err
		}
	}
	call := &epubResourceCall{
		bookID: bookID,
		info:   info,
		done:   make(chan struct{}),
	}
	if m.inflight == nil {
		m.inflight = make(map[string][]*epubResourceCall)
	}
	m.inflight[cacheKey] = append(m.inflight[cacheKey], call)
	m.mu.Unlock()

	var (
		idx *epubResourceIndex
		err error
	)
	func() {
		defer func() {
			if r := recover(); r != nil {
				idx = nil
				err = errors.New("epub resource index build panic")
			}
			m.mu.Lock()
			m.removeInflightLocked(cacheKey, call)
			if !call.purged && err == nil && idx != nil {
				m.putLocked(idx)
			}
			m.mu.Unlock()
			call.idx = idx
			call.err = err
			close(call.done)
		}()
		idx, err = load()
	}()
	return idx, err
}

func (m *epubResourceMemo) purge(bookID string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if bookID == "" {
		m.entries = nil
		m.order.Init()
		for _, calls := range m.inflight {
			for _, call := range calls {
				call.purged = true
			}
		}
		return
	}
	for el := m.order.Front(); el != nil; {
		next := el.Next()
		idx := el.Value.(*epubResourceIndex)
		if idx.bookID == bookID {
			m.order.Remove(el)
			delete(m.entries, idx.key)
		}
		el = next
	}
	for _, calls := range m.inflight {
		for _, call := range calls {
			if call.bookID == bookID {
				call.purged = true
			}
		}
	}
}

type mobiResourceIndex struct {
	key           string
	bookID        string
	info          os.FileInfo
	size          int64
	offsets       []int64
	resourceStart uint32
}

func (idx *mobiResourceIndex) matches(info os.FileInfo) bool {
	return os.SameFile(idx.info, info) &&
		idx.info.Size() == info.Size() &&
		idx.info.ModTime().Equal(info.ModTime())
}

type mobiResourceMemo struct {
	mu      sync.Mutex
	order   list.List
	entries map[string]*list.Element
}

func (m *mobiResourceMemo) get(cacheKey string, info os.FileInfo) *mobiResourceIndex {
	m.mu.Lock()
	defer m.mu.Unlock()
	el, ok := m.entries[cacheKey]
	if !ok {
		return nil
	}
	idx := el.Value.(*mobiResourceIndex)
	if !idx.matches(info) {
		m.order.Remove(el)
		delete(m.entries, cacheKey)
		return nil
	}
	m.order.MoveToFront(el)
	return idx
}

func (m *mobiResourceMemo) put(idx *mobiResourceIndex) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.entries == nil {
		m.entries = make(map[string]*list.Element, maxMemoizedMOBIResourceBooks)
	}
	if el, ok := m.entries[idx.key]; ok {
		el.Value = idx
		m.order.MoveToFront(el)
		return
	}
	el := m.order.PushFront(idx)
	m.entries[idx.key] = el
	for len(m.entries) > maxMemoizedMOBIResourceBooks {
		oldest := m.order.Back()
		if oldest == nil {
			break
		}
		evicted := m.order.Remove(oldest).(*mobiResourceIndex)
		delete(m.entries, evicted.key)
	}
}

func (m *mobiResourceMemo) purge(bookID string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if bookID == "" {
		m.entries = nil
		m.order.Init()
		return
	}
	for el := m.order.Front(); el != nil; {
		next := el.Next()
		idx := el.Value.(*mobiResourceIndex)
		if idx.bookID == bookID {
			m.order.Remove(el)
			delete(m.entries, idx.key)
		}
		el = next
	}
}

type searchBlocksKey struct {
	cacheKey string
	filename string
}

type searchBlocksEntry struct {
	key    searchBlocksKey
	bookID string
	info   os.FileInfo
	blocks []PlainBlock
	bytes  int
}

func estimateBlocksBytes(blocks []PlainBlock) int {
	total := 64 + len(blocks)*24
	for i := range blocks {
		total += len(blocks[i].Text)
	}
	return total
}

type searchBlocksMemo struct {
	mu      sync.Mutex
	order   list.List
	entries map[searchBlocksKey]*list.Element
	bytes   int
}

func (m *searchBlocksMemo) get(cacheKey, filename string, info os.FileInfo) ([]PlainBlock, bool) {
	if info == nil {
		return nil, false
	}
	key := searchBlocksKey{cacheKey: cacheKey, filename: filename}
	m.mu.Lock()
	defer m.mu.Unlock()
	el, ok := m.entries[key]
	if !ok {
		return nil, false
	}
	entry := el.Value.(*searchBlocksEntry)
	if !os.SameFile(entry.info, info) ||
		entry.info.Size() != info.Size() ||
		!entry.info.ModTime().Equal(info.ModTime()) {
		m.order.Remove(el)
		delete(m.entries, key)
		m.bytes -= entry.bytes
		return nil, false
	}
	m.order.MoveToFront(el)
	return entry.blocks, true
}

func (m *searchBlocksMemo) put(bookID, cacheKey, filename string, info os.FileInfo, blocks []PlainBlock) {
	if info == nil {
		return
	}
	size := estimateBlocksBytes(blocks)
	if size > maxMemoizedSearchBytes {
		return
	}
	key := searchBlocksKey{cacheKey: cacheKey, filename: filename}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.entries == nil {
		m.entries = make(map[searchBlocksKey]*list.Element)
	}
	if el, ok := m.entries[key]; ok {
		prev := el.Value.(*searchBlocksEntry)
		m.bytes -= prev.bytes
		prev.bookID = bookID
		prev.info = info
		prev.blocks = blocks
		prev.bytes = size
		m.bytes += size
		m.order.MoveToFront(el)
	} else {
		entry := &searchBlocksEntry{
			key:    key,
			bookID: bookID,
			info:   info,
			blocks: blocks,
			bytes:  size,
		}
		el := m.order.PushFront(entry)
		m.entries[key] = el
		m.bytes += size
	}
	for m.bytes > maxMemoizedSearchBytes || len(m.entries) > maxMemoizedSearchEntries {
		oldest := m.order.Back()
		if oldest == nil {
			break
		}
		evicted := m.order.Remove(oldest).(*searchBlocksEntry)
		delete(m.entries, evicted.key)
		m.bytes -= evicted.bytes
	}
}

func (m *searchBlocksMemo) purge(bookID string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if bookID == "" {
		m.entries = nil
		m.order.Init()
		m.bytes = 0
		return
	}
	for el := m.order.Front(); el != nil; {
		next := el.Next()
		entry := el.Value.(*searchBlocksEntry)
		if entry.bookID == bookID {
			m.order.Remove(el)
			delete(m.entries, entry.key)
			m.bytes -= entry.bytes
		}
		el = next
	}
}

type validatedCacheKind uint8

const (
	validatedKindManifest validatedCacheKind = iota + 1
	validatedKindSection
	validatedKindPDFText
)

type validatedCacheEntry struct {
	key          searchBlocksKey
	bookID       string
	info         os.FileInfo
	kind         validatedCacheKind
	sectionIndex int
	contentHash  string
	format       string
	title        string
	author       string
}

type validatedCacheMemo struct {
	mu      sync.Mutex
	order   list.List
	entries map[searchBlocksKey]*list.Element
}

func (m *validatedCacheMemo) get(cacheKey, filename string, info os.FileInfo) (validatedCacheEntry, bool) {
	if info == nil {
		return validatedCacheEntry{}, false
	}
	key := searchBlocksKey{cacheKey: cacheKey, filename: filename}
	m.mu.Lock()
	defer m.mu.Unlock()
	el, ok := m.entries[key]
	if !ok {
		return validatedCacheEntry{}, false
	}
	entry := el.Value.(*validatedCacheEntry)
	if !os.SameFile(entry.info, info) ||
		entry.info.Size() != info.Size() ||
		!entry.info.ModTime().Equal(info.ModTime()) {
		m.order.Remove(el)
		delete(m.entries, key)
		return validatedCacheEntry{}, false
	}
	m.order.MoveToFront(el)
	return *entry, true
}

func (m *validatedCacheMemo) put(entry validatedCacheEntry) {
	if entry.info == nil {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.entries == nil {
		m.entries = make(map[searchBlocksKey]*list.Element)
	}
	if el, ok := m.entries[entry.key]; ok {
		prev := el.Value.(*validatedCacheEntry)
		*prev = entry
		m.order.MoveToFront(el)
		return
	}
	copied := entry
	el := m.order.PushFront(&copied)
	m.entries[entry.key] = el
	for len(m.entries) > maxMemoizedValidatedCacheEntries {
		oldest := m.order.Back()
		if oldest == nil {
			break
		}
		evicted := m.order.Remove(oldest).(*validatedCacheEntry)
		delete(m.entries, evicted.key)
	}
}

func (m *validatedCacheMemo) purge(bookID string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if bookID == "" {
		m.entries = nil
		m.order.Init()
		return
	}
	for el := m.order.Front(); el != nil; {
		next := el.Next()
		entry := el.Value.(*validatedCacheEntry)
		if entry.bookID == bookID {
			m.order.Remove(el)
			delete(m.entries, entry.key)
		}
		el = next
	}
}

type epubCleanCSSKey struct {
	versionTag   string
	resolvedPath string
	depth        int
}

type epubCleanCSSVal struct {
	css     string
	imports []string
	bytes   int
}

type epubPackageCache struct {
	key            string
	bookID         string
	info           os.FileInfo
	opfDir         string
	pkg            *epubOPF
	itemsByID      map[string]epubManifestItem
	spinePaths     []string
	spineLinear    []bool
	spineByPath    map[string]int
	spineLowOnce   sync.Once
	spineByPathLow map[string]int
	index          *epubResourceIndex

	cssMu         sync.Mutex
	cleanCSS      map[epubCleanCSSKey]epubCleanCSSVal
	cleanCSSBytes int
}

func (c *epubPackageCache) matches(info os.FileInfo) bool {
	return os.SameFile(c.info, info) &&
		c.info.Size() == info.Size() &&
		c.info.ModTime().Equal(info.ModTime())
}

func (c *epubPackageCache) lookupSpineLow(resolved string) (int, bool) {
	c.spineLowOnce.Do(func() {
		m := make(map[string]int, len(c.spinePaths))
		for idx, sp := range c.spinePaths {
			m[epubzip.FoldName(sp)] = idx
		}
		c.spineByPathLow = m
	})
	idx, exists := c.spineByPathLow[epubzip.FoldName(resolved)]
	return idx, exists
}

func (c *epubPackageCache) asEPUBBook(file *os.File, fileSize int64) *epubBook {
	return &epubBook{
		file:        file,
		fileSize:    fileSize,
		resIndex:    c.index,
		pkgCache:    c,
		opfDir:      c.opfDir,
		pkg:         c.pkg,
		itemsByID:   c.itemsByID,
		spinePaths:  c.spinePaths,
		spineLinear: c.spineLinear,
		spineByPath: c.spineByPath,
	}
}

func (c *epubPackageCache) getCleanCSS(versionTag, resolvedPath string, depth int, visited map[string]bool) (string, bool) {
	key := epubCleanCSSKey{versionTag: versionTag, resolvedPath: resolvedPath, depth: depth}
	c.cssMu.Lock()
	val, ok := c.cleanCSS[key]
	c.cssMu.Unlock()
	if !ok {
		return "", false
	}
	for _, imp := range val.imports {
		if visited[imp] {
			return "", false
		}
	}
	for _, imp := range val.imports {
		visited[imp] = true
	}
	return val.css, true
}

func (c *epubPackageCache) putCleanCSS(versionTag, resolvedPath string, depth int, css string, imports []string) {
	size := len(css) + len(resolvedPath) + 32
	for _, imp := range imports {
		size += len(imp)
	}
	if size > maxMemoizedEPUBCSSBytesPerBook {
		return
	}
	key := epubCleanCSSKey{versionTag: versionTag, resolvedPath: resolvedPath, depth: depth}
	c.cssMu.Lock()
	defer c.cssMu.Unlock()
	if c.cleanCSS == nil {
		c.cleanCSS = make(map[epubCleanCSSKey]epubCleanCSSVal)
	}
	if prev, exists := c.cleanCSS[key]; exists {
		c.cleanCSSBytes -= prev.bytes
		c.cleanCSS[key] = epubCleanCSSVal{css: css, imports: imports, bytes: size}
		c.cleanCSSBytes += size
		return
	}
	if len(c.cleanCSS) >= maxMemoizedEPUBCSSPerBook || c.cleanCSSBytes+size > maxMemoizedEPUBCSSBytesPerBook {
		return
	}
	c.cleanCSS[key] = epubCleanCSSVal{css: css, imports: imports, bytes: size}
	c.cleanCSSBytes += size
}

type epubPackageMemo struct {
	mu      sync.Mutex
	order   list.List
	entries map[string]*list.Element
}

func (m *epubPackageMemo) get(cacheKey string, info os.FileInfo) *epubPackageCache {
	if info == nil {
		return nil
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	el, ok := m.entries[cacheKey]
	if !ok {
		return nil
	}
	entry := el.Value.(*epubPackageCache)
	if !entry.matches(info) {
		m.order.Remove(el)
		delete(m.entries, cacheKey)
		return nil
	}
	m.order.MoveToFront(el)
	return entry
}

func (m *epubPackageMemo) put(entry *epubPackageCache) {
	if entry == nil || entry.info == nil {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.entries == nil {
		m.entries = make(map[string]*list.Element, maxMemoizedEPUBPackageBooks)
	}
	if el, ok := m.entries[entry.key]; ok {
		el.Value = entry
		m.order.MoveToFront(el)
		return
	}
	el := m.order.PushFront(entry)
	m.entries[entry.key] = el
	for len(m.entries) > maxMemoizedEPUBPackageBooks {
		oldest := m.order.Back()
		if oldest == nil {
			break
		}
		evicted := m.order.Remove(oldest).(*epubPackageCache)
		delete(m.entries, evicted.key)
	}
}

func (m *epubPackageMemo) purge(bookID string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if bookID == "" {
		m.entries = nil
		m.order.Init()
		return
	}
	for el := m.order.Front(); el != nil; {
		next := el.Next()
		entry := el.Value.(*epubPackageCache)
		if entry.bookID == bookID {
			m.order.Remove(el)
			delete(m.entries, entry.key)
		}
		el = next
	}
}
