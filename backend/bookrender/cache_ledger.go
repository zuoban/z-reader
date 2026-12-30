package bookrender

import (
	"container/list"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"hash/crc32"
	"io"
	"io/fs"
	"math"
	"os"
	"regexp"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	"z-reader/backend/telemetry"
)

const (
	ledgerFilename                       = "cache-ledger.bin"
	ledgerDirtyFilename                  = "cache-ledger.dirty"
	ledgerMagic                          = "ZRLD"
	ledgerFormatVersion           uint32 = 1
	ledgerHeaderSize                     = 12 // 4-byte magic + 4-byte version + 4-byte entryCount
	ledgerTrailerSize                    = 4  // 4-byte CRC32-IEEE
	minLedgerEntryBytes                  = 2 + 1 + 2 + 1 + 8 + 8
	maxLedgerFileBytes                   = 64 * 1024 * 1024
	ledgerTempPrefix                     = ".tmp-ledger-"
	ledgerPersistDirtyOps                = 64
	ledgerPersistMinInterval             = 5 * time.Second
	ledgerPersistMaxDirtyOps             = 4096
	ledgerDriftRebuildThreshold          = 16
	ledgerDriftZeroEvictThreshold        = 4
	touchQueueCapacity                   = 256
)

var (
	ledgerTempPattern = regexp.MustCompile(`^\.tmp-ledger-[A-Z2-7]{26,}$`)
	errInvalidLedger  = errors.New("invalid render cache ledger")
)

type ledgerEntryKey struct {
	bookKey  string
	filename string
}

type ledgerEntry struct {
	key          ledgerEntryKey
	bookID       string
	size         int64
	modTime      time.Time
	info         os.FileInfo
	gen          uint64
	updatedSeq   uint64
	touchPending bool
}

type ledgerSnapshot struct {
	bookKey         string
	bookID          string
	filename        string
	size            int64
	modTimeUnixNano int64
}

type diskCacheLedger struct {
	loadMu sync.Mutex // serializes load, rebuild, and persist

	dirtyMarkMu       sync.Mutex // serializes cache-ledger.dirty and tracks in-flight disk mutations
	diskDirty         bool       // true when cache-ledger.dirty may exist on disk
	diskDirtySynced   bool       // true only after cache-ledger.dirty is confirmed synced on disk
	inFlightOps       int        // count of in-progress disk mutations
	mutationSeq       uint64     // incremented on each disk mutation start
	untrackedMutation bool       // cleared only by a full rebuildFromDiskLocked
	syncDirtyFile     func(*os.File) error

	mu                 sync.Mutex
	lru                *list.List                          // MRU at Front, LRU at Back
	entries            map[ledgerEntryKey]*list.Element    // exact entry lookup
	byBook             map[string]map[string]*list.Element // bookKey -> filename -> elem
	byBookID           map[string]map[string]struct{}      // bookID -> set of bookKeys
	totalBytes         int64
	loaded             bool
	dirty              bool
	dirtyOps           int
	dirtyVersion       uint64
	lastPersistAt      time.Time
	persistMinInterval time.Duration
	nowFunc            func() time.Time
	seq                uint64

	loadedFlag        atomic.Bool
	fullScans         atomic.Int64
	incrementalEvicts atomic.Int64
}

func newDiskCacheLedger() *diskCacheLedger {
	return &diskCacheLedger{
		lru:      list.New(),
		entries:  make(map[ledgerEntryKey]*list.Element),
		byBook:   make(map[string]map[string]*list.Element),
		byBookID: make(map[string]map[string]struct{}),
	}
}

func isLowerHex(s string) bool {
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

func isCacheBookIDFast(id string) bool {
	n := len(id)
	if n == 0 {
		return false
	}
	if id[0] == '~' {
		return n == 33 && isLowerHex(id[1:])
	}
	if n > 100 {
		return false
	}
	for i := 0; i < n; i++ {
		c := id[i]
		if !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_' || c == '-') {
			return false
		}
	}
	return true
}

func parseCacheBookKey(key string) (string, bool) {
	n := len(key)
	if n == 0 || n > 255 {
		return "", false
	}
	// Fast path for current cacheKeyPattern: "<bookID>.(v6|<cacheSchemaVersion>).<32hex>".
	// suffixLen = len(".") + len("v7") + len(".") + 32 = 36 (for 2-byte version tag).
	if n > 34 && key[n-33] == '.' && isLowerHex(key[n-32:]) {
		prefix := key[:n-33]
		if dot := len(prefix) - len(cacheSchemaVersion) - 1; dot > 0 && prefix[dot] == '.' && prefix[dot+1:] == cacheSchemaVersion {
			if bookID := prefix[:dot]; isCacheBookIDFast(bookID) {
				return bookID, true
			}
		}
		if dot := len(prefix) - 3; dot > 0 && prefix[dot] == '.' && prefix[dot+1:] == "v6" {
			if bookID := prefix[:dot]; isCacheBookIDFast(bookID) {
				return bookID, true
			}
		}
	}
	if match := cacheKeyPattern.FindStringSubmatch(key); match != nil {
		return match[1], true
	}
	if match := legacyCacheKey.FindStringSubmatch(key); match != nil {
		return match[1], true
	}
	return "", false
}

func addClampedInt64(a, b int64) int64 {
	if b <= 0 {
		return a
	}
	if a > math.MaxInt64-b {
		return math.MaxInt64
	}
	return a + b
}

func subClampedInt64(a, b int64) int64 {
	if b <= 0 {
		return a
	}
	if b >= a {
		return 0
	}
	return a - b
}

// evictionTargetBytes computes 85% of maxBytes without int64 overflow.
func evictionTargetBytes(maxBytes int64) int64 {
	if maxBytes <= 0 {
		return 0
	}
	return maxBytes/100*85 + maxBytes%100*85/100
}

func (l *diskCacheLedger) upsertLocked(bookKey, bookID, filename string, size int64, modTime time.Time, info os.FileInfo) {
	if size <= 0 {
		return
	}
	key := ledgerEntryKey{bookKey: bookKey, filename: filename}
	l.seq++
	if elem, ok := l.entries[key]; ok {
		entry := elem.Value.(*ledgerEntry)
		l.totalBytes = addClampedInt64(subClampedInt64(l.totalBytes, entry.size), size)
		entry.size = size
		entry.modTime = modTime
		entry.info = info
		entry.gen++
		entry.updatedSeq = l.seq
		entry.touchPending = false
		l.lru.MoveToFront(elem)
		return
	}
	entry := &ledgerEntry{
		key:        key,
		bookID:     bookID,
		size:       size,
		modTime:    modTime,
		info:       info,
		gen:        1,
		updatedSeq: l.seq,
	}
	elem := l.lru.PushFront(entry)
	l.entries[key] = elem
	files := l.byBook[bookKey]
	if files == nil {
		files = make(map[string]*list.Element)
		l.byBook[bookKey] = files
	}
	files[filename] = elem
	keys := l.byBookID[bookID]
	if keys == nil {
		keys = make(map[string]struct{})
		l.byBookID[bookID] = keys
	}
	keys[bookKey] = struct{}{}
	l.totalBytes = addClampedInt64(l.totalBytes, size)
}

func (l *diskCacheLedger) removeElemLocked(elem *list.Element) {
	entry := l.lru.Remove(elem).(*ledgerEntry)
	delete(l.entries, entry.key)
	if files := l.byBook[entry.key.bookKey]; files != nil {
		delete(files, entry.key.filename)
		if len(files) == 0 {
			delete(l.byBook, entry.key.bookKey)
			if keys := l.byBookID[entry.bookID]; keys != nil {
				delete(keys, entry.key.bookKey)
				if len(keys) == 0 {
					delete(l.byBookID, entry.bookID)
				}
			}
		}
	}
	l.totalBytes = subClampedInt64(l.totalBytes, entry.size)
}

func (l *diskCacheLedger) resetLocked() {
	l.lru.Init()
	clear(l.entries)
	clear(l.byBook)
	clear(l.byBookID)
	l.totalBytes = 0
}

func (l *diskCacheLedger) loadFromSnapshots(entries []ledgerSnapshot) {
	slices.SortStableFunc(entries, func(a, b ledgerSnapshot) int {
		if a.modTimeUnixNano < b.modTimeUnixNano {
			return -1
		}
		if a.modTimeUnixNano > b.modTimeUnixNano {
			return 1
		}
		return 0
	})

	l.mu.Lock()
	l.resetLocked()
	for _, snap := range entries {
		bookID := snap.bookID
		if bookID == "" {
			var ok bool
			bookID, ok = parseCacheBookKey(snap.bookKey)
			if !ok {
				continue
			}
		}
		l.upsertLocked(snap.bookKey, bookID, snap.filename, snap.size, time.Unix(0, snap.modTimeUnixNano), nil)
	}
	l.loaded = true
	l.dirty = false
	l.dirtyOps = 0
	l.loadedFlag.Store(true)
	l.mu.Unlock()
}

func (l *diskCacheLedger) now() time.Time {
	if l.nowFunc != nil {
		return l.nowFunc()
	}
	return time.Now()
}

func (l *diskCacheLedger) shouldPersistPeriodicLocked(now time.Time) bool {
	if !l.loaded || !l.dirty || l.dirtyOps < ledgerPersistDirtyOps {
		return false
	}
	if l.dirtyOps >= ledgerPersistMaxDirtyOps || l.lastPersistAt.IsZero() {
		return true
	}
	minInterval := l.persistMinInterval
	if minInterval <= 0 {
		minInterval = ledgerPersistMinInterval
	}
	return now.Sub(l.lastPersistAt) >= minInterval
}

func (l *diskCacheLedger) recordUpsert(bookKey, filename string, size int64, modTime time.Time, info os.FileInfo) bool {
	bookID, ok := parseCacheBookKey(bookKey)
	if !ok || !cacheFilePattern.MatchString(filename) || size <= 0 {
		return false
	}
	now := l.now()
	l.mu.Lock()
	l.upsertLocked(bookKey, bookID, filename, size, modTime, info)
	l.dirty = true
	l.dirtyVersion++
	l.dirtyOps++
	shouldPersist := l.shouldPersistPeriodicLocked(now)
	l.mu.Unlock()
	return shouldPersist
}

func (l *diskCacheLedger) clearTouchPending(key ledgerEntryKey) {
	l.mu.Lock()
	if elem, ok := l.entries[key]; ok {
		elem.Value.(*ledgerEntry).touchPending = false
	}
	l.mu.Unlock()
}

func (l *diskCacheLedger) removeIfPresent(key ledgerEntryKey) bool {
	now := l.now()
	l.mu.Lock()
	elem, ok := l.entries[key]
	if !ok {
		l.mu.Unlock()
		return false
	}
	l.removeElemLocked(elem)
	l.dirty = true
	l.dirtyVersion++
	l.dirtyOps++
	shouldPersist := l.shouldPersistPeriodicLocked(now)
	l.mu.Unlock()
	return shouldPersist
}

func (l *diskCacheLedger) encodeForPersist(force bool) ([]byte, uint64, int, bool) {
	now := l.now()
	l.mu.Lock()
	if !l.loaded || !l.dirty || (!force && !l.shouldPersistPeriodicLocked(now)) {
		l.mu.Unlock()
		return nil, 0, 0, false
	}
	count := l.lru.Len()
	totalLen := ledgerHeaderSize + ledgerTrailerSize
	for elem := l.lru.Back(); elem != nil; elem = elem.Prev() {
		entry := elem.Value.(*ledgerEntry)
		totalLen += 2 + len(entry.key.bookKey) + 2 + len(entry.key.filename) + 8 + 8
	}
	buf := make([]byte, 0, totalLen)
	buf = append(buf, ledgerMagic...)
	buf = binary.LittleEndian.AppendUint32(buf, ledgerFormatVersion)
	buf = binary.LittleEndian.AppendUint32(buf, uint32(count))
	// Serialize from LRU (Back) to MRU (Front) so stable sorting preserves tie-break order.
	for elem := l.lru.Back(); elem != nil; elem = elem.Prev() {
		entry := elem.Value.(*ledgerEntry)
		buf = binary.LittleEndian.AppendUint16(buf, uint16(len(entry.key.bookKey)))
		buf = append(buf, entry.key.bookKey...)
		buf = binary.LittleEndian.AppendUint16(buf, uint16(len(entry.key.filename)))
		buf = append(buf, entry.key.filename...)
		buf = binary.LittleEndian.AppendUint64(buf, uint64(entry.size))
		buf = binary.LittleEndian.AppendUint64(buf, uint64(entry.modTime.UnixNano()))
	}
	version := l.dirtyVersion
	persistedOps := l.dirtyOps
	l.mu.Unlock()

	sum := crc32.ChecksumIEEE(buf)
	buf = binary.LittleEndian.AppendUint32(buf, sum)
	return buf, version, persistedOps, true
}

func (l *diskCacheLedger) markPersisted(version uint64, persistedOps int) {
	now := l.now()
	l.mu.Lock()
	l.lastPersistAt = now
	if l.dirtyVersion == version {
		l.dirty = false
		l.dirtyOps = 0
	} else if l.dirtyOps >= persistedOps {
		l.dirtyOps -= persistedOps
	} else {
		l.dirtyOps = 0
	}
	l.mu.Unlock()
}

func decodeLedger(data []byte) ([]ledgerSnapshot, error) {
	if len(data) < ledgerHeaderSize+ledgerTrailerSize || len(data) > maxLedgerFileBytes {
		return nil, errInvalidLedger
	}
	payloadLen := len(data) - ledgerTrailerSize
	wantCRC := binary.LittleEndian.Uint32(data[payloadLen:])
	if crc32.ChecksumIEEE(data[:payloadLen]) != wantCRC {
		return nil, errInvalidLedger
	}
	if string(data[0:4]) != ledgerMagic {
		return nil, errInvalidLedger
	}
	if binary.LittleEndian.Uint32(data[4:8]) != ledgerFormatVersion {
		return nil, errInvalidLedger
	}
	entryCount := binary.LittleEndian.Uint32(data[8:12])
	remaining := uint64(payloadLen - ledgerHeaderSize)
	if uint64(entryCount)*minLedgerEntryBytes > remaining {
		return nil, errInvalidLedger
	}

	entries := make([]ledgerSnapshot, 0, entryCount)
	seen := make(map[ledgerEntryKey]struct{}, entryCount)
	offset := ledgerHeaderSize
	for i := uint32(0); i < entryCount; i++ {
		if offset+2 > payloadLen {
			return nil, errInvalidLedger
		}
		keyLen := int(binary.LittleEndian.Uint16(data[offset : offset+2]))
		offset += 2
		if keyLen == 0 || keyLen > 255 || offset+keyLen > payloadLen {
			return nil, errInvalidLedger
		}
		bookKey := string(data[offset : offset+keyLen])
		offset += keyLen

		if offset+2 > payloadLen {
			return nil, errInvalidLedger
		}
		nameLen := int(binary.LittleEndian.Uint16(data[offset : offset+2]))
		offset += 2
		if nameLen == 0 || nameLen > 255 || offset+nameLen > payloadLen {
			return nil, errInvalidLedger
		}
		filename := string(data[offset : offset+nameLen])
		offset += nameLen

		if offset+16 > payloadLen {
			return nil, errInvalidLedger
		}
		rawSize := binary.LittleEndian.Uint64(data[offset : offset+8])
		offset += 8
		rawModTime := binary.LittleEndian.Uint64(data[offset : offset+8])
		offset += 8

		if rawSize == 0 || rawSize > math.MaxInt64 {
			return nil, errInvalidLedger
		}
		bookID, ok := parseCacheBookKey(bookKey)
		if !ok || !cacheFilePattern.MatchString(filename) {
			return nil, errInvalidLedger
		}
		k := ledgerEntryKey{bookKey: bookKey, filename: filename}
		if _, dup := seen[k]; dup {
			return nil, errInvalidLedger
		}
		seen[k] = struct{}{}

		entries = append(entries, ledgerSnapshot{
			bookKey:         bookKey,
			bookID:          bookID,
			filename:        filename,
			size:            int64(rawSize),
			modTimeUnixNano: int64(rawModTime),
		})
	}
	if offset != payloadLen {
		return nil, errInvalidLedger
	}
	return entries, nil
}

func (c *diskCache) readLedgerFile(root *os.Root) ([]ledgerSnapshot, error) {
	info, err := root.Lstat(ledgerFilename)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Size() < ledgerHeaderSize+ledgerTrailerSize || info.Size() > maxLedgerFileBytes {
		return nil, errInvalidLedger
	}
	file, err := root.Open(ledgerFilename)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	opened, err := file.Stat()
	if err != nil || !os.SameFile(info, opened) || opened.Size() != info.Size() {
		return nil, errInvalidLedger
	}
	data := make([]byte, info.Size())
	if _, err := io.ReadFull(file, data); err != nil {
		return nil, err
	}
	return decodeLedger(data)
}

func (c *diskCache) writeLedgerFile(data []byte) error {
	return c.borrowRoot(false, func(root *os.Root) error {
		if existing, err := root.Lstat(ledgerFilename); err == nil && !existing.Mode().IsRegular() {
			return fs.ErrInvalid
		}
		tmpName := ledgerTempPrefix + rand.Text()
		tmp, err := root.OpenFile(tmpName, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
		if err != nil {
			return err
		}
		_, writeErr := tmp.Write(data)
		var syncErr error
		if writeErr == nil {
			syncErr = tmp.Sync()
		}
		closeErr := tmp.Close()
		err = errors.Join(writeErr, syncErr, closeErr)
		if err == nil {
			err = root.Rename(tmpName, ledgerFilename)
		}
		if err != nil {
			_ = root.Remove(tmpName)
			return err
		}
		return nil
	})
}

func hasDirtyMarker(root *os.Root) bool {
	_, err := root.Lstat(ledgerDirtyFilename)
	return !os.IsNotExist(err)
}

func (c *diskCache) syncDirtyMarkerFile(f *os.File) error {
	if c.ledger != nil && c.ledger.syncDirtyFile != nil {
		return c.ledger.syncDirtyFile(f)
	}
	return f.Sync()
}

func (c *diskCache) syncExistingDirtyMarker(root *os.Root, info os.FileInfo) error {
	if info == nil {
		var err error
		info, err = root.Lstat(ledgerDirtyFilename)
		if err != nil {
			return err
		}
	}
	if !info.Mode().IsRegular() {
		// Non-regular sentinel (e.g. symlink) is left untouched and conservatively
		// treated as dirty by hasDirtyMarker.
		return nil
	}
	f, err := root.OpenFile(ledgerDirtyFilename, os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	opened, statErr := f.Stat()
	if statErr != nil || !opened.Mode().IsRegular() || !os.SameFile(info, opened) {
		_ = f.Close()
		if statErr != nil {
			return statErr
		}
		return fs.ErrInvalid
	}
	syncErr := c.syncDirtyMarkerFile(f)
	closeErr := f.Close()
	return errors.Join(syncErr, closeErr)
}

func (c *diskCache) createDirtyMarker(root *os.Root) (err error, leftover bool) {
	info, statErr := root.Lstat(ledgerDirtyFilename)
	if statErr == nil {
		if !info.Mode().IsRegular() {
			return nil, false
		}
		if syncErr := c.syncExistingDirtyMarker(root, info); syncErr != nil {
			return syncErr, true
		}
		return nil, false
	}
	if !os.IsNotExist(statErr) {
		return statErr, false
	}
	f, err := root.OpenFile(ledgerDirtyFilename, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		if os.IsExist(err) {
			if syncErr := c.syncExistingDirtyMarker(root, nil); syncErr != nil {
				return syncErr, true
			}
			return nil, false
		}
		return err, false
	}
	syncErr := c.syncDirtyMarkerFile(f)
	closeErr := f.Close()
	if err := errors.Join(syncErr, closeErr); err != nil {
		// Clean up the unsynced newly-created file; if removal also fails, report
		// leftover so retries re-sync the file rather than trusting an unsynced marker.
		rmErr := root.Remove(ledgerDirtyFilename)
		return err, rmErr != nil && !os.IsNotExist(rmErr)
	}
	return nil, false
}

func removeDirtyMarker(root *os.Root) error {
	info, err := root.Lstat(ledgerDirtyFilename)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return fs.ErrInvalid
	}
	if err := root.Remove(ledgerDirtyFilename); err != nil && !os.IsNotExist(err) {
		return err
	}
	return nil
}

func (c *diskCache) beginDiskMutation() error {
	if !c.enabled() || c.ledger == nil {
		return nil
	}
	c.ledger.dirtyMarkMu.Lock()
	defer c.ledger.dirtyMarkMu.Unlock()
	if !c.ledger.diskDirtySynced {
		var leftover bool
		err := c.borrowRoot(false, func(root *os.Root) error {
			var createErr error
			createErr, leftover = c.createDirtyMarker(root)
			return createErr
		})
		if err != nil {
			if leftover {
				c.ledger.diskDirty = true
			}
			return err
		}
		c.ledger.diskDirty = true
		c.ledger.diskDirtySynced = true
	}
	c.ledger.inFlightOps++
	c.ledger.mutationSeq++
	return nil
}

func (c *diskCache) endDiskMutation() {
	if !c.enabled() || c.ledger == nil {
		return
	}
	c.ledger.dirtyMarkMu.Lock()
	if c.ledger.inFlightOps > 0 {
		c.ledger.inFlightOps--
	}
	c.ledger.dirtyMarkMu.Unlock()
}

func (c *diskCache) markUntrackedMutation() {
	if !c.enabled() || c.ledger == nil {
		return
	}
	c.ledger.dirtyMarkMu.Lock()
	c.ledger.untrackedMutation = true
	c.ledger.mutationSeq++
	c.ledger.dirtyMarkMu.Unlock()
}

func (c *diskCache) noteDiskDirty() {
	if !c.enabled() || c.ledger == nil {
		return
	}
	c.ledger.dirtyMarkMu.Lock()
	c.ledger.diskDirty = true
	c.ledger.dirtyMarkMu.Unlock()
}

func (c *diskCache) tryClearDirtyMarker(snapSeq uint64) {
	if !c.enabled() || c.ledger == nil {
		return
	}
	c.ledger.dirtyMarkMu.Lock()
	defer c.ledger.dirtyMarkMu.Unlock()
	if !c.ledger.diskDirty || c.ledger.untrackedMutation ||
		c.ledger.inFlightOps != 0 || c.ledger.mutationSeq != snapSeq {
		return
	}
	c.ledger.mu.Lock()
	clean := c.ledger.loaded && !c.ledger.dirty
	c.ledger.mu.Unlock()
	if !clean {
		return
	}
	err := c.borrowRoot(false, func(root *os.Root) error {
		return removeDirtyMarker(root)
	})
	if err == nil || os.IsNotExist(err) {
		c.ledger.diskDirty = false
		c.ledger.diskDirtySynced = false
	}
}

func (c *diskCache) persistLedgerLocked(force bool) error {
	if !c.enabled() || c.ledger == nil {
		return nil
	}

	c.ledger.dirtyMarkMu.Lock()
	canCleanDirty := c.ledger.inFlightOps == 0 && !c.ledger.untrackedMutation
	snapSeq := c.ledger.mutationSeq
	isDiskDirty := c.ledger.diskDirty
	c.ledger.dirtyMarkMu.Unlock()

	data, version, persistedOps, ok := c.ledger.encodeForPersist(force)
	if !ok {
		if force && canCleanDirty && isDiskDirty {
			c.tryClearDirtyMarker(snapSeq)
		}
		return nil
	}
	if err := c.writeLedgerFile(data); err != nil {
		return err
	}
	c.ledger.markPersisted(version, persistedOps)
	if canCleanDirty {
		c.tryClearDirtyMarker(snapSeq)
	}
	return nil
}

func (c *diskCache) persistLedger(force bool) error {
	if !c.enabled() || c.ledger == nil {
		return nil
	}
	if force {
		c.ledger.loadMu.Lock()
	} else if !c.ledger.loadMu.TryLock() {
		return nil
	}
	defer c.ledger.loadMu.Unlock()
	return c.persistLedgerLocked(force)
}

func (c *diskCache) flushLedger() {
	_ = c.persistLedger(true)
}

func (c *diskCache) ensureLedgerLoaded() bool {
	loaded, _ := c.ensureLedgerLoadedWithOptions(true)
	return loaded
}

func (c *diskCache) ensureLedgerLoadedWithOptions(persistOnRebuild bool) (loaded bool, rebuilt bool) {
	if !c.enabled() || c.ledger == nil {
		return false, false
	}
	if c.ledger.loadedFlag.Load() {
		return true, false
	}
	c.ledger.loadMu.Lock()
	defer c.ledger.loadMu.Unlock()
	if c.ledger.loadedFlag.Load() {
		return true, false
	}
	var (
		dirtyPresent bool
		entries      []ledgerSnapshot
		loadErr      error
	)
	rootErr := c.borrowRoot(false, func(root *os.Root) error {
		dirtyPresent = hasDirtyMarker(root)
		if dirtyPresent {
			return nil
		}
		entries, loadErr = c.readLedgerFile(root)
		return nil
	})
	if rootErr != nil {
		return false, false
	}
	if dirtyPresent {
		c.noteDiskDirty()
		if err := c.rebuildFromDiskLocked(persistOnRebuild); err != nil {
			return false, false
		}
		return true, true
	}
	if loadErr == nil {
		c.ledger.loadFromSnapshots(entries)
		return true, false
	}
	if err := c.rebuildFromDiskLocked(persistOnRebuild); err != nil {
		return false, false
	}
	return true, true
}

func (c *diskCache) loadLedgerIfPresent() bool {
	if !c.enabled() || c.ledger == nil {
		return false
	}
	if c.ledger.loadedFlag.Load() {
		return true
	}
	c.ledger.loadMu.Lock()
	defer c.ledger.loadMu.Unlock()
	if c.ledger.loadedFlag.Load() {
		return true
	}
	var (
		dirtyPresent bool
		entries      []ledgerSnapshot
		loadErr      error
	)
	rootErr := c.borrowRoot(false, func(root *os.Root) error {
		dirtyPresent = hasDirtyMarker(root)
		if dirtyPresent {
			return nil
		}
		entries, loadErr = c.readLedgerFile(root)
		return nil
	})
	if rootErr != nil || dirtyPresent || loadErr != nil {
		if dirtyPresent {
			c.noteDiskDirty()
		}
		return false
	}
	c.ledger.loadFromSnapshots(entries)
	return true
}

func cleanStaleLedgerTemps(root *os.Root) {
	items, err := fs.ReadDir(root.FS(), ".")
	if err != nil {
		return
	}
	now := time.Now()
	for _, item := range items {
		name := item.Name()
		if !ledgerTempPattern.MatchString(name) {
			continue
		}
		info, err := root.Lstat(name)
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		if now.Sub(info.ModTime()) > staleTempFileAge {
			_ = root.Remove(name)
		}
	}
}

func (c *diskCache) rebuildFromDisk() error {
	return c.rebuildFromDiskWithOptions(true)
}

func (c *diskCache) rebuildFromDiskWithOptions(persistNow bool) error {
	if !c.enabled() || c.ledger == nil {
		return nil
	}
	c.ledger.loadMu.Lock()
	defer c.ledger.loadMu.Unlock()
	return c.rebuildFromDiskLocked(persistNow)
}

func (c *diskCache) rebuildFromDiskLocked(persistNow bool) error {
	c.ledger.dirtyMarkMu.Lock()
	rebuildStartSeq := c.ledger.mutationSeq
	c.ledger.dirtyMarkMu.Unlock()

	c.ledger.mu.Lock()
	startSeq := c.ledger.seq
	c.ledger.mu.Unlock()

	var (
		scanned  []cachedFileEntry
		sawDirty bool
	)
	err := c.borrowRoot(false, func(root *os.Root) error {
		cleanStaleLedgerTemps(root)
		sawDirty = hasDirtyMarker(root)
		return walkCache(root, "", func(_ *os.Root, entry cachedFileEntry) error {
			if entry.info.Size() > 0 {
				scanned = append(scanned, entry)
			}
			return nil
		})
	})
	if err != nil {
		return err
	}
	c.ledger.fullScans.Add(1)

	c.ledger.dirtyMarkMu.Lock()
	if sawDirty {
		c.ledger.diskDirty = true
	}
	if c.ledger.untrackedMutation && c.ledger.inFlightOps == 0 && c.ledger.mutationSeq == rebuildStartSeq {
		c.ledger.untrackedMutation = false
	}
	c.ledger.dirtyMarkMu.Unlock()

	slices.SortStableFunc(scanned, func(a, b cachedFileEntry) int {
		at, bt := a.info.ModTime(), b.info.ModTime()
		if at.Before(bt) {
			return -1
		}
		if at.After(bt) {
			return 1
		}
		return 0
	})

	c.ledger.mu.Lock()
	var concurrent []*ledgerEntry
	if c.ledger.loaded {
		for elem := c.ledger.lru.Back(); elem != nil; elem = elem.Prev() {
			entry := elem.Value.(*ledgerEntry)
			if entry.updatedSeq > startSeq {
				cp := *entry
				concurrent = append(concurrent, &cp)
			}
		}
	}
	c.ledger.resetLocked()
	for _, entry := range scanned {
		bookID, ok := parseCacheBookKey(entry.key)
		if !ok {
			continue
		}
		c.ledger.upsertLocked(entry.key, bookID, entry.name, entry.info.Size(), entry.info.ModTime(), entry.info)
	}
	for _, entry := range concurrent {
		if existing, ok := c.ledger.entries[entry.key]; ok {
			cur := existing.Value.(*ledgerEntry)
			if cur.modTime.After(entry.modTime) {
				continue
			}
		}
		c.ledger.upsertLocked(entry.key.bookKey, entry.bookID, entry.key.filename, entry.size, entry.modTime, entry.info)
	}
	c.ledger.loaded = true
	c.ledger.dirty = true
	c.ledger.dirtyVersion++
	c.ledger.dirtyOps = 0
	c.ledger.loadedFlag.Store(true)
	c.ledger.mu.Unlock()

	if persistNow {
		_ = c.persistLedgerLocked(true)
	}
	return nil
}

func (c *diskCache) recordWriteEntry(bookKey, filename string, info os.FileInfo) bool {
	if !c.enabled() || c.ledger == nil || info == nil || info.Size() <= 0 {
		return false
	}
	if loaded, _ := c.ensureLedgerLoadedWithOptions(false); !loaded {
		return false
	}
	return c.ledger.recordUpsert(bookKey, filename, info.Size(), info.ModTime(), info)
}

func (c *diskCache) recordTouch(bookKey, filename string, info os.FileInfo) {
	if !c.enabled() || c.ledger == nil || info == nil || info.Size() <= 0 {
		return
	}
	if !c.ensureLedgerLoaded() {
		return
	}
	if c.ledger.recordUpsert(bookKey, filename, info.Size(), info.ModTime(), info) {
		_ = c.persistLedger(false)
	}
}

func (c *diskCache) purgeLedgerBooksInMemory(targets map[string]struct{}) int {
	if !c.enabled() || c.ledger == nil || len(targets) == 0 {
		return 0
	}
	if !c.ledger.loadedFlag.Load() {
		return 0
	}
	c.ledger.mu.Lock()
	removed := 0
	for bookID := range targets {
		keySet := c.ledger.byBookID[bookID]
		if len(keySet) == 0 {
			continue
		}
		bookKeys := make([]string, 0, len(keySet))
		for k := range keySet {
			bookKeys = append(bookKeys, k)
		}
		for _, bk := range bookKeys {
			files := c.ledger.byBook[bk]
			for _, elem := range files {
				c.ledger.removeElemLocked(elem)
				removed++
			}
		}
	}
	remaining := c.ledger.totalBytes
	if removed > 0 {
		c.ledger.dirty = true
		c.ledger.dirtyVersion++
		c.ledger.dirtyOps += removed
	}
	c.ledger.mu.Unlock()

	if removed > 0 {
		c.evictMu.Lock()
		if !c.scannedAt.IsZero() && c.scannedBytes > remaining {
			c.scannedBytes = remaining
		}
		c.evictMu.Unlock()
	}
	return removed
}

func (c *diskCache) purgeLedgerBooks(targets map[string]struct{}) {
	if !c.enabled() || c.ledger == nil || len(targets) == 0 {
		return
	}
	if !c.loadLedgerIfPresent() {
		return
	}
	if removed := c.purgeLedgerBooksInMemory(targets); removed > 0 {
		_ = c.persistLedger(true)
	}
}

// touchAsync schedules a non-blocking background Chtimes and ledger MRU refresh
// when an entry served from hotByteCache has aged past cacheTouchInterval.
func (c *diskCache) touchAsync(bookKey, filename string) {
	if !c.enabled() || c.ledger == nil {
		return
	}
	key := ledgerEntryKey{bookKey: bookKey, filename: filename}
	if !c.ledger.loadedFlag.Load() {
		if !cacheKeyPattern.MatchString(bookKey) || !cacheFilePattern.MatchString(filename) {
			return
		}
		c.enqueueTouch(key)
		return
	}

	now := time.Now()
	c.ledger.mu.Lock()
	elem, ok := c.ledger.entries[key]
	if !ok {
		c.ledger.mu.Unlock()
		return
	}
	entry := elem.Value.(*ledgerEntry)
	if entry.touchPending || now.Sub(entry.modTime) < cacheTouchInterval {
		c.ledger.mu.Unlock()
		return
	}
	entry.touchPending = true
	c.ledger.mu.Unlock()

	if !c.enqueueTouch(key) {
		c.ledger.clearTouchPending(key)
	}
}

func (c *diskCache) enqueueTouch(key ledgerEntryKey) bool {
	c.touchMu.Lock()
	select {
	case <-c.stopCh:
		c.touchMu.Unlock()
		return false
	default:
	}
	if c.touchCh == nil {
		c.touchCh = make(chan ledgerEntryKey, touchQueueCapacity)
	}
	select {
	case c.touchCh <- key:
	default:
		c.touchMu.Unlock()
		return false
	}
	if !c.touchRunning {
		c.touchRunning = true
		c.wg.Add(1)
		go c.runTouchWorker()
	}
	c.touchMu.Unlock()
	return true
}

func (c *diskCache) runTouchWorker() {
	defer c.wg.Done()
	for {
		c.touchMu.Lock()
		var key ledgerEntryKey
		select {
		case key = <-c.touchCh:
			c.touchMu.Unlock()
		default:
			c.touchRunning = false
			c.touchMu.Unlock()
			return
		}
		c.executeTouch(key)
	}
}

func (c *diskCache) executeTouch(key ledgerEntryKey) {
	defer c.ledger.clearTouchPending(key)
	if !cacheKeyPattern.MatchString(key.bookKey) || !cacheFilePattern.MatchString(key.filename) {
		return
	}
	if !c.ensureLedgerLoaded() {
		return
	}
	var (
		updated       os.FileInfo
		touchedOnDisk bool
		missing       bool
	)
	err := c.withEntryDir(key.bookKey, key.filename, false, func(dir *os.Root) error {
		info, err := dir.Lstat(key.filename)
		if err != nil {
			if os.IsNotExist(err) {
				missing = true
			}
			return err
		}
		if !info.Mode().IsRegular() || info.Size() <= 0 {
			return fs.ErrInvalid
		}
		now := time.Now()
		if now.Sub(info.ModTime()) < cacheTouchInterval {
			updated = info
			return nil
		}
		if err := dir.Chtimes(key.filename, now, now); err != nil {
			return err
		}
		if after, statErr := dir.Lstat(key.filename); statErr == nil &&
			os.SameFile(info, after) && after.Mode().IsRegular() {
			updated = after
			touchedOnDisk = true
		}
		return nil
	})
	if missing || os.IsNotExist(err) {
		if c.ledger.removeIfPresent(key) {
			_ = c.persistLedger(false)
		}
		return
	}
	if err == nil && updated != nil {
		if !touchedOnDisk {
			c.ledger.mu.Lock()
			elem, ok := c.ledger.entries[key]
			needSync := ok && updated.ModTime().After(elem.Value.(*ledgerEntry).modTime)
			c.ledger.mu.Unlock()
			if !needSync {
				return
			}
		}
		c.recordTouch(key.bookKey, key.filename, updated)
	}
}

type evictCandidate struct {
	key     ledgerEntryKey
	size    int64
	modTime time.Time
	info    os.FileInfo
	gen     uint64
}

type evictOutcomeKind uint8

const (
	evictOutcomeEvicted evictOutcomeKind = iota + 1
	evictOutcomeMissing
	evictOutcomeNotRegular
	evictOutcomeChanged
	evictOutcomeSkip
)

type evictOutcome struct {
	cand    evictCandidate
	kind    evictOutcomeKind
	current os.FileInfo
}

func (c *diskCache) evictIncremental() int64 {
	if !c.enabled() || c.maxBytes <= 0 || c.ledger == nil {
		return 0
	}
	c.evictOpMu.Lock()
	defer c.evictOpMu.Unlock()

	loaded, rebuiltOnLoad := c.ensureLedgerLoadedWithOptions(false)
	if !loaded {
		return 0
	}

	rebuilt := false
	needsHealPersist := rebuiltOnLoad
	for {
		c.ledger.mu.Lock()
		totalBytes := c.ledger.totalBytes
		c.ledger.mu.Unlock()
		if totalBytes <= c.maxBytes {
			if needsHealPersist {
				_ = c.persistLedger(true)
			}
			return totalBytes
		}

		targetBytes := evictionTargetBytes(c.maxBytes)
		var inspected map[ledgerEntryKey]struct{}
		evictedCount := 0
		driftCount := 0
		didIncrementalPass := false
		mutated := false
		markFailed := false

		for {
			candidates := c.selectEvictionBatch(targetBytes, inspected)
			if len(candidates) == 0 {
				break
			}
			if !mutated {
				if err := c.beginDiskMutation(); err != nil {
					markFailed = true
					break
				}
				mutated = true
			}
			didIncrementalPass = true
			outcomes := c.executeEvictionBatch(candidates)

			batchEvicted, batchDrift, _ := c.applyEvictionOutcomes(outcomes)
			evictedCount += batchEvicted
			driftCount += batchDrift

			c.ledger.mu.Lock()
			totalBytes = c.ledger.totalBytes
			c.ledger.mu.Unlock()

			if totalBytes <= targetBytes {
				break
			}
			if !rebuilt && driftCount >= ledgerDriftRebuildThreshold {
				break
			}
			if inspected == nil {
				inspected = make(map[ledgerEntryKey]struct{}, len(candidates)*2)
				for _, cand := range candidates {
					inspected[cand.key] = struct{}{}
				}
			}
		}

		if mutated {
			c.endDiskMutation()
		}

		if markFailed {
			if needsHealPersist {
				_ = c.persistLedger(true)
			}
			return totalBytes
		}

		if didIncrementalPass {
			c.ledger.incrementalEvicts.Add(1)
		}

		// Drift fallback: if many missing/non-regular entries occurred, or an entire
		// batch of >=4 entries was missing with zero real evictions, resync once from disk.
		if !rebuilt && (driftCount >= ledgerDriftRebuildThreshold ||
			(evictedCount == 0 && driftCount >= ledgerDriftZeroEvictThreshold) ||
			(totalBytes > c.maxBytes && driftCount > 0 && evictedCount == 0)) {
			rebuilt = true
			needsHealPersist = true
			if err := c.rebuildFromDiskWithOptions(false); err != nil {
				return totalBytes
			}
			continue
		}

		// Persist immediately only when healing a freshly rebuilt ledger (startup recovery,
		// corruption, or drift). Steady-state incremental evictions keep cache-ledger.dirty
		// on disk (synced once on the clean->dirty transition) and defer full O(N) ledger
		// serialization to periodic write checkpoints and graceful Close().
		if needsHealPersist {
			_ = c.persistLedger(true)
		}
		return totalBytes
	}
}

func (c *diskCache) selectEvictionBatch(targetBytes int64, inspected map[ledgerEntryKey]struct{}) []evictCandidate {
	c.ledger.mu.Lock()
	defer c.ledger.mu.Unlock()

	projected := c.ledger.totalBytes
	if projected <= targetBytes {
		return nil
	}
	firstElem := c.ledger.lru.Back()
	if firstElem == nil {
		return nil
	}
	initCap := 8
	if firstSize := firstElem.Value.(*ledgerEntry).size; firstSize > 0 {
		est := (projected-targetBytes)/firstSize + 4
		if maxCap := int64(min(c.ledger.lru.Len(), 4096)); est > maxCap {
			est = maxCap
		}
		if est > int64(initCap) {
			initCap = int(est)
		}
	}
	batch := make([]evictCandidate, 0, initCap)
	for elem := firstElem; elem != nil && projected > targetBytes; elem = elem.Prev() {
		entry := elem.Value.(*ledgerEntry)
		if inspected != nil {
			if _, seen := inspected[entry.key]; seen {
				continue
			}
			inspected[entry.key] = struct{}{}
		}
		batch = append(batch, evictCandidate{
			key:     entry.key,
			size:    entry.size,
			modTime: entry.modTime,
			info:    entry.info,
			gen:     entry.gen,
		})
		projected = subClampedInt64(projected, entry.size)
	}
	return batch
}

func (c *diskCache) executeEvictionBatch(candidates []evictCandidate) []evictOutcome {
	outcomes := make([]evictOutcome, 0, len(candidates))
	err := c.borrowRoot(false, func(root *os.Root) error {
		// Group candidates by bookKey while preserving oldest-first book order so each
		// affected book directory is opened at most once per batch.
		initBooks := min(len(candidates), 16)
		bookOrder := make([]string, 0, initBooks)
		byBook := make(map[string][]evictCandidate, initBooks)
		for _, cand := range candidates {
			if _, ok := byBook[cand.key.bookKey]; !ok {
				bookOrder = append(bookOrder, cand.key.bookKey)
			}
			byBook[cand.key.bookKey] = append(byBook[cand.key.bookKey], cand)
		}

		for _, bookKey := range bookOrder {
			entries := byBook[bookKey]
			dir, err := openCacheDir(root, bookKey)
			if err != nil {
				kind := evictOutcomeSkip
				if os.IsNotExist(err) {
					kind = evictOutcomeMissing
				} else if errors.Is(err, fs.ErrInvalid) {
					kind = evictOutcomeNotRegular
				}
				for _, cand := range entries {
					outcomes = append(outcomes, evictOutcome{cand: cand, kind: kind})
				}
				continue
			}

			tryRemoveBookDir := false
			for _, cand := range entries {
				current, statErr := dir.Lstat(cand.key.filename)
				if statErr != nil {
					if os.IsNotExist(statErr) {
						outcomes = append(outcomes, evictOutcome{cand: cand, kind: evictOutcomeMissing})
						tryRemoveBookDir = true
					} else {
						outcomes = append(outcomes, evictOutcome{cand: cand, kind: evictOutcomeSkip})
					}
					continue
				}
				if !current.Mode().IsRegular() {
					outcomes = append(outcomes, evictOutcome{cand: cand, kind: evictOutcomeNotRegular})
					continue
				}
				// Preserve files that were atomically replaced (different inode), resized,
				// or touched/modified after the recorded ModTime.
				if (cand.info != nil && !os.SameFile(cand.info, current)) ||
					current.Size() != cand.size ||
					current.ModTime().After(cand.modTime) {
					outcomes = append(outcomes, evictOutcome{
						cand:    cand,
						kind:    evictOutcomeChanged,
						current: current,
					})
					continue
				}
				if rmErr := dir.Remove(cand.key.filename); rmErr != nil {
					if os.IsNotExist(rmErr) {
						outcomes = append(outcomes, evictOutcome{cand: cand, kind: evictOutcomeMissing})
						tryRemoveBookDir = true
					} else {
						outcomes = append(outcomes, evictOutcome{cand: cand, kind: evictOutcomeSkip})
					}
					continue
				}
				telemetry.RecordRenderEviction()
				outcomes = append(outcomes, evictOutcome{cand: cand, kind: evictOutcomeEvicted})
				tryRemoveBookDir = true
			}

			_ = dir.Close()
			if tryRemoveBookDir {
				_ = root.Remove(bookKey)
			}
		}
		return nil
	})
	if err != nil {
		for _, cand := range candidates {
			outcomes = append(outcomes, evictOutcome{cand: cand, kind: evictOutcomeSkip})
		}
	}
	return outcomes
}

func (c *diskCache) applyEvictionOutcomes(outcomes []evictOutcome) (evicted, drift int, modified bool) {
	c.ledger.mu.Lock()
	defer c.ledger.mu.Unlock()

	for _, out := range outcomes {
		elem, ok := c.ledger.entries[out.cand.key]
		if !ok {
			if out.kind == evictOutcomeEvicted {
				evicted++
			}
			continue
		}
		entry := elem.Value.(*ledgerEntry)
		if entry.gen != out.cand.gen {
			// Entry was concurrently overwritten or touched; keep the newer state.
			if out.kind == evictOutcomeEvicted {
				evicted++
			}
			continue
		}
		switch out.kind {
		case evictOutcomeEvicted:
			c.ledger.removeElemLocked(elem)
			c.ledger.dirty = true
			c.ledger.dirtyVersion++
			c.ledger.dirtyOps++
			evicted++
			modified = true
		case evictOutcomeMissing, evictOutcomeNotRegular:
			c.ledger.removeElemLocked(elem)
			c.ledger.dirty = true
			c.ledger.dirtyVersion++
			c.ledger.dirtyOps++
			drift++
			modified = true
		case evictOutcomeChanged:
			if out.current != nil && out.current.Size() > 0 {
				c.ledger.upsertLocked(
					out.cand.key.bookKey,
					entry.bookID,
					out.cand.key.filename,
					out.current.Size(),
					out.current.ModTime(),
					out.current,
				)
				c.ledger.dirty = true
				c.ledger.dirtyVersion++
				c.ledger.dirtyOps++
				modified = true
			}
		case evictOutcomeSkip:
			// Transient I/O error; retain entry untouched.
		}
	}
	return evicted, drift, modified
}
