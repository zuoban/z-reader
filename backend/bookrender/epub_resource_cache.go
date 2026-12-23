package bookrender

import (
	"archive/zip"
	"compress/flate"
	"container/list"
	"hash/crc32"
	"io"
	"os"
	"path"
	"strings"
	"sync"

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
)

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
		epubFlatePool.Put(rc)
	}
}

type epubZipResourceEntry struct {
	name             string
	method           uint16
	dataOffset       int64
	compressedSize   uint64
	uncompressedSize uint64
	crc32            uint32
	hasDataOffset    bool
	isTextOnly       bool
}

type epubResourceIndex struct {
	key        string
	bookID     string
	info       os.FileInfo
	ordered    []epubZipResourceEntry
	exact      map[string]int
	folded     map[string]int
	foldedOnce sync.Once
}

func (idx *epubResourceIndex) matches(info os.FileInfo) bool {
	return os.SameFile(idx.info, info) &&
		idx.info.Size() == info.Size() &&
		idx.info.ModTime().Equal(info.ModTime())
}

func (idx *epubResourceIndex) lookup(name string) (epubZipResourceEntry, bool) {
	cleaned := cleanZipPath(name)
	if cleaned == "." || cleaned == ".." || strings.HasPrefix(cleaned, "../") {
		return epubZipResourceEntry{}, false
	}
	if pos, ok := idx.exact[cleaned]; ok {
		return idx.ordered[pos], true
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
		return idx.ordered[pos], true
	}
	return epubZipResourceEntry{}, false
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

func isTextCSSExt(name string) bool {
	switch strings.ToLower(path.Ext(name)) {
	case ".xhtml", ".html", ".htm", ".css":
		return true
	default:
		return false
	}
}

func buildEPUBResourceIndex(cacheKey, bookID string, info os.FileInfo, zr *zip.Reader) *epubResourceIndex {
	ordered := make([]epubZipResourceEntry, 0, min(len(zr.File), 64))
	exact := make(map[string]int, min(len(zr.File), 64))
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
			method:           zf.Method,
			compressedSize:   zf.CompressedSize64,
			uncompressedSize: zf.UncompressedSize64,
			crc32:            zf.CRC32,
		}
		if zf.Flags&1 == 0 && (zf.Method == zip.Store || zf.Method == zip.Deflate) {
			isRes := !isSkippableResourceExt(cleaned) && zf.UncompressedSize64 <= uint64(maxResourceBytes)
			isText := !isRes && isTextCSSExt(cleaned) && zf.UncompressedSize64 <= uint64(maxEPUBTextEntryBytes)
			if isRes || isText {
				if offset, err := zf.DataOffset(); err == nil && offset >= 0 {
					entry.dataOffset = offset
					entry.hasDataOffset = true
					entry.isTextOnly = isText
				}
			}
		}
		pos := len(ordered)
		ordered = append(ordered, entry)
		exact[cleaned] = pos
	}
	return &epubResourceIndex{
		key:     cacheKey,
		bookID:  bookID,
		info:    info,
		ordered: ordered,
		exact:   exact,
	}
}

func (idx *epubResourceIndex) readRawZipEntry(file *os.File, entry epubZipResourceEntry, maxBytes int64) ([]byte, bool) {
	if !entry.hasDataOffset || entry.uncompressedSize > uint64(maxBytes) ||
		entry.compressedSize > uint64(maxEPUBExpandedBytes) || entry.dataOffset < 0 {
		return nil, false
	}
	section := io.NewSectionReader(file, entry.dataOffset, int64(entry.compressedSize))
	var data []byte
	switch entry.method {
	case zip.Store:
		if entry.compressedSize != entry.uncompressedSize {
			return nil, false
		}
		data = make([]byte, int(entry.uncompressedSize))
		if _, err := io.ReadFull(section, data); err != nil {
			return nil, false
		}
	case zip.Deflate:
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
					return nil, false
				}
			}
			if data == nil {
				return nil, false
			}
		} else {
			limit := min(maxBytes, int64(entry.uncompressedSize))
			data, err = io.ReadAll(io.LimitReader(rc, limit+1))
			if err != nil || int64(len(data)) > limit {
				return nil, false
			}
			reusable = true
		}
	default:
		return nil, false
	}
	if entry.crc32 != 0 && crc32.ChecksumIEEE(data) != entry.crc32 {
		return nil, false
	}
	return data, true
}

func (idx *epubResourceIndex) readRawByPath(file *os.File, relPath string, maxBytes int64) (data []byte, found, ok bool) {
	cleaned := cleanZipPath(relPath)
	if cleaned == "." || cleaned == ".." || strings.HasPrefix(cleaned, "../") {
		return nil, false, false
	}
	entry, exists := idx.lookup(cleaned)
	if !exists {
		return nil, false, false
	}
	raw, readOK := idx.readRawZipEntry(file, entry, maxBytes)
	return raw, true, readOK
}

func (idx *epubResourceIndex) readEntry(file *os.File, relPath string) (*ResourceData, bool, error) {
	cleaned := cleanZipPath(relPath)
	if cleaned == "." || cleaned == ".." || strings.HasPrefix(cleaned, "../") {
		return nil, true, ErrResourceNotFound
	}
	entry, ok := idx.lookup(cleaned)
	if !ok {
		return nil, true, ErrResourceNotFound
	}
	if !entry.hasDataOffset {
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
	data, readOK := idx.readRawZipEntry(file, entry, maxResourceBytes)
	if !readOK {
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

type epubResourceMemo struct {
	mu      sync.Mutex
	order   list.List
	entries map[string]*list.Element
}

func (m *epubResourceMemo) get(cacheKey string, info os.FileInfo) *epubResourceIndex {
	m.mu.Lock()
	defer m.mu.Unlock()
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

func (m *epubResourceMemo) put(idx *epubResourceIndex) {
	m.mu.Lock()
	defer m.mu.Unlock()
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

func (m *epubResourceMemo) purge(bookID string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if bookID == "" {
		m.entries = nil
		m.order.Init()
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

func (c *epubPackageCache) asEPUBBook(file *os.File, fileSize int64) *epubBook {
	return &epubBook{
		file:           file,
		fileSize:       fileSize,
		resIndex:       c.index,
		pkgCache:       c,
		opfDir:         c.opfDir,
		pkg:            c.pkg,
		itemsByID:      c.itemsByID,
		spinePaths:     c.spinePaths,
		spineLinear:    c.spineLinear,
		spineByPath:    c.spineByPath,
		spineByPathLow: c.spineByPathLow,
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
