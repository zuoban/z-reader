package bookrender

import (
	"archive/zip"
	"bufio"
	"bytes"
	"compress/flate"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"hash/crc32"
	"image"
	"io"
	"os"
	"sync"
	"sync/atomic"
	"unsafe"

	"z-reader/backend/models"
)

const (
	maxMemoizedComicArchives   = 16
	maxMemoizedComicBytes      = 4 << 20
	zipDataDescriptorSignature = 0x08074b50
	comicOffsetCorrupt         = int64(-1)
	comicOffsetTruncated       = int64(-2)
)

type comicImageKind uint8

const (
	comicImageJPEG comicImageKind = iota + 1
	comicImagePNG
	comicImageGIF
	comicImageWEBP
)

func parseComicImageKind(kind string) comicImageKind {
	switch kind {
	case "jpeg":
		return comicImageJPEG
	case "png":
		return comicImagePNG
	case "gif":
		return comicImageGIF
	case "webp":
		return comicImageWEBP
	default:
		return 0
	}
}

func (k comicImageKind) format() string {
	switch k {
	case comicImageJPEG:
		return "jpeg"
	case comicImagePNG:
		return "png"
	case comicImageGIF:
		return "gif"
	case comicImageWEBP:
		return "webp"
	default:
		return ""
	}
}

func (k comicImageKind) mimeType() string {
	switch k {
	case comicImageJPEG:
		return "image/jpeg"
	case comicImagePNG:
		return "image/png"
	case comicImageGIF:
		return "image/gif"
	case comicImageWEBP:
		return "image/webp"
	default:
		return ""
	}
}

// comicPageEntry stores validated, pointer-free ZIP metadata for a single sorted CBZ page.
type comicPageEntry struct {
	dataOffset        int64
	compressedSize    uint64
	uncompressedSize  uint64
	crc32             uint32
	method            uint16
	kind              comicImageKind
	hasDataDescriptor bool
}

// comicIndex holds an immutable, validated, naturally sorted CBZ page directory
// without retaining any open *os.File or *zip.Reader handles.
type comicIndex struct {
	info     os.FileInfo
	fileSize int64
	pages    []comicPageEntry
	bytes    int64
}

func estimateComicIndexBytes(pages []comicPageEntry) int64 {
	return 128 + int64(cap(pages))*int64(unsafe.Sizeof(comicPageEntry{}))
}

func sameComicFileVersion(a, b os.FileInfo) bool {
	if a == nil || b == nil {
		return false
	}
	return a.Size() == b.Size() &&
		a.ModTime().Equal(b.ModTime()) &&
		os.SameFile(a, b)
}

type comicEOFReader struct{}

func (comicEOFReader) Read([]byte) (int, error) { return 0, io.EOF }

var comicFlatePool sync.Pool

func acquireComicFlateReader(r io.Reader) io.ReadCloser {
	if pooled, ok := comicFlatePool.Get().(io.ReadCloser); ok {
		if resetter, ok := pooled.(flate.Resetter); ok && resetter.Reset(r, nil) == nil {
			return pooled
		}
		_ = pooled.Close()
	}
	return flate.NewReader(r)
}

func releaseComicFlateReader(rc io.ReadCloser, reusable bool) error {
	err := rc.Close()
	if reusable && err == nil {
		// Detach the caller's SectionReader/*os.File before returning to the pool.
		if resetter, ok := rc.(flate.Resetter); ok && resetter.Reset(comicEOFReader{}, nil) == nil {
			comicFlatePool.Put(rc)
		}
	}
	return err
}

func validateComicDataDescriptor(tail []byte, wantCRC uint32) error {
	if len(tail) < 12 {
		return io.ErrUnexpectedEOF
	}
	var gotCRC uint32
	if binary.LittleEndian.Uint32(tail[:4]) == zipDataDescriptorSignature {
		if len(tail) < 16 {
			return io.ErrUnexpectedEOF
		}
		gotCRC = binary.LittleEndian.Uint32(tail[4:8])
	} else {
		gotCRC = binary.LittleEndian.Uint32(tail[:4])
	}
	if gotCRC != wantCRC {
		return zip.ErrChecksum
	}
	return nil
}

func readComicDataDescriptor(r io.ReaderAt, offset int64, wantCRC uint32) error {
	var buf [16]byte
	n, err := r.ReadAt(buf[:], offset)
	if err != nil && err != io.EOF {
		return err
	}
	return validateComicDataDescriptor(buf[:n], wantCRC)
}

func readComicEntryData(r io.ReaderAt, fileSize int64, entry comicPageEntry) ([]byte, error) {
	if entry.uncompressedSize > uint64(maxResourceBytes) {
		return nil, fmt.Errorf("comic page exceeds limit")
	}
	if entry.dataOffset == comicOffsetTruncated {
		return nil, io.ErrUnexpectedEOF
	}
	if entry.dataOffset < 0 {
		return nil, zip.ErrFormat
	}
	if fileSize < 0 || entry.compressedSize > uint64(fileSize) ||
		entry.dataOffset > fileSize-int64(entry.compressedSize) {
		return nil, io.ErrUnexpectedEOF
	}

	want := int(entry.uncompressedSize)
	var data []byte

	switch entry.method {
	case zip.Store:
		if entry.compressedSize < entry.uncompressedSize {
			return nil, io.ErrUnexpectedEOF
		}
		if entry.compressedSize > entry.uncompressedSize {
			return nil, zip.ErrFormat
		}
		if entry.hasDataDescriptor {
			buf := make([]byte, want+16)
			n, err := r.ReadAt(buf, entry.dataOffset)
			if err != nil && err != io.EOF {
				return nil, err
			}
			if n < want {
				return nil, io.ErrUnexpectedEOF
			}
			data = buf[:want]
			if err := validateComicDataDescriptor(buf[want:n], entry.crc32); err != nil {
				return nil, err
			}
		} else {
			data = make([]byte, want)
			n, err := r.ReadAt(data, entry.dataOffset)
			if err != nil && err != io.EOF {
				return nil, err
			}
			if n < want {
				return nil, io.ErrUnexpectedEOF
			}
		}

	case zip.Deflate:
		section := io.NewSectionReader(r, entry.dataOffset, int64(entry.compressedSize))
		rc := acquireComicFlateReader(section)
		closed := false
		defer func() {
			if !closed {
				_ = releaseComicFlateReader(rc, false)
			}
		}()

		if want <= 1<<20 {
			buf := make([]byte, want+1)
			used := 0
			for used < len(buf) {
				n, readErr := rc.Read(buf[used:])
				used += n
				if used > want {
					return nil, zip.ErrFormat
				}
				if readErr == io.EOF {
					data = buf[:used]
					break
				}
				if readErr != nil {
					return nil, readErr
				}
			}
			if data == nil {
				return nil, zip.ErrFormat
			}
		} else {
			var err error
			data, err = io.ReadAll(io.LimitReader(rc, int64(want)+1))
			if err != nil {
				return nil, err
			}
			if len(data) > want {
				return nil, zip.ErrFormat
			}
		}

		closed = true
		if err := releaseComicFlateReader(rc, true); err != nil {
			return nil, err
		}
		if uint64(len(data)) != entry.uncompressedSize {
			return nil, io.ErrUnexpectedEOF
		}
		if entry.hasDataDescriptor {
			descOffset := entry.dataOffset + int64(entry.compressedSize)
			if err := readComicDataDescriptor(r, descOffset, entry.crc32); err != nil {
				return nil, err
			}
		}

	default:
		return nil, zip.ErrAlgorithm
	}

	if crc32.ChecksumIEEE(data) != entry.crc32 {
		return nil, zip.ErrChecksum
	}
	return data, nil
}

func inspectComicEntry(r io.ReaderAt, fileSize int64, entry comicPageEntry, br *bufio.Reader) (image.Config, error) {
	if entry.uncompressedSize > uint64(maxResourceBytes) {
		return image.Config{}, fmt.Errorf("comic page exceeds limit")
	}
	if entry.dataOffset == comicOffsetTruncated {
		return image.Config{}, io.ErrUnexpectedEOF
	}
	if entry.dataOffset < 0 {
		return image.Config{}, zip.ErrFormat
	}
	if fileSize < 0 || entry.compressedSize > uint64(fileSize) ||
		entry.dataOffset > fileSize-int64(entry.compressedSize) {
		return image.Config{}, io.ErrUnexpectedEOF
	}

	switch entry.method {
	case zip.Store:
		if entry.compressedSize < entry.uncompressedSize {
			return image.Config{}, io.ErrUnexpectedEOF
		}
		if entry.compressedSize > entry.uncompressedSize {
			return image.Config{}, zip.ErrFormat
		}
		sr := io.NewSectionReader(r, entry.dataOffset, int64(entry.compressedSize))
		br.Reset(sr)
		return decodeComicDimensions(entry.kind.format(), br)
	case zip.Deflate:
		sr := io.NewSectionReader(r, entry.dataOffset, int64(entry.compressedSize))
		rc := acquireComicFlateReader(sr)
		defer func() {
			br.Reset(comicEOFReader{})
			_ = releaseComicFlateReader(rc, true)
		}()
		br.Reset(io.LimitReader(rc, int64(entry.uncompressedSize)))
		return decodeComicDimensions(entry.kind.format(), br)
	default:
		return image.Config{}, zip.ErrAlgorithm
	}
}

func (idx *comicIndex) readPage(r io.ReaderAt, index int) ([]byte, string, error) {
	if index < 0 || index >= len(idx.pages) {
		return nil, "", ErrPageNotFound
	}
	entry := idx.pages[index]
	data, err := readComicEntryData(r, idx.fileSize, entry)
	if err != nil {
		return nil, "", err
	}
	if _, err := decodeComicDimensions(entry.kind.format(), bytes.NewReader(data)); err != nil {
		return nil, "", err
	}
	return data, entry.kind.mimeType(), nil
}

func buildComicIndex(ctx context.Context, r io.ReaderAt, info os.FileInfo) (*comicIndex, error) {
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
	}
	fileSize := info.Size()
	comic, err := openComic(r, fileSize, maxEPUBExpandedBytes)
	if err != nil {
		return nil, err
	}
	pages := make([]comicPageEntry, len(comic.pages))
	for i, p := range comic.pages {
		if ctx != nil && i&63 == 0 {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
		}
		entry := comicPageEntry{
			kind:              parseComicImageKind(p.kind),
			method:            p.file.Method,
			crc32:             p.file.CRC32,
			compressedSize:    p.file.CompressedSize64,
			uncompressedSize:  p.file.UncompressedSize64,
			hasDataDescriptor: p.file.Flags&0x8 != 0,
		}
		offset, offErr := p.file.DataOffset()
		switch {
		case offErr != nil:
			if errors.Is(offErr, io.EOF) || errors.Is(offErr, io.ErrUnexpectedEOF) {
				entry.dataOffset = comicOffsetTruncated
			} else {
				entry.dataOffset = comicOffsetCorrupt
			}
		case offset < 0:
			entry.dataOffset = comicOffsetCorrupt
		case fileSize < 0 || entry.compressedSize > uint64(fileSize) ||
			offset > fileSize-int64(entry.compressedSize):
			entry.dataOffset = comicOffsetTruncated
		default:
			entry.dataOffset = offset
		}
		pages[i] = entry
	}
	return &comicIndex{
		info:     info,
		fileSize: fileSize,
		pages:    pages,
		bytes:    estimateComicIndexBytes(pages),
	}, nil
}

type comicCacheEntry struct {
	bookID string
	idx    *comicIndex
}

type comicIndexCall struct {
	info   os.FileInfo
	bookID string
	done   chan struct{}
	idx    *comicIndex
	err    error
}

// comicIndexCache is a bounded, concurrent-safe LRU cache of validated CBZ page directories.
// Entries are isolated by exact file identity (os.SameFile, Size, ModTime) and never hold open FDs.
type comicIndexCache struct {
	maxEntries int
	maxBytes   int64

	mu           sync.Mutex
	entries      []*comicCacheEntry
	inflight     []*comicIndexCall
	totalBytes   int64
	purgeSeq     uint64
	allPurgedAt  uint64
	bookPurgedAt map[string]uint64

	loads atomic.Int64
}

func newComicIndexCache(maxEntries int, maxBytes int64) *comicIndexCache {
	return &comicIndexCache{
		maxEntries: maxEntries,
		maxBytes:   maxBytes,
	}
}

func newDefaultComicIndexCache() *comicIndexCache {
	return newComicIndexCache(maxMemoizedComicArchives, maxMemoizedComicBytes)
}

var defaultComicIndexCache = newDefaultComicIndexCache()

func (c *comicIndexCache) promoteLocked(i int) {
	if i <= 0 || i >= len(c.entries) {
		return
	}
	entry := c.entries[i]
	copy(c.entries[1:i+1], c.entries[:i])
	c.entries[0] = entry
}

func (c *comicIndexCache) removeInflightLocked(target *comicIndexCall) {
	for i, call := range c.inflight {
		if call == target {
			last := len(c.inflight) - 1
			c.inflight[i] = c.inflight[last]
			c.inflight[last] = nil
			c.inflight = c.inflight[:last]
			return
		}
	}
}

func (c *comicIndexCache) putLocked(idx *comicIndex, bookID string) {
	if idx == nil || idx.info == nil {
		return
	}
	// Replace any older version of the exact same inode (in-place overwrite) so
	// stale metadata never consumes a cache slot.
	for i := len(c.entries) - 1; i >= 0; i-- {
		existing := c.entries[i]
		if os.SameFile(existing.idx.info, idx.info) {
			if bookID == "" && existing.bookID != "" {
				bookID = existing.bookID
			}
			c.totalBytes -= existing.idx.bytes
			copy(c.entries[i:], c.entries[i+1:])
			c.entries[len(c.entries)-1] = nil
			c.entries = c.entries[:len(c.entries)-1]
		}
	}
	if c.maxEntries <= 0 || c.maxBytes <= 0 || idx.bytes > c.maxBytes {
		return
	}
	entry := &comicCacheEntry{bookID: bookID, idx: idx}
	c.entries = append(c.entries, nil)
	copy(c.entries[1:], c.entries)
	c.entries[0] = entry
	c.totalBytes += idx.bytes

	for len(c.entries) > c.maxEntries || c.totalBytes > c.maxBytes {
		last := len(c.entries) - 1
		evicted := c.entries[last]
		c.totalBytes -= evicted.idx.bytes
		c.entries[last] = nil
		c.entries = c.entries[:last]
	}
}

func (c *comicIndexCache) get(info os.FileInfo) *comicIndex {
	if c == nil || info == nil {
		return nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	for i, entry := range c.entries {
		if sameComicFileVersion(entry.idx.info, info) {
			c.promoteLocked(i)
			return entry.idx
		}
	}
	return nil
}

func (c *comicIndexCache) getOrLoad(
	ctx context.Context, file *os.File, info os.FileInfo, bookID string,
) (*comicIndex, error) {
	if c == nil {
		return buildComicIndex(ctx, file, info)
	}
	for {
		if ctx != nil {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
		}

		c.mu.Lock()
		for i, entry := range c.entries {
			if sameComicFileVersion(entry.idx.info, info) {
				if bookID != "" && entry.bookID == "" {
					entry.bookID = bookID
				}
				c.promoteLocked(i)
				idx := entry.idx
				c.mu.Unlock()
				return idx, nil
			}
		}

		var waitCall *comicIndexCall
		for _, inflight := range c.inflight {
			if sameComicFileVersion(inflight.info, info) {
				if bookID != "" && inflight.bookID == "" {
					inflight.bookID = bookID
				}
				waitCall = inflight
				break
			}
		}
		if waitCall != nil {
			c.mu.Unlock()
			if ctx != nil {
				select {
				case <-waitCall.done:
				case <-ctx.Done():
					return nil, ctx.Err()
				}
			} else {
				<-waitCall.done
			}
			if waitCall.err != nil {
				if (errors.Is(waitCall.err, context.Canceled) ||
					errors.Is(waitCall.err, context.DeadlineExceeded)) &&
					(ctx == nil || ctx.Err() == nil) {
					continue
				}
				return nil, waitCall.err
			}
			return waitCall.idx, nil
		}

		startSeq := c.purgeSeq
		call := &comicIndexCall{
			info:   info,
			bookID: bookID,
			done:   make(chan struct{}),
		}
		c.inflight = append(c.inflight, call)
		c.mu.Unlock()

		var (
			idx *comicIndex
			err error
		)
		func() {
			defer func() {
				if r := recover(); r != nil {
					idx = nil
					err = fmt.Errorf("comic index build panic: %v", r)
				}
				c.mu.Lock()
				c.removeInflightLocked(call)
				resolvedBookID := call.bookID
				purged := c.allPurgedAt > startSeq ||
					(resolvedBookID != "" && c.bookPurgedAt[resolvedBookID] > startSeq)
				if err == nil && idx != nil && !purged {
					c.putLocked(idx, resolvedBookID)
				}
				if len(c.inflight) == 0 {
					c.allPurgedAt = 0
					clear(c.bookPurgedAt)
				}
				c.mu.Unlock()
				call.idx = idx
				call.err = err
				close(call.done)
			}()
			c.loads.Add(1)
			idx, err = buildComicIndex(ctx, file, info)
		}()

		return idx, err
	}
}

func (c *comicIndexCache) pageImage(
	ctx context.Context, source PDFPageSource, index int,
) ([]byte, string, error) {
	return c.pageImageForBook(ctx, "", source, index)
}

// pageImageForBook reads a single CBZ page using this cache instance and tags
// the cached directory entry with bookID for targeted purgeBook invalidation.
func (c *comicIndexCache) pageImageForBook(
	ctx context.Context, bookID string, source PDFPageSource, index int,
) ([]byte, string, error) {
	if c == nil {
		c = defaultComicIndexCache
	}
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return nil, "", err
		}
	}
	if index < 0 {
		return nil, "", ErrPageNotFound
	}
	file, info, err := source.openVerifiedInfo(ctx)
	if err != nil {
		return nil, "", err
	}
	defer file.Close()

	idx, err := c.getOrLoad(ctx, file, info, bookID)
	if err != nil {
		return nil, "", err
	}
	return idx.readPage(file, index)
}

func (c *comicIndexCache) buildManifest(
	ctx context.Context, book *models.Book, file *os.File, info os.FileInfo,
) (*BookManifest, error) {
	return buildComicManifestWithCache(ctx, c, book, file, info)
}

func (c *comicIndexCache) purgeAll() {
	c.purgeBook("")
}

func (c *comicIndexCache) purgeBook(bookID string) {
	if c == nil {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.purgeSeq++
	if bookID == "" {
		if len(c.inflight) > 0 {
			c.allPurgedAt = c.purgeSeq
		}
		clear(c.entries)
		c.entries = nil
		c.totalBytes = 0
		return
	}
	if len(c.inflight) > 0 {
		if c.bookPurgedAt == nil {
			c.bookPurgedAt = make(map[string]uint64)
		}
		c.bookPurgedAt[bookID] = c.purgeSeq
	}
	kept := c.entries[:0]
	for _, entry := range c.entries {
		if entry.bookID == bookID {
			c.totalBytes -= entry.idx.bytes
			continue
		}
		kept = append(kept, entry)
	}
	clear(c.entries[len(kept):])
	c.entries = kept
}

func (c *comicIndexCache) stats() (entries int, totalBytes int64) {
	if c == nil {
		return 0, 0
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.entries), c.totalBytes
}
