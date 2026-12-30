package bookrender

import (
	"bytes"
	"errors"
	"io/fs"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"z-reader/backend/telemetry"
)

func (c *diskCache) entryPath(bookKey, filename string) string {
	return filepath.Join(c.dir, bookKey, filename)
}

func (c *diskCache) ReadBytes(key, name string) ([]byte, bool) {
	return c.readEntry(key, name, true, nil)
}

func (c *diskCache) ReadJSON(key, name string, dst any) bool {
	return c.readJSON(key, name, dst, true, nil)
}

func TestDiskCacheSearchReadKeepsEvictionOrder(t *testing.T) {
	cache := newDiskCache(t.TempDir(), 1024*1024)
	defer cache.Close()
	bookKey := bookCacheKey("book", "", 0, time.Time{})
	const filename, content = "sec-0-search.json", "cached text"
	if err := cache.WriteJSON(bookKey, filename, content); err != nil {
		t.Fatal(err)
	}
	path := cache.entryPath(bookKey, filename)
	old := time.Now().Add(-time.Hour).Truncate(time.Second)
	if err := os.Chtimes(path, old, old); err != nil {
		t.Fatal(err)
	}
	var result string
	if !cache.ReadSearchJSON(bookKey, filename, &result) || result != content {
		t.Fatalf("search read returned %q", result)
	}
	info, err := os.Stat(path)
	if err != nil || !info.ModTime().Equal(old) {
		t.Fatalf("search read changed eviction time: %v, %v", info, err)
	}
	if !cache.ReadJSON(bookKey, filename, &result) || result != content {
		t.Fatalf("interactive read returned %q", result)
	}
	info, err = os.Stat(path)
	if err != nil || !info.ModTime().After(old) {
		t.Fatalf("interactive read did not refresh eviction time: %v, %v", info, err)
	}
}

func TestDiskCacheReadWritePurgeAndEviction(t *testing.T) {
	counts := func() map[string]int {
		var output strings.Builder
		telemetry.AppendPrometheus(&output)
		result := map[string]int{}
		for line := range strings.SplitSeq(output.String(), "\n") {
			if strings.HasPrefix(line, "z_reader_render_cache_") {
				name, value, _ := strings.Cut(line, " ")
				count, err := strconv.Atoi(value)
				if err != nil {
					t.Fatal(err)
				}
				result[name] = count
			}
		}
		return result
	}
	before := counts()
	dir := t.TempDir()
	cache := newDiskCache(dir, 300)
	cache.Close()

	keyA := bookCacheKey("book-a", "hash-aaaaaaaaaaaa1111", 100, time.Now())
	keyB := bookCacheKey("book-b", "", 200, time.Now())

	if err := cache.WriteBytes(keyA, "sec-1.json", bytes.Repeat([]byte("a"), 150)); err != nil {
		t.Fatalf("WriteBytes item1: %v", err)
	}
	oldTime := time.Now().Add(-2 * time.Hour)
	if err := os.Chtimes(filepath.Join(dir, keyA, "sec-1.json"), oldTime, oldTime); err != nil {
		t.Fatal(err)
	}

	if err := cache.WriteBytes(keyB, "sec-2.json", bytes.Repeat([]byte("b"), 200)); err != nil {
		t.Fatalf("WriteBytes item2: %v", err)
	}

	cache.evictOnce()

	if _, ok := cache.ReadBytes(keyA, "sec-1.json"); ok {
		t.Fatal("expected oldest section to be evicted")
	}
	if got, ok := cache.ReadBytes(keyB, "sec-2.json"); !ok || len(got) != 200 {
		t.Fatalf("expected newer section to remain cached, ok=%v len=%d", ok, len(got))
	}

	if err := cache.PurgeBook("book-b"); err != nil {
		t.Fatalf("PurgeBook: %v", err)
	}
	if _, ok := cache.ReadBytes(keyB, "sec-2.json"); ok {
		t.Fatalf("expected purged book-b entry to be removed")
	}
	after := counts()
	for name, want := range map[string]int{
		`z_reader_render_cache_evictions_total`:               1,
		`z_reader_render_cache_requests_total{result="hit"}`:  1,
		`z_reader_render_cache_requests_total{result="miss"}`: 2,
	} {
		if delta := after[name] - before[name]; delta != want {
			t.Fatalf("%s increased by %d, want %d", name, delta, want)
		}
	}
}

func TestDiskCacheWriteSchedulesEviction(t *testing.T) {
	cache := newDiskCache(t.TempDir(), 300)
	defer cache.Close()

	key := bookCacheKey("book", "", 100, time.Now())
	if err := cache.WriteBytes(key, "sec-1.json", make([]byte, 150)); err != nil {
		t.Fatal(err)
	}
	oldTime := time.Now().Add(-2 * time.Hour)
	if err := os.Chtimes(cache.entryPath(key, "sec-1.json"), oldTime, oldTime); err != nil {
		t.Fatal(err)
	}
	if err := cache.WriteBytes(key, "sec-2.json", make([]byte, 200)); err != nil {
		t.Fatal(err)
	}
	cache.wg.Wait()

	if _, ok := cache.ReadBytes(key, "sec-1.json"); ok {
		t.Fatal("expected old entry to be evicted by the background worker")
	}
	if _, ok := cache.ReadBytes(key, "sec-2.json"); !ok {
		t.Fatal("expected new entry to remain cached")
	}
}

func TestDiskCacheScansAgainWhenWritesUseRemainingBudget(t *testing.T) {
	cache := newDiskCache(t.TempDir(), 300)
	defer cache.Close()
	key := bookCacheKey("book", "", 0, time.Time{})

	write := func(name string, size int) {
		t.Helper()
		if err := cache.WriteBytes(key, name, make([]byte, size)); err != nil {
			t.Fatal(err)
		}
		cache.wg.Wait()
	}

	write("sec-1.json", 100)
	oldTime := time.Now().Add(-time.Hour)
	if err := os.Chtimes(cache.entryPath(key, "sec-1.json"), oldTime, oldTime); err != nil {
		t.Fatal(err)
	}
	firstScan := cache.scannedAt

	write("sec-2.json", 100)
	if !cache.scannedAt.Equal(firstScan) {
		t.Fatal("write inside the remaining budget triggered a scan")
	}

	write("sec-3.json", 125)
	if !cache.scannedAt.After(firstScan) {
		t.Fatal("writes exceeded the remaining budget without triggering a scan")
	}
	if _, ok := cache.ReadBytes(key, "sec-1.json"); ok {
		t.Fatal("expected the oldest entry to be evicted")
	}
	for _, file := range []string{"sec-2.json", "sec-3.json"} {
		if _, ok := cache.ReadBytes(key, file); !ok {
			t.Fatalf("expected %s to remain cached", file)
		}
	}
}

func TestCacheKeySeparatesEditionsAndUnsafeIDs(t *testing.T) {
	seen := make(map[string]bool)
	for _, id := range []string{"", "book", "a.b", "a/b", "a_b", "A_B", strings.Repeat("长", 500)} {
		for _, hash := range []string{"0123456789abcdef-first", "0123456789abcdef-next", ""} {
			key := bookCacheKey(id, hash, 42, time.Unix(1, 0))
			if seen[strings.ToLower(key)] || !cacheKeyPattern.MatchString(key) || len(key) > 255 {
				t.Fatalf("ambiguous or invalid cache key %q", key)
			}
			seen[strings.ToLower(key)] = true
		}
	}
	if BookVersionTag("", 42, time.Unix(1, 0)) == BookVersionTag("", 42, time.Unix(1, 1)) {
		t.Fatal("fallback ignored the file modification time")
	}
}

func TestCacheCleanupOnlyOwnsKnownFiles(t *testing.T) {
	cache := newDiskCache(t.TempDir(), 20)
	cache.Close()
	key := bookCacheKey("book", "", 0, time.Time{})
	other := bookCacheKey("book-v2-other", "", 0, time.Time{})
	keep := []string{
		"database", ".tmp-123", "book.notes", "book.v5.backup/manifest.json", "book-vault/manifest.json",
		key + "/private", key + "/.tmp-notes", key + "/sub/manifest.json",
	}
	write := func(path string) {
		t.Helper()
		full := filepath.Join(cache.dir, path)
		if err := os.MkdirAll(filepath.Dir(full), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte("data"), 0600); err != nil {
			t.Fatal(err)
		}
		old := time.Now().Add(-time.Hour)
		if err := os.Chtimes(full, old, old); err != nil {
			t.Fatal(err)
		}
	}
	remove := []string{
		key + "/manifest.json", "book-v2-1234567890abcdef/sec-2.json",
		"book.v5.0123456789abcdef/pdf-p1-w1200.png", key + "/.tmp-987",
		"book.v6.0123456789abcdef0123456789abcdef/sec-1.json",
	}
	for _, paths := range [][]string{keep, remove, {other + "/manifest.json"}} {
		for _, path := range paths {
			write(path)
		}
	}
	if err := os.WriteFile(cache.entryPath(key, ".tmp-42"), []byte("data"), 0600); err != nil {
		t.Fatal(err)
	}
	if remaining := cache.evictOnce(); remaining != 20 {
		t.Fatalf("eviction accounted for unrelated data, remaining=%d", remaining)
	}
	if err := cache.PurgeBook("book"); err != nil {
		t.Fatal(err)
	}
	for _, path := range append(keep, other+"/manifest.json", key+"/.tmp-42") {
		if data, err := os.ReadFile(filepath.Join(cache.dir, path)); err != nil || string(data) != "data" {
			t.Fatalf("unrelated file %s was changed: %v", path, err)
		}
	}
	for _, path := range remove {
		if _, err := os.Stat(filepath.Join(cache.dir, path)); !os.IsNotExist(err) {
			t.Fatalf("unexpected remaining cache entry %s: %v", path, err)
		}
	}
}

func TestCacheEntryBoundaries(t *testing.T) {
	cache := newDiskCache(t.TempDir(), 10)
	cache.Close()
	key := bookCacheKey("book", "", 0, time.Time{})
	const name = "manifest.json"
	for _, path := range [][2]string{{"../book", name}, {key, "../manifest.json"}, {key, "other"}} {
		if err := cache.WriteBytes(path[0], path[1], []byte("x")); !errors.Is(err, fs.ErrInvalid) {
			t.Fatalf("invalid path accepted: %v, %v", path, err)
		}
		if _, ok := cache.ReadBytes(path[0], path[1]); ok {
			t.Fatalf("read invalid path: %v", path)
		}
	}
	for _, size := range []int{10, 11, 0} {
		if err := cache.WriteBytes(key, name, make([]byte, size)); err != nil {
			t.Fatal(err)
		}
	}
	if data, ok := cache.ReadBytes(key, name); !ok || len(data) != 10 {
		t.Fatal("uncacheable entry displaced the previous value")
	}
	path := cache.entryPath(key, name)
	if err := os.Truncate(path, 11); err != nil {
		t.Fatal(err)
	}
	if _, ok := cache.ReadBytes(key, name); ok {
		t.Fatal("read oversized cache file")
	}
	for _, invalid := range []string{" null\n", "{", ""} {
		if err := os.WriteFile(path, []byte(invalid), 0600); err != nil {
			t.Fatal(err)
		}
		old := time.Unix(100, 0)
		if err := os.Chtimes(path, old, old); err != nil {
			t.Fatal(err)
		}
		var manifest BookManifest
		if cache.ReadJSON(key, name, &manifest) {
			t.Fatalf("accepted invalid JSON %q", invalid)
		}
		if info, err := os.Stat(path); err != nil || !info.ModTime().Equal(old) {
			t.Fatalf("refreshed broken entry: %v, %v", info, err)
		}
	}
}

func TestCacheIgnoresSymlinks(t *testing.T) {
	cache := newDiskCache(t.TempDir(), 8)
	cache.Close()
	outside := t.TempDir()
	const name = "manifest.json"
	path := filepath.Join(outside, name)
	if err := os.WriteFile(path, []byte("outside"), 0600); err != nil {
		t.Fatal(err)
	}
	key := bookCacheKey("book", "", 0, time.Time{})
	if err := os.Symlink(outside, filepath.Join(cache.dir, key)); err != nil {
		t.Fatal(err)
	}
	linked := newDiskCache(filepath.Join(cache.dir, key)+string(os.PathSeparator), 8)
	defer linked.Close()
	if err := linked.WriteBytes(key, name, []byte("x")); !errors.Is(err, fs.ErrInvalid) {
		t.Fatalf("allowed a symlink as the configured cache root: %v", err)
	}
	if err := cache.WriteBytes(key, name, []byte("x")); err == nil {
		t.Fatal("wrote through a directory symlink")
	}
	if _, ok := cache.ReadBytes(key, name); ok {
		t.Fatal("read through a directory symlink")
	}
	other := bookCacheKey("other", "", 0, time.Time{})
	if err := os.Mkdir(filepath.Join(cache.dir, other), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(path, cache.entryPath(other, name)); err != nil {
		t.Fatal(err)
	}
	if _, ok := cache.ReadBytes(other, name); ok || cache.evictOnce() != 0 {
		t.Fatal("followed a file symlink")
	}
	if err := cache.PurgeBook("book"); err != nil {
		t.Fatal(err)
	}
	if data, err := os.ReadFile(path); err != nil || string(data) != "outside" {
		t.Fatalf("external file changed: %q, %v", data, err)
	}
}

func TestCacheEvictionSkipsChangedEntries(t *testing.T) {
	cache := newDiskCache(t.TempDir(), math.MaxInt64)
	cache.scannedAt = time.Now()
	cache.writtenBytes = math.MaxInt64 - 1
	cache.scheduleEviction(2)
	cache.Close()
	if cache.writtenBytes != math.MaxInt64 {
		t.Fatal("cache byte counter wrapped")
	}
	key := bookCacheKey("book", "", 0, time.Time{})
	const name = "manifest.json"
	if err := cache.WriteBytes(key, name, []byte("old")); err != nil {
		t.Fatal(err)
	}
	root, err := cache.openRoot(false)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	path := cache.entryPath(key, name)
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	entry := cachedFileEntry{key, name, info}
	now := info.ModTime().Add(time.Hour)
	if err := os.Chtimes(path, now, now); err != nil {
		t.Fatal(err)
	}
	if entry.evict(root) {
		t.Fatal("removed an entry accessed after the scan")
	}
	if err := cache.WriteBytes(key, name, []byte("new")); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(path, info.ModTime(), info.ModTime()); err != nil {
		t.Fatal(err)
	}
	if entry.evict(root) {
		t.Fatal("removed an entry replaced after the scan")
	}
}

func TestDiskCacheSearchIndexFileLifecycleAndEviction(t *testing.T) {
	dir := t.TempDir()
	cache := newDiskCache(dir, 500)
	cache.Close()

	keyA := bookCacheKey("idx-a", "hash-a", 100, time.Now())
	keyB := bookCacheKey("idx-b", "hash-b", 100, time.Now())
	payloadA := bytes.Repeat([]byte("A"), 300)
	payloadB := bytes.Repeat([]byte("B"), 300)

	if err := cache.WriteBytes(keyA, searchIndexFilename, payloadA); err != nil {
		t.Fatalf("WriteBytes A: %v", err)
	}
	if got, ok := cache.ReadBytes(keyA, searchIndexFilename); !ok || !bytes.Equal(got, payloadA) {
		t.Fatalf("ReadBytes A: ok=%v len=%d", ok, len(got))
	}
	// Oversized write is skipped without clobbering the existing valid file.
	if err := cache.WriteBytes(keyA, searchIndexFilename, make([]byte, 501)); err != nil {
		t.Fatalf("oversized WriteBytes: %v", err)
	}
	if got, ok := cache.ReadBytes(keyA, searchIndexFilename); !ok || !bytes.Equal(got, payloadA) {
		t.Fatalf("oversized write displaced existing index: ok=%v len=%d", ok, len(got))
	}

	old := time.Now().Add(-2 * time.Hour)
	if err := os.Chtimes(cache.entryPath(keyA, searchIndexFilename), old, old); err != nil {
		t.Fatal(err)
	}
	if err := cache.WriteBytes(keyB, searchIndexFilename, payloadB); err != nil {
		t.Fatalf("WriteBytes B: %v", err)
	}
	cache.evictOnce()

	if _, ok := cache.ReadBytes(keyA, searchIndexFilename); ok {
		t.Fatal("expected aged search-index.bin to be evicted under budget")
	}
	if got, ok := cache.ReadBytes(keyB, searchIndexFilename); !ok || !bytes.Equal(got, payloadB) {
		t.Fatalf("expected fresh search-index.bin to stay cached: ok=%v len=%d", ok, len(got))
	}

	// Symlink search-index.bin must be ignored.
	outside := filepath.Join(t.TempDir(), "outside.bin")
	if err := os.WriteFile(outside, []byte("secret"), 0600); err != nil {
		t.Fatal(err)
	}
	keySym := bookCacheKey("idx-sym", "hash-s", 100, time.Now())
	if err := os.MkdirAll(filepath.Join(dir, keySym), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, cache.entryPath(keySym, searchIndexFilename)); err != nil {
		t.Fatal(err)
	}
	if _, ok := cache.ReadBytes(keySym, searchIndexFilename); ok {
		t.Fatal("read search-index.bin through symlink")
	}

	if err := cache.PurgeBooks([]string{"idx-b", "idx-sym"}); err != nil {
		t.Fatalf("PurgeBooks: %v", err)
	}
	if _, ok := cache.ReadBytes(keyB, searchIndexFilename); ok {
		t.Fatal("expected purged search-index.bin to be deleted")
	}
	if data, err := os.ReadFile(outside); err != nil || string(data) != "secret" {
		t.Fatalf("external symlink target was modified: %q %v", data, err)
	}
}

func TestDiskCacheAcceptsMobiIndexAndCBZFiles(t *testing.T) {
	dir := t.TempDir()
	cache := newDiskCache(dir, 1024)
	cache.Close()

	key := bookCacheKey("book-r2", "hash-r2", 100, time.Now())
	validNames := []string{
		"mobi-index.bin",
		"cbz-p0.jpg",
		"cbz-p12.jpeg",
		"cbz-p3.png",
		"cbz-p4.gif",
		"cbz-p5.webp",
		"cbz-p0-w1200.jpg",
		"cbz-p99-w800.webp",
	}
	for _, name := range validNames {
		payload := []byte("payload-" + name)
		if err := cache.WriteBytes(key, name, payload); err != nil {
			t.Fatalf("WriteBytes(%s): %v", name, err)
		}
		got, ok := cache.ReadBytes(key, name)
		if !ok || !bytes.Equal(got, payload) {
			t.Fatalf("ReadBytes(%s): ok=%v got=%q", name, ok, got)
		}
	}

	invalidNames := []string{
		"mobi-index.bin.bak",
		"mobi-index2.bin",
		"mobi-indexXbin",
		"cbz-p.jpg",
		"cbz-p1-w.png",
		"cbz-p1.svg",
		"cbz-p1.bmp",
		"cbz-p1.JPG",
		"../mobi-index.bin",
		"sub/cbz-p0.jpg",
		"cache-ledger.bin",
		"cache-ledger.dirty",
	}
	for _, name := range invalidNames {
		if err := cache.WriteBytes(key, name, []byte("x")); !errors.Is(err, fs.ErrInvalid) {
			t.Fatalf("expected fs.ErrInvalid writing %q, got %v", name, err)
		}
		if _, ok := cache.ReadBytes(key, name); ok {
			t.Fatalf("expected ReadBytes(%q) miss", name)
		}
	}

	if err := cache.PurgeBook("book-r2"); err != nil {
		t.Fatalf("PurgeBook: %v", err)
	}
	for _, name := range validNames {
		if _, ok := cache.ReadBytes(key, name); ok {
			t.Fatalf("expected %s to be purged", name)
		}
	}
}

func TestDiskCachePerFileTypeSizeLimits(t *testing.T) {
	// 1. Verify maxCacheFileBytes caps each file type to min(cacheMax, typeLimit).
	const bigCacheMax int64 = 512 * 1024 * 1024
	const smallCacheMax int64 = 1024
	cases := []struct {
		filename string
		wantBig  int64
	}{
		{mobiIndexFilename, maxMemoizedMOBIBytes},
		{searchIndexFilename, maxSearchIndexDiskBytes},
		{"manifest.json", maxManifestDiskBytes},
		{"sec-0.json", maxSectionDiskBytes},
		{"sec-42-search.json", maxSectionSearchDiskBytes},
		{"pdf-p0-text.json", maxPDFTextDiskBytes},
		{"pdf-p12-search.json", maxPDFTextDiskBytes},
		{"pdf-p3-w1200.png", maxPDFImageDiskBytes},
		{"cbz-p0.jpg", maxCBZImageDiskBytes},
		{"cbz-p9-w800.webp", maxCBZImageDiskBytes},
	}
	for _, tc := range cases {
		if got := maxCacheFileBytes(tc.filename, bigCacheMax); got != tc.wantBig {
			t.Fatalf("maxCacheFileBytes(%q, %d) = %d, want %d", tc.filename, bigCacheMax, got, tc.wantBig)
		}
		if got := maxCacheFileBytes(tc.filename, smallCacheMax); got != smallCacheMax {
			t.Fatalf("maxCacheFileBytes(%q, %d) = %d, want %d", tc.filename, smallCacheMax, got, smallCacheMax)
		}
	}
	// Verify maximal legal search-index.bin size fits exactly within maxSearchIndexDiskBytes.
	fullSections := make([]*sectionFilter, searchIndexSlots)
	nonEmpty := &sectionFilter{hasText: true}
	for i := range fullSections {
		fullSections[i] = nonEmpty
	}
	summary := &bookSearchSummary{sectionCount: searchIndexSlots, complete: true, hasText: true}
	maxEncoded := encodeSearchIndex(fullSections, summary, searchIndexSlots)
	if int64(len(maxEncoded)) != maxSearchIndexDiskBytes {
		t.Fatalf("maximal encoded search-index.bin len = %d, want %d", len(maxEncoded), maxSearchIndexDiskBytes)
	}
	if maxCacheFileBytes(searchIndexFilename, bigCacheMax) < int64(len(maxEncoded)) {
		t.Fatalf("maxCacheFileBytes would reject maximal valid search-index.bin")
	}

	// 2. Verify oversized files are rejected BEFORE allocation on both readEntry and diskCacheBookReader paths.
	dir := t.TempDir()
	cache := newDiskCache(dir, 128<<20)
	cache.Close()
	key := bookCacheKey("book-limits", "hash-limits", 100, time.Unix(1, 0))
	if err := os.MkdirAll(filepath.Join(dir, key), 0700); err != nil {
		t.Fatal(err)
	}

	createSparse := func(name string, size int64) {
		t.Helper()
		f, err := os.OpenFile(cache.entryPath(key, name), os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0600)
		if err != nil {
			t.Fatal(err)
		}
		if err := f.Truncate(size); err != nil {
			f.Close()
			t.Fatal(err)
		}
		if err := f.Close(); err != nil {
			t.Fatal(err)
		}
	}

	for _, tc := range []struct {
		name string
		size int64
	}{
		{mobiIndexFilename, maxMOBIIndexDiskBytes + 1},
		{searchIndexFilename, maxSearchIndexDiskBytes + 1},
		{"manifest.json", maxManifestDiskBytes + 1},
		{"sec-0-search.json", maxSectionSearchDiskBytes + 1},
		{"pdf-p0-text.json", maxPDFTextDiskBytes + 1},
	} {
		createSparse(tc.name, tc.size)
		const calls = 5
		validCalled := false
		runtime.GC()
		var before, after runtime.MemStats
		runtime.ReadMemStats(&before)
		for range calls {
			if _, ok := cache.readEntry(key, tc.name, false, func([]byte) bool {
				validCalled = true
				return true
			}); ok {
				t.Fatalf("readEntry unexpectedly accepted oversized %s (%d bytes)", tc.name, tc.size)
			}
		}
		runtime.ReadMemStats(&after)
		allocPerCall := (after.TotalAlloc - before.TotalAlloc) / calls
		if validCalled {
			t.Fatalf("readEntry invoked validator for oversized %s (%d bytes)", tc.name, tc.size)
		}
		if allocPerCall >= 64*1024 {
			t.Fatalf("readEntry allocated %d bytes/call for oversized %s (%d bytes)", allocPerCall, tc.name, tc.size)
		}
	}

	// Verify diskCacheBookReader.statFile and readSearchJSON reject oversized files before allocation.
	cache.withBookReader(key, func(reader *diskCacheBookReader) {
		if reader == nil {
			t.Fatal("expected non-nil diskCacheBookReader")
		}
		for _, name := range []string{"sec-0-search.json", "pdf-p0-text.json"} {
			if _, ok := reader.statFile(name); ok {
				t.Fatalf("statFile unexpectedly accepted oversized %s", name)
			}
			var dst any
			runtime.GC()
			var before, after runtime.MemStats
			runtime.ReadMemStats(&before)
			if reader.readSearchJSON(name, &dst) {
				t.Fatalf("readSearchJSON unexpectedly accepted oversized %s", name)
			}
			runtime.ReadMemStats(&after)
			if delta := after.TotalAlloc - before.TotalAlloc; delta >= 64*1024 {
				t.Fatalf("readSearchJSON allocated %d bytes for oversized %s", delta, name)
			}
		}
	})

	// 3. WriteBytes skips payloads exceeding the per-file-type cap without clobbering existing valid entries.
	validPayload := []byte("valid-mobi-index")
	if err := cache.WriteBytes(key, mobiIndexFilename, validPayload); err != nil {
		t.Fatalf("WriteBytes valid mobi-index: %v", err)
	}
	if err := cache.WriteBytes(key, mobiIndexFilename, make([]byte, maxMOBIIndexDiskBytes+1)); err != nil {
		t.Fatalf("WriteBytes oversized mobi-index returned unexpected error: %v", err)
	}
	if got, ok := cache.ReadBytes(key, mobiIndexFilename); !ok || !bytes.Equal(got, validPayload) {
		t.Fatalf("oversized WriteBytes clobbered existing mobi-index.bin: ok=%v got=%q", ok, got)
	}
}
