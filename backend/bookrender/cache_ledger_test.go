package bookrender

import (
	"bytes"
	"container/list"
	"encoding/binary"
	"errors"
	"fmt"
	"hash/crc32"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"z-reader/backend/telemetry"
)

func buildRawLedger(magic string, version, count uint32, body []byte) []byte {
	buf := make([]byte, 0, 12+len(body)+4)
	buf = append(buf, magic...)
	buf = binary.LittleEndian.AppendUint32(buf, version)
	buf = binary.LittleEndian.AppendUint32(buf, count)
	buf = append(buf, body...)
	sum := crc32.ChecksumIEEE(buf)
	buf = binary.LittleEndian.AppendUint32(buf, sum)
	return buf
}

func appendRawLedgerEntry(dst []byte, bookKey, filename string, size uint64, modNano int64) []byte {
	dst = binary.LittleEndian.AppendUint16(dst, uint16(len(bookKey)))
	dst = append(dst, bookKey...)
	dst = binary.LittleEndian.AppendUint16(dst, uint16(len(filename)))
	dst = append(dst, filename...)
	dst = binary.LittleEndian.AppendUint64(dst, size)
	dst = binary.LittleEndian.AppendUint64(dst, uint64(modNano))
	return dst
}

func TestCacheLedgerRestartAndIncrementalEvictionZeroFullScans(t *testing.T) {
	dir := t.TempDir()
	keyA := bookCacheKey("book-a", "hash-a", 100, time.Unix(1, 0))
	keyB := bookCacheKey("book-b", "hash-b", 100, time.Unix(2, 0))

	// Session 1: populate 8 files (800 bytes <= 1000 maxBytes) and shut down cleanly.
	cache1 := newDiskCache(dir, 1000)
	base := time.Now().Add(-time.Hour).Truncate(time.Second)
	for i := range 8 {
		key := keyA
		if i%2 == 1 {
			key = keyB
		}
		name := fmt.Sprintf("sec-%d.json", i)
		payload := bytes.Repeat([]byte{byte('a' + i)}, 100)
		if err := cache1.WriteBytes(key, name, payload); err != nil {
			t.Fatalf("WriteBytes %s: %v", name, err)
		}
		// Give deterministic strictly increasing ModTime and sync to ledger via WriteBytes ordering.
		ts := base.Add(time.Duration(i) * time.Second)
		if err := os.Chtimes(cache1.entryPath(key, name), ts, ts); err != nil {
			t.Fatal(err)
		}
		info, err := os.Lstat(cache1.entryPath(key, name))
		if err != nil {
			t.Fatal(err)
		}
		cache1.recordTouch(key, name, info)
	}
	cache1.Close()

	// Verify cache-ledger.bin permissions (0600).
	ledgerPath := filepath.Join(dir, ledgerFilename)
	st, err := os.Lstat(ledgerPath)
	if err != nil {
		t.Fatalf("expected %s to exist after Close: %v", ledgerFilename, err)
	}
	if perm := st.Mode().Perm(); perm != 0600 {
		t.Fatalf("ledger file perm = %04o, want 0600", perm)
	}

	// Session 2 (simulated restart): load ledger with 0 full scans and trigger incremental eviction.
	cache2 := newDiskCache(dir, 1000)
	cache2.Close() // run evictOnce deterministically without background races

	if remaining := cache2.evictOnce(); remaining != 800 {
		t.Fatalf("post-restart under-budget evictOnce = %d, want 800", remaining)
	}
	if scans := cache2.ledger.fullScans.Load(); scans != 0 {
		t.Fatalf("expected 0 fullScans after restart, got %d", scans)
	}

	// Verify LRU order recovered: oldest (sec-0) at Back, newest (sec-7) at Front.
	cache2.ledger.mu.Lock()
	oldest := cache2.ledger.lru.Back().Value.(*ledgerEntry).key.filename
	newest := cache2.ledger.lru.Front().Value.(*ledgerEntry).key.filename
	total := cache2.ledger.totalBytes
	cache2.ledger.mu.Unlock()
	if oldest != "sec-0.json" || newest != "sec-7.json" || total != 800 {
		t.Fatalf("recovered LRU mismatch: oldest=%s newest=%s total=%d", oldest, newest, total)
	}

	// Write 3 more files (total 1100 > 1000; 85% target = 850 -> must evict sec-0, sec-1, sec-2 -> 800).
	for i := 8; i < 11; i++ {
		name := fmt.Sprintf("sec-%d.json", i)
		if err := cache2.WriteBytes(keyA, name, bytes.Repeat([]byte("z"), 100)); err != nil {
			t.Fatalf("WriteBytes %s: %v", name, err)
		}
	}
	remaining := cache2.evictOnce()
	if remaining != 800 {
		t.Fatalf("post-eviction remaining = %d, want 800", remaining)
	}
	if scans := cache2.ledger.fullScans.Load(); scans != 0 {
		t.Fatalf("expected 0 fullScans during incremental eviction, got %d", scans)
	}
	if evicts := cache2.ledger.incrementalEvicts.Load(); evicts != 1 {
		t.Fatalf("expected incrementalEvicts == 1, got %d", evicts)
	}

	for i := range 3 {
		key := keyA
		if i%2 == 1 {
			key = keyB
		}
		name := fmt.Sprintf("sec-%d.json", i)
		if _, ok := cache2.ReadBytes(key, name); ok {
			t.Fatalf("expected oldest entry %s to be evicted", name)
		}
	}
	for i := 3; i < 11; i++ {
		key := keyA
		if i < 8 && i%2 == 1 {
			key = keyB
		}
		name := fmt.Sprintf("sec-%d.json", i)
		if _, ok := cache2.ReadBytes(key, name); !ok {
			t.Fatalf("expected newer entry %s to survive eviction", name)
		}
	}
	cache2.Close()

	// Session 3 (second restart): still 0 fullScans and exact 800 bytes.
	cache3 := newDiskCache(dir, 1000)
	defer cache3.Close()
	if rem := cache3.evictOnce(); rem != 800 {
		t.Fatalf("second restart remaining = %d, want 800", rem)
	}
	if scans := cache3.ledger.fullScans.Load(); scans != 0 {
		t.Fatalf("expected 0 fullScans on second restart, got %d", scans)
	}
}

func TestCacheLedgerCorruptionFallback(t *testing.T) {
	validKey := bookCacheKey("book-corrupt", "hash-c", 100, time.Unix(10, 0))

	cases := []struct {
		name      string
		corrupt   func(t *testing.T, dir string, validData []byte)
		isSymlink bool
	}{
		{
			name: "missing",
			corrupt: func(t *testing.T, dir string, _ []byte) {
				if err := os.Remove(filepath.Join(dir, ledgerFilename)); err != nil {
					t.Fatal(err)
				}
			},
		},
		{
			name: "empty",
			corrupt: func(t *testing.T, dir string, _ []byte) {
				if err := os.WriteFile(filepath.Join(dir, ledgerFilename), nil, 0600); err != nil {
					t.Fatal(err)
				}
			},
		},
		{
			name: "truncated_header",
			corrupt: func(t *testing.T, dir string, validData []byte) {
				if err := os.WriteFile(filepath.Join(dir, ledgerFilename), validData[:6], 0600); err != nil {
					t.Fatal(err)
				}
			},
		},
		{
			name: "truncated_body",
			corrupt: func(t *testing.T, dir string, validData []byte) {
				if err := os.WriteFile(filepath.Join(dir, ledgerFilename), validData[:len(validData)/2], 0600); err != nil {
					t.Fatal(err)
				}
			},
		},
		{
			name: "bitflip_crc",
			corrupt: func(t *testing.T, dir string, validData []byte) {
				bad := append([]byte(nil), validData...)
				bad[len(bad)/2] ^= 0x01
				if err := os.WriteFile(filepath.Join(dir, ledgerFilename), bad, 0600); err != nil {
					t.Fatal(err)
				}
			},
		},
		{
			name: "bad_magic",
			corrupt: func(t *testing.T, dir string, _ []byte) {
				raw := buildRawLedger("XXXX", ledgerFormatVersion, 0, nil)
				if err := os.WriteFile(filepath.Join(dir, ledgerFilename), raw, 0600); err != nil {
					t.Fatal(err)
				}
			},
		},
		{
			name: "bad_version",
			corrupt: func(t *testing.T, dir string, _ []byte) {
				raw := buildRawLedger(ledgerMagic, ledgerFormatVersion+1, 0, nil)
				if err := os.WriteFile(filepath.Join(dir, ledgerFilename), raw, 0600); err != nil {
					t.Fatal(err)
				}
			},
		},
		{
			name: "illegal_book_key",
			corrupt: func(t *testing.T, dir string, _ []byte) {
				body := appendRawLedgerEntry(nil, "../escape", "manifest.json", 100, time.Now().UnixNano())
				raw := buildRawLedger(ledgerMagic, ledgerFormatVersion, 1, body)
				if err := os.WriteFile(filepath.Join(dir, ledgerFilename), raw, 0600); err != nil {
					t.Fatal(err)
				}
			},
		},
		{
			name: "illegal_filename",
			corrupt: func(t *testing.T, dir string, _ []byte) {
				body := appendRawLedgerEntry(nil, validKey, "../data.db", 100, time.Now().UnixNano())
				raw := buildRawLedger(ledgerMagic, ledgerFormatVersion, 1, body)
				if err := os.WriteFile(filepath.Join(dir, ledgerFilename), raw, 0600); err != nil {
					t.Fatal(err)
				}
			},
		},
		{
			name: "duplicate_entry",
			corrupt: func(t *testing.T, dir string, _ []byte) {
				now := time.Now().UnixNano()
				body := appendRawLedgerEntry(nil, validKey, "sec-0.json", 100, now)
				body = appendRawLedgerEntry(body, validKey, "sec-0.json", 100, now)
				raw := buildRawLedger(ledgerMagic, ledgerFormatVersion, 2, body)
				if err := os.WriteFile(filepath.Join(dir, ledgerFilename), raw, 0600); err != nil {
					t.Fatal(err)
				}
			},
		},
		{
			name: "zero_size",
			corrupt: func(t *testing.T, dir string, _ []byte) {
				body := appendRawLedgerEntry(nil, validKey, "sec-0.json", 0, time.Now().UnixNano())
				raw := buildRawLedger(ledgerMagic, ledgerFormatVersion, 1, body)
				if err := os.WriteFile(filepath.Join(dir, ledgerFilename), raw, 0600); err != nil {
					t.Fatal(err)
				}
			},
		},
		{
			name: "trailing_garbage",
			corrupt: func(t *testing.T, dir string, _ []byte) {
				raw := buildRawLedger(ledgerMagic, ledgerFormatVersion, 0, []byte{0x42})
				if err := os.WriteFile(filepath.Join(dir, ledgerFilename), raw, 0600); err != nil {
					t.Fatal(err)
				}
			},
		},
		{
			name: "huge_entry_count",
			corrupt: func(t *testing.T, dir string, _ []byte) {
				raw := buildRawLedger(ledgerMagic, ledgerFormatVersion, 0xFFFFFFFF, nil)
				if err := os.WriteFile(filepath.Join(dir, ledgerFilename), raw, 0600); err != nil {
					t.Fatal(err)
				}
			},
		},
		{
			name:      "symlink_ledger",
			isSymlink: true,
			corrupt: func(t *testing.T, dir string, _ []byte) {
				outside := filepath.Join(t.TempDir(), "outside.bin")
				if err := os.WriteFile(outside, []byte("untouched"), 0600); err != nil {
					t.Fatal(err)
				}
				ledgerPath := filepath.Join(dir, ledgerFilename)
				_ = os.Remove(ledgerPath)
				if err := os.Symlink(outside, ledgerPath); err != nil {
					t.Fatal(err)
				}
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			cache1 := newDiskCache(dir, 500)
			cache1.Close()

			base := time.Now().Add(-time.Hour).Truncate(time.Second)
			for i := range 3 {
				name := fmt.Sprintf("sec-%d.json", i)
				if err := cache1.WriteBytes(validKey, name, bytes.Repeat([]byte{byte('a' + i)}, 100)); err != nil {
					t.Fatal(err)
				}
				ts := base.Add(time.Duration(i) * time.Minute)
				if err := os.Chtimes(cache1.entryPath(validKey, name), ts, ts); err != nil {
					t.Fatal(err)
				}
			}
			cache1.flushLedger()

			validData, err := os.ReadFile(filepath.Join(dir, ledgerFilename))
			if err != nil {
				t.Fatalf("read valid ledger: %v", err)
			}
			tc.corrupt(t, dir, validData)

			// Restart with tighter budget (250; target 212) -> must rebuild via walkCache and evict sec-0.json.
			cache2 := newDiskCache(dir, 250)
			cache2.Close()

			remaining := cache2.evictOnce()
			if remaining != 200 {
				t.Fatalf("remaining after fallback eviction = %d, want 200", remaining)
			}
			if scans := cache2.ledger.fullScans.Load(); scans != 1 {
				t.Fatalf("expected exactly 1 fallback fullScan, got %d", scans)
			}
			if _, ok := cache2.ReadBytes(validKey, "sec-0.json"); ok {
				t.Fatal("expected oldest file sec-0.json to be evicted after fallback rebuild")
			}
			for _, keep := range []string{"sec-1.json", "sec-2.json"} {
				if _, ok := cache2.ReadBytes(validKey, keep); !ok {
					t.Fatalf("expected newer file %s to remain cached", keep)
				}
			}

			if tc.isSymlink {
				target, err := os.Readlink(filepath.Join(dir, ledgerFilename))
				if err != nil {
					t.Fatalf("expected symlink ledger to remain untouched: %v", err)
				}
				got, err := os.ReadFile(target)
				if err != nil || string(got) != "untouched" {
					t.Fatalf("external symlink target changed: %q err=%v", got, err)
				}
				return
			}

			// Ledger should now be healed so a subsequent restart needs 0 full scans.
			cache3 := newDiskCache(dir, 250)
			defer cache3.Close()
			if rem := cache3.evictOnce(); rem != 200 {
				t.Fatalf("post-heal restart remaining = %d, want 200", rem)
			}
			if scans := cache3.ledger.fullScans.Load(); scans != 0 {
				t.Fatalf("expected 0 fullScans after healed ledger restart, got %d", scans)
			}
		})
	}
}

func TestCacheLedgerConcurrentTouchAndSameSizeReplacementPreserved(t *testing.T) {
	dir := t.TempDir()
	cache := newDiskCache(dir, 250)
	cache.Close()

	key := bookCacheKey("book-concurrent", "hash-conc", 100, time.Unix(1, 0))
	for i := range 3 {
		name := fmt.Sprintf("sec-%d.json", i)
		if err := cache.WriteBytes(key, name, bytes.Repeat([]byte{byte('A' + i)}, 100)); err != nil {
			t.Fatalf("WriteBytes %s: %v", name, err)
		}
	}

	// Simulate concurrent touch on sec-0.json (oldest in ledger): newer ModTime, same inode/size.
	path0 := cache.entryPath(key, "sec-0.json")
	info0, err := os.Lstat(path0)
	if err != nil {
		t.Fatal(err)
	}
	touchedTime := info0.ModTime().Add(time.Hour)
	if err := os.Chtimes(path0, touchedTime, touchedTime); err != nil {
		t.Fatal(err)
	}

	// Simulate concurrent same-size atomic replacement on sec-1.json (second oldest) with identical ModTime.
	path1 := cache.entryPath(key, "sec-1.json")
	info1, err := os.Lstat(path1)
	if err != nil {
		t.Fatal(err)
	}
	replacement := bytes.Repeat([]byte("R"), 100)
	tmpPath := filepath.Join(dir, key, ".tmp-replace")
	if err := os.WriteFile(tmpPath, replacement, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(tmpPath, path1); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(path1, info1.ModTime(), info1.ModTime()); err != nil {
		t.Fatal(err)
	}

	scansBefore := cache.ledger.fullScans.Load()
	remaining := cache.evictOnce()
	if remaining != 200 {
		t.Fatalf("remaining = %d, want 200", remaining)
	}
	if scansAfter := cache.ledger.fullScans.Load(); scansAfter != scansBefore {
		t.Fatalf("unexpected full scan during incremental eviction: before=%d after=%d", scansBefore, scansAfter)
	}

	// sec-0.json (touched) and sec-1.json (same-size replaced) MUST survive; sec-2.json gets evicted.
	if got, ok := cache.ReadBytes(key, "sec-0.json"); !ok || !bytes.Equal(got, bytes.Repeat([]byte("A"), 100)) {
		t.Fatalf("touched sec-0.json was not preserved: ok=%v len=%d", ok, len(got))
	}
	if got, ok := cache.ReadBytes(key, "sec-1.json"); !ok || !bytes.Equal(got, replacement) {
		t.Fatalf("same-size replaced sec-1.json was not preserved: ok=%v got=%q", ok, got)
	}
	if _, ok := cache.ReadBytes(key, "sec-2.json"); ok {
		t.Fatal("expected untouched sec-2.json to be evicted once sec-0 and sec-1 were preserved")
	}
}

func TestCacheLedgerPurgeBooksIncrementalSync(t *testing.T) {
	dir := t.TempDir()
	keyA := bookCacheKey("book-a", "ha", 10, time.Unix(1, 0))
	keyB := bookCacheKey("book-b", "hb", 10, time.Unix(2, 0))
	keyC := bookCacheKey("book-c", "hc", 10, time.Unix(3, 0))

	cache1 := newDiskCache(dir, 10*1024)
	for _, item := range []struct {
		key  string
		name string
		size int
	}{
		{keyA, "manifest.json", 120},
		{keyA, "sec-0.json", 180},
		{keyB, "manifest.json", 150},
		{keyB, "mobi-index.bin", 250},
		{keyC, "cbz-p0-w1200.webp", 400},
	} {
		if err := cache1.WriteBytes(item.key, item.name, bytes.Repeat([]byte("x"), item.size)); err != nil {
			t.Fatalf("WriteBytes %s/%s: %v", item.key, item.name, err)
		}
	}
	cache1.Close()

	// Restart and purge book-a and book-b without triggering any full directory scan.
	cache2 := newDiskCache(dir, 10*1024)
	if err := cache2.PurgeBook("book-a"); err != nil {
		t.Fatalf("PurgeBook: %v", err)
	}
	if scans := cache2.ledger.fullScans.Load(); scans != 0 {
		t.Fatalf("PurgeBook triggered fullScan: %d", scans)
	}
	cache2.ledger.mu.Lock()
	if cache2.ledger.totalBytes != 800 || len(cache2.ledger.byBook[keyA]) != 0 {
		t.Fatalf("ledger after PurgeBook(book-a): total=%d bookA=%d", cache2.ledger.totalBytes, len(cache2.ledger.byBook[keyA]))
	}
	cache2.ledger.mu.Unlock()

	if err := cache2.PurgeBooks([]string{"book-b"}); err != nil {
		t.Fatalf("PurgeBooks: %v", err)
	}
	if scans := cache2.ledger.fullScans.Load(); scans != 0 {
		t.Fatalf("PurgeBooks triggered fullScan: %d", scans)
	}
	cache2.ledger.mu.Lock()
	if cache2.ledger.totalBytes != 400 || len(cache2.ledger.entries) != 1 {
		t.Fatalf("ledger after PurgeBooks(book-b): total=%d entries=%d", cache2.ledger.totalBytes, len(cache2.ledger.entries))
	}
	cache2.ledger.mu.Unlock()
	cache2.Close()

	// Restart again and confirm persisted ledger reflects only book-c with 0 full scans.
	cache3 := newDiskCache(dir, 10*1024)
	defer cache3.Close()
	if rem := cache3.evictOnce(); rem != 400 {
		t.Fatalf("post-purge restart total = %d, want 400", rem)
	}
	if scans := cache3.ledger.fullScans.Load(); scans != 0 {
		t.Fatalf("expected 0 fullScans after purge restart, got %d", scans)
	}
	if _, ok := cache3.ReadBytes(keyC, "cbz-p0-w1200.webp"); !ok {
		t.Fatal("expected book-c entry to remain cached")
	}
}

func TestCacheLedgerTouchAsyncUpdatesDiskAndLRUWithoutLeak(t *testing.T) {
	dir := t.TempDir()
	key := bookCacheKey("book-touch", "ht", 10, time.Unix(1, 0))

	// Populate two aged files on disk before opening cache so disk and ledger ModTimes agree.
	if err := os.MkdirAll(filepath.Join(dir, key), 0700); err != nil {
		t.Fatal(err)
	}
	pathOld := filepath.Join(dir, key, "sec-0.json")
	pathMid := filepath.Join(dir, key, "sec-1.json")
	if err := os.WriteFile(pathOld, bytes.Repeat([]byte("O"), 150), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(pathMid, bytes.Repeat([]byte("M"), 150), 0600); err != nil {
		t.Fatal(err)
	}
	oldTime := time.Now().Add(-30 * time.Minute).Truncate(time.Second)
	midTime := time.Now().Add(-5 * time.Minute).Truncate(time.Second)
	if err := os.Chtimes(pathOld, oldTime, oldTime); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(pathMid, midTime, midTime); err != nil {
		t.Fatal(err)
	}

	cache := newDiskCache(dir, 400)
	// Load ledger once so sec-0 is at Back (LRU) and sec-1 is at Front (MRU).
	if rem := cache.evictOnce(); rem != 300 {
		t.Fatalf("initial total = %d, want 300", rem)
	}
	cache.ledger.mu.Lock()
	if back := cache.ledger.lru.Back().Value.(*ledgerEntry).key.filename; back != "sec-0.json" {
		cache.ledger.mu.Unlock()
		t.Fatalf("expected sec-0.json at LRU tail before touchAsync, got %s", back)
	}
	cache.ledger.mu.Unlock()

	// Fire touchAsync on aged sec-0.json (30m >= 10m threshold) and wait for worker completion.
	cache.touchAsync(key, "sec-0.json")
	cache.wg.Wait()

	// Verify disk ModTime was refreshed and ledger promoted sec-0.json to MRU.
	stOld, err := os.Lstat(pathOld)
	if err != nil {
		t.Fatal(err)
	}
	if !stOld.ModTime().After(oldTime) {
		t.Fatalf("touchAsync did not update disk ModTime: got %v, old %v", stOld.ModTime(), oldTime)
	}
	cache.ledger.mu.Lock()
	front := cache.ledger.lru.Front().Value.(*ledgerEntry).key.filename
	back := cache.ledger.lru.Back().Value.(*ledgerEntry).key.filename
	cache.ledger.mu.Unlock()
	if front != "sec-0.json" || back != "sec-1.json" {
		t.Fatalf("LRU order after touchAsync: front=%s back=%s, want sec-0.json / sec-1.json", front, back)
	}

	// Within-interval touchAsync on fresh sec-0.json must be a no-op.
	beforeSecondTouch := stOld.ModTime()
	cache.touchAsync(key, "sec-0.json")
	cache.wg.Wait()
	stOld2, err := os.Lstat(pathOld)
	if err != nil {
		t.Fatal(err)
	}
	if !stOld2.ModTime().Equal(beforeSecondTouch) {
		t.Fatalf("touchAsync unexpectedly re-touched fresh entry: %v vs %v", stOld2.ModTime(), beforeSecondTouch)
	}

	// Writing a new 150B file pushes total to 450 > 350 -> sec-1.json must be evicted, sec-0.json saved!
	if err := cache.WriteBytes(key, "sec-2.json", bytes.Repeat([]byte("N"), 150)); err != nil {
		t.Fatal(err)
	}
	cache.wg.Wait()
	if _, ok := cache.ReadBytes(key, "sec-1.json"); ok {
		t.Fatal("expected untouched sec-1.json to be evicted")
	}
	if _, ok := cache.ReadBytes(key, "sec-0.json"); !ok {
		t.Fatal("expected hot-touched sec-0.json to survive eviction")
	}

	// Burst touchAsync calls and Close() must drain cleanly with no goroutine leak.
	beforeG := runtime.NumGoroutine()
	for i := range 300 {
		cache.touchAsync(key, fmt.Sprintf("sec-%d.json", i%3))
	}
	cache.Close()

	cache.touchMu.Lock()
	running := cache.touchRunning
	cache.touchMu.Unlock()
	if running {
		t.Fatal("expected touchRunning == false after Close")
	}

	// Verify goroutine count does not leak after Close.
	leaked := true
	for range 20 {
		if runtime.NumGoroutine() <= beforeG+1 {
			leaked = false
			break
		}
		runtime.Gosched()
		time.Sleep(5 * time.Millisecond)
	}
	if leaked {
		t.Fatalf("possible goroutine leak after Close: before=%d after=%d", beforeG, runtime.NumGoroutine())
	}
}

func TestCacheLedgerDirtyThresholdPersistAndDriftFallback(t *testing.T) {
	// 1. Verify periodic persistence once dirtyOps reaches ledgerPersistDirtyOps without Close().
	dir1 := t.TempDir()
	key := bookCacheKey("book-dirty", "hd", 10, time.Unix(1, 0))
	cache1 := newDiskCache(dir1, 1024*1024)
	cache1.Close() // keep deterministic without background workers; flushLedger is a no-op since not dirty

	for i := range ledgerPersistDirtyOps {
		name := fmt.Sprintf("sec-%d.json", i)
		if err := cache1.WriteBytes(key, name, bytes.Repeat([]byte("d"), 64)); err != nil {
			t.Fatal(err)
		}
	}
	// Do NOT call cache1.Close() again: periodic persist at dirtyOps==64 must have written cache-ledger.bin.
	cache2 := newDiskCache(dir1, 1024*1024)
	defer cache2.Close()
	if rem := cache2.evictOnce(); rem != int64(ledgerPersistDirtyOps*64) {
		t.Fatalf("post-crash restart total = %d, want %d", rem, ledgerPersistDirtyOps*64)
	}
	if scans := cache2.ledger.fullScans.Load(); scans != 0 {
		t.Fatalf("expected 0 fullScans after dirty-threshold persist, got %d", scans)
	}

	// 2. Drift fallback: externally delete 20 oldest files (> ledgerDriftRebuildThreshold) and trigger eviction.
	dir2 := t.TempDir()
	cDrift1 := newDiskCache(dir2, 2000)
	cDrift1.Close()
	for i := range 25 {
		name := fmt.Sprintf("sec-%d.json", i)
		if err := cDrift1.WriteBytes(key, name, bytes.Repeat([]byte("w"), 80)); err != nil {
			t.Fatal(err)
		}
	}
	cDrift1.flushLedger()

	// Externally delete the 20 oldest files behind the ledger's back.
	for i := range 20 {
		if err := os.Remove(filepath.Join(dir2, key, fmt.Sprintf("sec-%d.json", i))); err != nil {
			t.Fatal(err)
		}
	}
	cDrift2 := newDiskCache(dir2, 2000)
	cDrift2.Close()
	// Add one new file to push ledger totalBytes over 2000 (2000 + 100 = 2100).
	if err := cDrift2.WriteBytes(key, "sec-99.json", bytes.Repeat([]byte("n"), 100)); err != nil {
		t.Fatal(err)
	}
	rem := cDrift2.evictOnce()
	// Remaining on disk: sec-20..sec-24 (5 * 80 = 400) + sec-99 (100) = 500 bytes.
	if rem != 500 {
		t.Fatalf("post-drift rebuild total = %d, want 500", rem)
	}
	if scans := cDrift2.ledger.fullScans.Load(); scans != 1 {
		t.Fatalf("expected 1 drift-fallback fullScan, got %d", scans)
	}

	// 3. Overflow safety checks.
	if got := addClampedInt64(math.MaxInt64-5, 100); got != math.MaxInt64 {
		t.Fatalf("addClampedInt64 wrapped: %d", got)
	}
	if got := subClampedInt64(10, 50); got != 0 {
		t.Fatalf("subClampedInt64 underflowed: %d", got)
	}
	if got := evictionTargetBytes(math.MaxInt64); got <= 0 || got >= math.MaxInt64 {
		t.Fatalf("evictionTargetBytes(MaxInt64) invalid: %d", got)
	}
}

func TestCacheLedgerCrashRecoveryWithUnflushedWrites(t *testing.T) {
	dir := t.TempDir()
	key := bookCacheKey("book-crash", "hash-crash", 100, time.Unix(1, 0))
	base := time.Now().Add(-time.Hour).Truncate(time.Second)

	// (a) Write 5 files (500 bytes <= 1000), close cleanly, and verify clean restart has 0 fullScans.
	cache1 := newDiskCache(dir, 1000)
	for i := range 5 {
		name := fmt.Sprintf("sec-%d.json", i)
		if err := cache1.WriteBytes(key, name, bytes.Repeat([]byte{byte('a' + i)}, 100)); err != nil {
			t.Fatalf("cache1 WriteBytes %s: %v", name, err)
		}
		ts := base.Add(time.Duration(i) * time.Minute)
		if err := os.Chtimes(cache1.entryPath(key, name), ts, ts); err != nil {
			t.Fatal(err)
		}
		info, err := os.Lstat(cache1.entryPath(key, name))
		if err != nil {
			t.Fatal(err)
		}
		cache1.recordTouch(key, name, info)
	}
	cache1.Close()

	// Clean restart: must trust cache-ledger.bin with 0 fullScans.
	cache2 := newDiskCache(dir, 1000)
	if rem := cache2.evictOnce(); rem != 500 {
		t.Fatalf("clean restart total = %d, want 500", rem)
	}
	if scans := cache2.ledger.fullScans.Load(); scans != 0 {
		t.Fatalf("expected 0 fullScans after clean Close restart, got %d", scans)
	}

	// Read-only process crash (reads fresh entry without touch, no Close) must keep 0 fullScans.
	cacheRO := newDiskCache(dir, 1000)
	var dummy string
	_ = cacheRO.ReadSearchJSON(key, "sec-0.json", &dummy)
	// Simulate read-only crash (no Close); release cached root FD only so TempDir cleanup is clean.
	cacheRO.rootMu.Lock()
	if cacheRO.root != nil {
		_ = cacheRO.root.Close()
		cacheRO.root = nil
	}
	cacheRO.rootMu.Unlock()

	cacheAfterRO := newDiskCache(dir, 1000)
	if rem := cacheAfterRO.evictOnce(); rem != 500 {
		t.Fatalf("post-RO-crash total = %d, want 500", rem)
	}
	if scans := cacheAfterRO.ledger.fullScans.Load(); scans != 0 {
		t.Fatalf("expected 0 fullScans after read-only crash, got %d", scans)
	}
	cacheAfterRO.Close()

	// (b) Write 3 more files (< 64 dirty threshold, total 800 bytes <= 1000) and simulate crash
	// WITHOUT calling Close() / flushLedger().
	for i := 5; i < 8; i++ {
		name := fmt.Sprintf("sec-%d.json", i)
		if err := cache2.WriteBytes(key, name, bytes.Repeat([]byte{byte('a' + i)}, 100)); err != nil {
			t.Fatalf("cache2 WriteBytes %s: %v", name, err)
		}
		ts := base.Add(time.Duration(i) * time.Minute)
		if err := os.Chtimes(cache2.entryPath(key, name), ts, ts); err != nil {
			t.Fatal(err)
		}
	}
	// Drain background eviction goroutine (under budget 800 <= 1000, so it never persists)
	// and drop cache2 WITHOUT calling Close() or flushLedger().
	cache2.wg.Wait()
	cache2.rootMu.Lock()
	if cache2.root != nil {
		_ = cache2.root.Close()
		cache2.root = nil
	}
	cache2.rootMu.Unlock()

	// Restart pointing to the same dir with tighter budget (750 -> 85% target = 637).
	// All 8 files (800 bytes) must be discovered by rebuild, triggering eviction of sec-0 & sec-1 -> 600 bytes.
	cache3 := newDiskCache(dir, 750)
	rem := cache3.evictOnce()
	if scans := cache3.ledger.fullScans.Load(); scans != 1 {
		t.Fatalf("expected 1 recovery fullScan after crash with <64 unflushed writes, got %d (rem=%d)", scans, rem)
	}
	if rem != 600 {
		t.Fatalf("post-crash recovery remaining = %d, want 600 (800 bytes discovered, 2 oldest evicted)", rem)
	}
	for i := range 2 {
		name := fmt.Sprintf("sec-%d.json", i)
		if _, ok := cache3.ReadBytes(key, name); ok {
			t.Fatalf("expected oldest %s to be evicted after crash recovery", name)
		}
	}
	for i := 2; i < 8; i++ {
		name := fmt.Sprintf("sec-%d.json", i)
		if _, ok := cache3.ReadBytes(key, name); !ok {
			t.Fatalf("expected %s to remain cached after crash recovery", name)
		}
	}

	// (c) Clean Close() on cache3 -> next restart must again achieve 0 fullScans with 600 bytes.
	cache3.Close()
	if _, err := os.Lstat(filepath.Join(dir, ledgerDirtyFilename)); !os.IsNotExist(err) {
		t.Fatalf("expected %s to be removed after clean Close, stat err=%v", ledgerDirtyFilename, err)
	}
	cache4 := newDiskCache(dir, 750)
	defer cache4.Close()
	if rem4 := cache4.evictOnce(); rem4 != 600 {
		t.Fatalf("post-clean-Close restart remaining = %d, want 600", rem4)
	}
	if scans := cache4.ledger.fullScans.Load(); scans != 0 {
		t.Fatalf("expected 0 fullScans after clean Close following recovery, got %d", scans)
	}
}

func TestCacheLedgerDirtyMarkerLifecycleEdgeCases(t *testing.T) {
	t.Run("perm_0600_and_zero_recreate_on_subsequent_writes", func(t *testing.T) {
		dir := t.TempDir()
		key := bookCacheKey("book-mark", "hash-mark", 100, time.Unix(1, 0))
		cache := newDiskCache(dir, 1024*1024)
		cache.Close()

		dirtyPath := filepath.Join(dir, ledgerDirtyFilename)
		if err := cache.WriteBytes(key, "sec-0.json", bytes.Repeat([]byte("a"), 64)); err != nil {
			t.Fatal(err)
		}
		st1, err := os.Lstat(dirtyPath)
		if err != nil {
			t.Fatalf("expected %s after first write: %v", ledgerDirtyFilename, err)
		}
		if perm := st1.Mode().Perm(); perm != 0600 {
			t.Fatalf("dirty marker perm = %04o, want 0600", perm)
		}
		// Subsequent writes (<64) must reuse existing dirty marker without recreating it.
		for i := 1; i < 10; i++ {
			name := fmt.Sprintf("sec-%d.json", i)
			if err := cache.WriteBytes(key, name, bytes.Repeat([]byte("b"), 64)); err != nil {
				t.Fatal(err)
			}
		}
		st2, err := os.Lstat(dirtyPath)
		if err != nil {
			t.Fatalf("expected %s to remain present: %v", ledgerDirtyFilename, err)
		}
		if !os.SameFile(st1, st2) || !st1.ModTime().Equal(st2.ModTime()) {
			t.Fatalf("dirty marker was unexpectedly recreated during writes 2..10")
		}

		// Clean flush removes cache-ledger.dirty.
		cache.flushLedger()
		if _, err := os.Lstat(dirtyPath); !os.IsNotExist(err) {
			t.Fatalf("expected %s removed after flushLedger, err=%v", ledgerDirtyFilename, err)
		}
	})

	t.Run("clean_restart_first_op_write_preserves_zero_full_scans", func(t *testing.T) {
		dir := t.TempDir()
		key := bookCacheKey("book-first-write", "hash-fw", 100, time.Unix(2, 0))
		cache1 := newDiskCache(dir, 1024*1024)
		for i := range 3 {
			if err := cache1.WriteBytes(key, fmt.Sprintf("sec-%d.json", i), bytes.Repeat([]byte("x"), 100)); err != nil {
				t.Fatal(err)
			}
		}
		cache1.Close()

		// Restart and immediately call WriteBytes (without calling evictOnce first).
		cache2 := newDiskCache(dir, 1024*1024)
		if err := cache2.WriteBytes(key, "sec-3.json", bytes.Repeat([]byte("y"), 100)); err != nil {
			t.Fatal(err)
		}
		if scans := cache2.ledger.fullScans.Load(); scans != 0 {
			t.Fatalf("expected 0 fullScans when first op after clean restart is WriteBytes, got %d", scans)
		}
		cache2.Close()

		cache3 := newDiskCache(dir, 1024*1024)
		defer cache3.Close()
		if rem := cache3.evictOnce(); rem != 400 {
			t.Fatalf("total = %d, want 400", rem)
		}
		if scans := cache3.ledger.fullScans.Load(); scans != 0 {
			t.Fatalf("expected 0 fullScans after second clean restart, got %d", scans)
		}
	})

	t.Run("crash_then_purge_does_not_trust_or_clear_dirty_ledger", func(t *testing.T) {
		dir := t.TempDir()
		keyA := bookCacheKey("book-a", "ha", 10, time.Unix(1, 0))
		keyB := bookCacheKey("book-b", "hb", 10, time.Unix(2, 0))

		cache1 := newDiskCache(dir, 1024*1024)
		if err := cache1.WriteBytes(keyA, "sec-0.json", bytes.Repeat([]byte("a"), 100)); err != nil {
			t.Fatal(err)
		}
		cache1.Close()

		// Write an uncommitted file for book-b and crash without Close.
		cache2 := newDiskCache(dir, 1024*1024)
		cache2.Close()
		if err := cache2.WriteBytes(keyB, "sec-0.json", bytes.Repeat([]byte("b"), 200)); err != nil {
			t.Fatal(err)
		}

		// After crash, restart and immediately PurgeBook("book-a") before any evictOnce.
		cache3 := newDiskCache(dir, 1024*1024)
		defer cache3.Close()
		if err := cache3.PurgeBook("book-a"); err != nil {
			t.Fatal(err)
		}
		// Dirty marker must remain so evictOnce rebuilds and discovers book-b (200 bytes).
		if rem := cache3.evictOnce(); rem != 200 {
			t.Fatalf("post-crash-purge total = %d, want 200", rem)
		}
		if scans := cache3.ledger.fullScans.Load(); scans != 1 {
			t.Fatalf("expected 1 fullScan after crash+purge, got %d", scans)
		}
	})

	t.Run("aged_touch_then_crash_keeps_zero_full_scans_and_preserves_touched_entry", func(t *testing.T) {
		dir := t.TempDir()
		key := bookCacheKey("book-touch-crash", "htc", 10, time.Unix(1, 0))
		base := time.Now().Add(-2 * time.Hour).Truncate(time.Second)

		cache1 := newDiskCache(dir, 1000)
		for i := range 2 {
			name := fmt.Sprintf("sec-%d.json", i)
			if err := cache1.WriteBytes(key, name, bytes.Repeat([]byte{byte('a' + i)}, 150)); err != nil {
				t.Fatal(err)
			}
			ts := base.Add(time.Duration(i) * time.Minute)
			if err := os.Chtimes(cache1.entryPath(key, name), ts, ts); err != nil {
				t.Fatal(err)
			}
			info, err := os.Lstat(cache1.entryPath(key, name))
			if err != nil {
				t.Fatal(err)
			}
			cache1.recordTouch(key, name, info)
		}
		cache1.Close()

		// Restart cleanly, read aged sec-0.json (triggers Chtimes only, no file create/delete), then crash without Close.
		cache2 := newDiskCache(dir, 1000)
		if _, ok := cache2.ReadBytes(key, "sec-0.json"); !ok {
			t.Fatal("expected hit on sec-0.json")
		}
		cache2.rootMu.Lock()
		if cache2.root != nil {
			_ = cache2.root.Close()
			cache2.root = nil
		}
		cache2.rootMu.Unlock()

		// Restart with budget 200 (target 170): read-only crash keeps 0 fullScans,
		// while eviction's ModTime re-check still preserves refreshed sec-0.json and evicts sec-1.json.
		cache3 := newDiskCache(dir, 200)
		defer cache3.Close()
		if rem := cache3.evictOnce(); rem != 150 {
			t.Fatalf("remaining = %d, want 150", rem)
		}
		if scans := cache3.ledger.fullScans.Load(); scans != 0 {
			t.Fatalf("expected 0 fullScans after read-only touch crash, got %d", scans)
		}
		if _, ok := cache3.ReadBytes(key, "sec-0.json"); !ok {
			t.Fatal("expected refreshed sec-0.json to survive eviction")
		}
		if _, ok := cache3.ReadBytes(key, "sec-1.json"); ok {
			t.Fatal("expected older sec-1.json to be evicted")
		}
	})

	t.Run("symlink_dirty_marker_triggers_rebuild_and_stays_untouched", func(t *testing.T) {
		dir := t.TempDir()
		key := bookCacheKey("book-sym-dirty", "hsd", 10, time.Unix(1, 0))
		cache1 := newDiskCache(dir, 1024)
		if err := cache1.WriteBytes(key, "sec-0.json", bytes.Repeat([]byte("a"), 100)); err != nil {
			t.Fatal(err)
		}
		cache1.Close()

		outside := filepath.Join(t.TempDir(), "outside-dirty.txt")
		if err := os.WriteFile(outside, []byte("untouched"), 0600); err != nil {
			t.Fatal(err)
		}
		dirtyPath := filepath.Join(dir, ledgerDirtyFilename)
		if err := os.Symlink(outside, dirtyPath); err != nil {
			t.Fatal(err)
		}

		cache2 := newDiskCache(dir, 1024)
		if rem := cache2.evictOnce(); rem != 100 {
			t.Fatalf("remaining = %d, want 100", rem)
		}
		if scans := cache2.ledger.fullScans.Load(); scans != 1 {
			t.Fatalf("expected 1 fullScan when dirty marker is a symlink, got %d", scans)
		}
		if err := cache2.WriteBytes(key, "sec-1.json", bytes.Repeat([]byte("b"), 100)); err != nil {
			t.Fatal(err)
		}
		cache2.Close()

		target, err := os.Readlink(dirtyPath)
		if err != nil || target != outside {
			t.Fatalf("symlink dirty marker was modified or removed: target=%q err=%v", target, err)
		}
		data, err := os.ReadFile(outside)
		if err != nil || string(data) != "untouched" {
			t.Fatalf("external symlink target was modified: %q err=%v", data, err)
		}
	})

	t.Run("concurrent_writes_and_persist_never_lose_files_on_crash", func(t *testing.T) {
		for round := range 3 {
			dir := t.TempDir()
			cache := newDiskCache(dir, 64*1024*1024)
			cache.Close() // deterministic: disable background workers while exercising concurrent WriteBytes+persistLedger

			const (
				writers        = 4
				filesPerWriter = 30
				fileSize       = 64
			)
			key := bookCacheKey(fmt.Sprintf("book-conc-%d", round), fmt.Sprintf("hash-%d", round), 10, time.Unix(1, 0))
			stopPersist := make(chan struct{})
			var persistWG sync.WaitGroup
			persistWG.Add(1)
			go func() {
				defer persistWG.Done()
				for {
					select {
					case <-stopPersist:
						return
					default:
						_ = cache.persistLedger(true)
						runtime.Gosched()
					}
				}
			}()

			var writeWG sync.WaitGroup
			for w := range writers {
				writeWG.Add(1)
				go func(worker int) {
					defer writeWG.Done()
					payload := bytes.Repeat([]byte{byte('a' + worker)}, fileSize)
					for i := range filesPerWriter {
						name := fmt.Sprintf("sec-%d.json", worker*100+i)
						if err := cache.WriteBytes(key, name, payload); err != nil {
							t.Errorf("WriteBytes %s: %v", name, err)
						}
					}
				}(w)
			}
			writeWG.Wait()
			close(stopPersist)
			persistWG.Wait()

			// Simulate crash without final Close(): release only root FD.
			cache.rootMu.Lock()
			if cache.root != nil {
				_ = cache.root.Close()
				cache.root = nil
			}
			cache.rootMu.Unlock()

			// Restart MUST account for every single written file (either via clean ledger or dirty rebuild).
			restarted := newDiskCache(dir, 64*1024*1024)
			wantBytes := int64(writers * filesPerWriter * fileSize)
			if got := restarted.evictOnce(); got != wantBytes {
				restarted.Close()
				t.Fatalf("round %d: restarted total = %d, want %d (fullScans=%d)",
					round, got, wantBytes, restarted.ledger.fullScans.Load())
			}
			restarted.Close()
		}
	})
}

func TestCacheLedgerCrashAfterSteadyStateEvictionRecoversAccurately(t *testing.T) {
	dir := t.TempDir()
	key := bookCacheKey("book-evict-crash", "hash-ec", 100, time.Unix(1, 0))
	base := time.Now().Add(-2 * time.Hour).Truncate(time.Second)

	// Session 1: write 10 files (1000 bytes) with ordered ModTimes and close cleanly.
	cache1 := newDiskCache(dir, 2000)
	for i := range 10 {
		name := fmt.Sprintf("sec-%d.json", i)
		if err := cache1.WriteBytes(key, name, bytes.Repeat([]byte{byte('a' + i)}, 100)); err != nil {
			t.Fatalf("WriteBytes %s: %v", name, err)
		}
		ts := base.Add(time.Duration(i) * time.Minute)
		if err := os.Chtimes(cache1.entryPath(key, name), ts, ts); err != nil {
			t.Fatal(err)
		}
		info, err := os.Lstat(cache1.entryPath(key, name))
		if err != nil {
			t.Fatal(err)
		}
		cache1.recordTouch(key, name, info)
	}
	cache1.Close()

	// Session 2: restart with budget 750 (85% target = 637) and perform two steady-state evictions
	// without calling Close afterwards (simulating abnormal exit).
	cache2 := newDiskCache(dir, 750)
	cache2.Close() // disable background workers; ledger not loaded yet so no-op flush

	if rem := cache2.evictOnce(); rem != 600 {
		t.Fatalf("first steady-state eviction remaining = %d, want 600", rem)
	}
	if scans := cache2.ledger.fullScans.Load(); scans != 0 {
		t.Fatalf("expected 0 fullScans during steady-state eviction, got %d", scans)
	}
	if evicts := cache2.ledger.incrementalEvicts.Load(); evicts != 1 {
		t.Fatalf("expected incrementalEvicts == 1, got %d", evicts)
	}

	dirtyPath := filepath.Join(dir, ledgerDirtyFilename)
	st1, err := os.Lstat(dirtyPath)
	if err != nil {
		t.Fatalf("expected %s to exist after steady-state eviction: %v", ledgerDirtyFilename, err)
	}
	if perm := st1.Mode().Perm(); perm != 0600 {
		t.Fatalf("dirty marker perm = %04o, want 0600", perm)
	}

	// Add 2 newer files (total 800 > 750) and run a second steady-state eviction:
	// dirty marker must be reused in place without delete/recreate churn.
	for i := 10; i < 12; i++ {
		name := fmt.Sprintf("sec-%d.json", i)
		if err := cache2.WriteBytes(key, name, bytes.Repeat([]byte("n"), 100)); err != nil {
			t.Fatalf("WriteBytes %s: %v", name, err)
		}
	}
	if rem := cache2.evictOnce(); rem != 600 {
		t.Fatalf("second steady-state eviction remaining = %d, want 600", rem)
	}
	if scans := cache2.ledger.fullScans.Load(); scans != 0 {
		t.Fatalf("expected 0 fullScans after second eviction, got %d", scans)
	}
	st2, err := os.Lstat(dirtyPath)
	if err != nil {
		t.Fatalf("expected %s to remain present after second eviction: %v", ledgerDirtyFilename, err)
	}
	if !os.SameFile(st1, st2) || !st1.ModTime().Equal(st2.ModTime()) {
		t.Fatal("dirty marker was unexpectedly recreated across consecutive steady-state evictions")
	}

	// Simulate crash without Close(): release only cached root FD.
	cache2.rootMu.Lock()
	if cache2.root != nil {
		_ = cache2.root.Close()
		cache2.root = nil
	}
	cache2.rootMu.Unlock()

	// Session 3: restart must detect dirty marker, rebuild once, recover exact 600 bytes, and heal ledger.
	cache3 := newDiskCache(dir, 750)
	if rem := cache3.evictOnce(); rem != 600 {
		cache3.Close()
		t.Fatalf("post-crash restart remaining = %d, want 600", rem)
	}
	if scans := cache3.ledger.fullScans.Load(); scans != 1 {
		cache3.Close()
		t.Fatalf("expected 1 recovery fullScan after crash following steady-state eviction, got %d", scans)
	}
	if _, err := os.Lstat(dirtyPath); !os.IsNotExist(err) {
		cache3.Close()
		t.Fatalf("expected %s cleared after recovery heal, stat err=%v", ledgerDirtyFilename, err)
	}
	for i := range 6 {
		name := fmt.Sprintf("sec-%d.json", i)
		if _, ok := cache3.ReadBytes(key, name); ok {
			cache3.Close()
			t.Fatalf("expected evicted %s to be absent after recovery", name)
		}
	}
	for i := 6; i < 12; i++ {
		name := fmt.Sprintf("sec-%d.json", i)
		if _, ok := cache3.ReadBytes(key, name); !ok {
			cache3.Close()
			t.Fatalf("expected surviving %s to remain cached after recovery", name)
		}
	}
	cache3.Close()

	// Session 4: clean restart after heal achieves 0 fullScans and exact 600 bytes.
	cache4 := newDiskCache(dir, 750)
	defer cache4.Close()
	if rem := cache4.evictOnce(); rem != 600 {
		t.Fatalf("post-heal restart remaining = %d, want 600", rem)
	}
	if scans := cache4.ledger.fullScans.Load(); scans != 0 {
		t.Fatalf("expected 0 fullScans after healed restart, got %d", scans)
	}
}

func TestCacheLedgerMultiBatchEvictionAndConcurrentRaceSafety(t *testing.T) {
	t.Run("multi_batch_preserves_touched_and_replaced_with_single_dirty_mark", func(t *testing.T) {
		dir := t.TempDir()
		key := bookCacheKey("book-mb", "hash-mb", 100, time.Unix(1, 0))
		base := time.Now().Add(-2 * time.Hour).Truncate(time.Second)

		// Populate 6 files (600 bytes) with budget 450 (target 382 -> needs 3 evictions of 100B),
		// keeping live os.FileInfo in memory, then flush cleanly so diskDirty starts false.
		cache := newDiskCache(dir, 450)
		cache.Close()
		for i := range 6 {
			name := fmt.Sprintf("sec-%d.json", i)
			if err := cache.WriteBytes(key, name, bytes.Repeat([]byte{byte('A' + i)}, 100)); err != nil {
				t.Fatal(err)
			}
			ts := base.Add(time.Duration(i) * time.Minute)
			if err := os.Chtimes(cache.entryPath(key, name), ts, ts); err != nil {
				t.Fatal(err)
			}
			info, err := os.Lstat(cache.entryPath(key, name))
			if err != nil {
				t.Fatal(err)
			}
			cache.recordTouch(key, name, info)
		}
		cache.flushLedger()

		// Touch sec-0 and atomically replace sec-1 (same size + same mtime) so batch 1
		// cannot reach target and must loop into batch 2 under one beginDiskMutation span.
		path0 := cache.entryPath(key, "sec-0.json")
		info0, err := os.Lstat(path0)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(path0, info0.ModTime().Add(time.Hour), info0.ModTime().Add(time.Hour)); err != nil {
			t.Fatal(err)
		}

		path1 := cache.entryPath(key, "sec-1.json")
		info1, err := os.Lstat(path1)
		if err != nil {
			t.Fatal(err)
		}
		replaced := bytes.Repeat([]byte("R"), 100)
		tmp := filepath.Join(dir, key, ".tmp-mb-replace")
		if err := os.WriteFile(tmp, replaced, 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.Rename(tmp, path1); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(path1, info1.ModTime(), info1.ModTime()); err != nil {
			t.Fatal(err)
		}

		scansBefore := cache.ledger.fullScans.Load()
		rem := cache.evictOnce()
		if rem != 300 {
			t.Fatalf("multi-batch remaining = %d, want 300", rem)
		}
		if scansAfter := cache.ledger.fullScans.Load(); scansAfter != scansBefore {
			t.Fatalf("unexpected fullScan during multi-batch eviction: before=%d after=%d", scansBefore, scansAfter)
		}
		// sec-0 (touched), sec-1 (replaced), and sec-5 (newest) must survive; sec-2,3,4 evicted.
		if got, ok := cache.ReadBytes(key, "sec-0.json"); !ok || !bytes.Equal(got, bytes.Repeat([]byte("A"), 100)) {
			t.Fatalf("touched sec-0.json not preserved: ok=%v len=%d", ok, len(got))
		}
		if got, ok := cache.ReadBytes(key, "sec-1.json"); !ok || !bytes.Equal(got, replaced) {
			t.Fatalf("replaced sec-1.json not preserved: ok=%v got=%q", ok, got)
		}
		if _, ok := cache.ReadBytes(key, "sec-5.json"); !ok {
			t.Fatal("expected newest sec-5.json to survive")
		}
		for _, evictedName := range []string{"sec-2.json", "sec-3.json", "sec-4.json"} {
			if _, ok := cache.ReadBytes(key, evictedName); ok {
				t.Fatalf("expected %s to be evicted in second batch", evictedName)
			}
		}

		cache.Close()
		cache3 := newDiskCache(dir, 450)
		defer cache3.Close()
		if rem3 := cache3.evictOnce(); rem3 != 300 {
			t.Fatalf("post-Close restart remaining = %d, want 300", rem3)
		}
		if scans := cache3.ledger.fullScans.Load(); scans != 0 {
			t.Fatalf("expected 0 fullScans after clean Close, got %d", scans)
		}
	})

	t.Run("concurrent_evict_write_persist_and_crash_recovery", func(t *testing.T) {
		dir := t.TempDir()
		const maxBudget int64 = 32 * 1024
		cache := newDiskCache(dir, maxBudget)
		cache.Close() // deterministic workers controlled by test goroutines

		keyA := bookCacheKey("book-race-a", "hash-ra", 10, time.Unix(1, 0))
		keyB := bookCacheKey("book-race-b", "hash-rb", 10, time.Unix(2, 0))
		payload := bytes.Repeat([]byte("p"), 512)

		// Seed initial files.
		for i := range 80 {
			k := keyA
			if i%2 == 1 {
				k = keyB
			}
			if err := cache.WriteBytes(k, fmt.Sprintf("sec-%d.json", i), payload); err != nil {
				t.Fatal(err)
			}
		}

		stop := make(chan struct{})
		var auxWG sync.WaitGroup
		auxWG.Add(2)
		go func() {
			defer auxWG.Done()
			for {
				select {
				case <-stop:
					return
				default:
					cache.evictOnce()
					runtime.Gosched()
				}
			}
		}()
		go func() {
			defer auxWG.Done()
			for {
				select {
				case <-stop:
					return
				default:
					_ = cache.persistLedger(true)
					runtime.Gosched()
				}
			}
		}()

		var writeWG sync.WaitGroup
		for w := range 4 {
			writeWG.Add(1)
			go func(worker int) {
				defer writeWG.Done()
				k := keyA
				if worker%2 == 1 {
					k = keyB
				}
				for i := range 40 {
					name := fmt.Sprintf("sec-%d.json", 100+worker*50+i)
					if err := cache.WriteBytes(k, name, payload); err != nil {
						t.Errorf("WriteBytes %s: %v", name, err)
					}
					_, _ = cache.ReadBytes(k, name)
				}
			}(w)
		}
		writeWG.Wait()
		close(stop)
		auxWG.Wait()

		// Simulate crash without final Close().
		cache.rootMu.Lock()
		if cache.root != nil {
			_ = cache.root.Close()
			cache.root = nil
		}
		cache.rootMu.Unlock()

		// Measure exact ground-truth bytes on disk independently.
		var diskBytes int64
		for _, k := range []string{keyA, keyB} {
			entries, err := os.ReadDir(filepath.Join(dir, k))
			if os.IsNotExist(err) {
				continue
			}
			if err != nil {
				t.Fatal(err)
			}
			for _, ent := range entries {
				if !cacheFilePattern.MatchString(ent.Name()) {
					continue
				}
				info, err := ent.Info()
				if err != nil {
					t.Fatal(err)
				}
				diskBytes += info.Size()
			}
		}

		// Restart with large budget so evictOnce only loads/recovers and reports exact total.
		restarted := newDiskCache(dir, 64*1024*1024)
		defer restarted.Close()
		if got := restarted.evictOnce(); got != diskBytes {
			t.Fatalf("post-race crash recovery total = %d, want exact disk bytes %d (fullScans=%d)",
				got, diskBytes, restarted.ledger.fullScans.Load())
		}
	})
}

func TestCacheLedgerRebuildAndOverBudgetEvictionHealsOnce(t *testing.T) {
	dir := t.TempDir()
	key := bookCacheKey("book-heal", "hash-heal", 100, time.Unix(1, 0))
	base := time.Now().Add(-2 * time.Hour).Truncate(time.Second)

	// Populate 5 files (500 bytes) with clean ledger, then create dirty marker to force recovery rebuild.
	cache1 := newDiskCache(dir, 1000)
	for i := range 5 {
		name := fmt.Sprintf("sec-%d.json", i)
		if err := cache1.WriteBytes(key, name, bytes.Repeat([]byte{byte('a' + i)}, 100)); err != nil {
			t.Fatal(err)
		}
		ts := base.Add(time.Duration(i) * time.Minute)
		if err := os.Chtimes(cache1.entryPath(key, name), ts, ts); err != nil {
			t.Fatal(err)
		}
		info, err := os.Lstat(cache1.entryPath(key, name))
		if err != nil {
			t.Fatal(err)
		}
		cache1.recordTouch(key, name, info)
	}
	cache1.Close()

	dirtyPath := filepath.Join(dir, ledgerDirtyFilename)
	if err := os.WriteFile(dirtyPath, nil, 0600); err != nil {
		t.Fatal(err)
	}

	// Restart with budget 350 (target 297 -> evicts sec-0, sec-1, sec-2 leaving 200 bytes).
	// Do NOT call cache2.Close() after evictOnce: post-rebuild healing must leave a clean ledger.
	cache2 := newDiskCache(dir, 350)
	cache2.Close()
	if rem := cache2.evictOnce(); rem != 200 {
		t.Fatalf("rebuild+evict remaining = %d, want 200", rem)
	}
	if scans := cache2.ledger.fullScans.Load(); scans != 1 {
		t.Fatalf("expected 1 fullScan during dirty rebuild, got %d", scans)
	}
	if _, err := os.Lstat(dirtyPath); !os.IsNotExist(err) {
		t.Fatalf("expected %s cleared after rebuild+evict heal, stat err=%v", ledgerDirtyFilename, err)
	}

	cache3 := newDiskCache(dir, 350)
	defer cache3.Close()
	if rem := cache3.evictOnce(); rem != 200 {
		t.Fatalf("post-heal restart remaining = %d, want 200", rem)
	}
	if scans := cache3.ledger.fullScans.Load(); scans != 0 {
		t.Fatalf("expected 0 fullScans after rebuild+evict heal, got %d", scans)
	}
}

func TestCacheLedgerDirtyMarkerFailureAbortsEvictionAndRetriesSync(t *testing.T) {
	seedCleanCache := func(t *testing.T, dir, key string) {
		t.Helper()
		base := time.Now().Add(-2 * time.Hour).Truncate(time.Second)
		seed := newDiskCache(dir, 1000)
		for i := range 4 {
			name := fmt.Sprintf("sec-%d.json", i)
			if err := seed.WriteBytes(key, name, bytes.Repeat([]byte{byte('a' + i)}, 100)); err != nil {
				t.Fatalf("seed WriteBytes %s: %v", name, err)
			}
			ts := base.Add(time.Duration(i) * time.Minute)
			if err := os.Chtimes(seed.entryPath(key, name), ts, ts); err != nil {
				t.Fatal(err)
			}
			info, err := os.Lstat(seed.entryPath(key, name))
			if err != nil {
				t.Fatal(err)
			}
			seed.recordTouch(key, name, info)
		}
		seed.Close()
	}

	assertAllPresent := func(t *testing.T, dir, key string) {
		t.Helper()
		for i := range 4 {
			path := filepath.Join(dir, key, fmt.Sprintf("sec-%d.json", i))
			if _, err := os.Lstat(path); err != nil {
				t.Fatalf("expected %s to remain untouched after failed dirty mark: %v", path, err)
			}
		}
	}

	t.Run("open_failure_readonly_root_aborts_eviction", func(t *testing.T) {
		if os.Geteuid() == 0 {
			t.Skip("root bypasses directory permission checks")
		}
		dir := t.TempDir()
		key := bookCacheKey("book-ro-root", "hash-ror", 100, time.Unix(1, 0))
		seedCleanCache(t, dir, key)

		// Lock only the cache root directory while keeping the book subdir writable:
		// eviction must abort instead of deleting files without a durable dirty marker.
		if err := os.Chmod(dir, 0500); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(dir, 0700) })

		cache := newDiskCache(dir, 250)
		cache.Close()
		if rem := cache.evictOnce(); rem != 400 {
			t.Fatalf("evictOnce with read-only root = %d, want 400 (aborted)", rem)
		}
		if evicts := cache.ledger.incrementalEvicts.Load(); evicts != 0 {
			t.Fatalf("expected 0 incrementalEvicts on marker creation failure, got %d", evicts)
		}
		assertAllPresent(t, dir, key)

		// Restore write permission and verify eviction succeeds normally.
		if err := os.Chmod(dir, 0700); err != nil {
			t.Fatal(err)
		}
		if rem := cache.evictOnce(); rem != 200 {
			t.Fatalf("evictOnce after restoring root perm = %d, want 200", rem)
		}
		if evicts := cache.ledger.incrementalEvicts.Load(); evicts != 1 {
			t.Fatalf("expected 1 incrementalEvict after recovery, got %d", evicts)
		}
		cache.Close()
	})

	t.Run("sync_failure_aborts_cleans_new_marker_and_retries_leftover_empty_marker", func(t *testing.T) {
		dir := t.TempDir()
		key := bookCacheKey("book-sync-fail", "hash-sf", 100, time.Unix(2, 0))
		seedCleanCache(t, dir, key)
		dirtyPath := filepath.Join(dir, ledgerDirtyFilename)

		cache := newDiskCache(dir, 250)
		cache.Close()

		syncCalls := 0
		failSync := true
		cache.ledger.syncDirtyFile = func(f *os.File) error {
			syncCalls++
			if failSync {
				return errors.New("injected dirty marker sync failure")
			}
			return f.Sync()
		}

		// 1. Sync failure on newly created marker must abort eviction and clean up the unsynced file.
		if rem := cache.evictOnce(); rem != 400 {
			t.Fatalf("first evictOnce with sync failure = %d, want 400", rem)
		}
		if syncCalls != 1 {
			t.Fatalf("expected 1 sync attempt, got %d", syncCalls)
		}
		if evicts := cache.ledger.incrementalEvicts.Load(); evicts != 0 {
			t.Fatalf("expected 0 incrementalEvicts after sync failure, got %d", evicts)
		}
		if _, err := os.Lstat(dirtyPath); !os.IsNotExist(err) {
			t.Fatalf("expected unsynced newly-created %s to be removed, stat err=%v", ledgerDirtyFilename, err)
		}
		assertAllPresent(t, dir, key)

		// 2. Simulate an unsynced empty marker left behind (e.g. Remove also failed):
		// retry must re-Sync the existing file rather than trusting Lstat, and still abort on error.
		if err := os.WriteFile(dirtyPath, nil, 0600); err != nil {
			t.Fatal(err)
		}
		if rem := cache.evictOnce(); rem != 400 {
			t.Fatalf("retry evictOnce with leftover unsynced marker = %d, want 400", rem)
		}
		if syncCalls != 2 {
			t.Fatalf("expected leftover empty marker to retry Sync (calls=%d, want 2)", syncCalls)
		}
		if evicts := cache.ledger.incrementalEvicts.Load(); evicts != 0 {
			t.Fatalf("expected 0 incrementalEvicts while leftover marker Sync fails, got %d", evicts)
		}
		if _, err := os.Lstat(dirtyPath); err != nil {
			t.Fatalf("expected pre-existing %s to remain on disk when Sync fails: %v", ledgerDirtyFilename, err)
		}
		assertAllPresent(t, dir, key)

		// 3. Once Sync recovers, retry succeeds on the existing marker and evicts oldest entries.
		failSync = false
		if rem := cache.evictOnce(); rem != 200 {
			t.Fatalf("evictOnce after Sync recovery = %d, want 200", rem)
		}
		if syncCalls != 3 {
			t.Fatalf("expected 3 total sync calls after recovery, got %d", syncCalls)
		}
		if evicts := cache.ledger.incrementalEvicts.Load(); evicts != 1 {
			t.Fatalf("expected 1 incrementalEvict after Sync recovery, got %d", evicts)
		}

		// Simulate crash without Close(): synced dirty marker must trigger accurate recovery.
		cache.rootMu.Lock()
		if cache.root != nil {
			_ = cache.root.Close()
			cache.root = nil
		}
		cache.rootMu.Unlock()

		restarted := newDiskCache(dir, 250)
		defer restarted.Close()
		if rem := restarted.evictOnce(); rem != 200 {
			t.Fatalf("post-crash recovery remaining = %d, want 200", rem)
		}
		if scans := restarted.ledger.fullScans.Load(); scans != 1 {
			t.Fatalf("expected 1 recovery fullScan after crash, got %d", scans)
		}
	})
}

func TestCacheLedgerBurstPacingCrashRecoveryAndConcurrentMarkPersisted(t *testing.T) {
	t.Run("burst_pacing_keeps_dirty_marker_recovers_on_crash_and_persists_after_interval", func(t *testing.T) {
		dir := t.TempDir()
		key := bookCacheKey("book-burst", "hash-burst", 100, time.Unix(1, 0))
		dirtyPath := filepath.Join(dir, ledgerDirtyFilename)

		var nowMu sync.Mutex
		now := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
		getNow := func() time.Time {
			nowMu.Lock()
			defer nowMu.Unlock()
			return now
		}
		advance := func(d time.Duration) {
			nowMu.Lock()
			now = now.Add(d)
			nowMu.Unlock()
		}

		cache1 := newDiskCache(dir, 64*1024*1024)
		cache1.Close() // deterministic without background eviction worker
		cache1.ledger.nowFunc = getNow
		cache1.ledger.persistMinInterval = 5 * time.Second

		var dirtySyncs atomic.Int64
		cache1.ledger.syncDirtyFile = func(f *os.File) error {
			dirtySyncs.Add(1)
			return f.Sync()
		}

		// 1. First ledgerPersistDirtyOps (64) writes persist once and clear cache-ledger.dirty.
		payload := bytes.Repeat([]byte("p"), 64)
		for i := range ledgerPersistDirtyOps {
			if err := cache1.WriteBytes(key, fmt.Sprintf("sec-%d.json", i), payload); err != nil {
				t.Fatalf("WriteBytes %d: %v", i, err)
			}
		}
		if got := dirtySyncs.Load(); got != 1 {
			t.Fatalf("dirty marker syncs after first 64 writes = %d, want 1", got)
		}
		if _, err := os.Lstat(dirtyPath); !os.IsNotExist(err) {
			t.Fatalf("expected dirty marker cleared at first threshold checkpoint, stat err=%v", err)
		}
		cache1.ledger.mu.Lock()
		firstPersistAt := cache1.ledger.lastPersistAt
		cache1.ledger.mu.Unlock()
		if !firstPersistAt.Equal(getNow()) {
			t.Fatalf("lastPersistAt = %v, want %v", firstPersistAt, getNow())
		}

		// 2. Burst 128 more writes within 100ms (< persistMinInterval):
		// dirty marker is synced once on write #65 and reused for the rest of the burst;
		// no redundant periodic ledger persists run during the burst.
		advance(100 * time.Millisecond)
		const burstWrites = 2 * ledgerPersistDirtyOps
		for i := ledgerPersistDirtyOps; i < ledgerPersistDirtyOps+burstWrites; i++ {
			if err := cache1.WriteBytes(key, fmt.Sprintf("sec-%d.json", i), payload); err != nil {
				t.Fatalf("WriteBytes %d: %v", i, err)
			}
		}
		if got := dirtySyncs.Load(); got != 2 {
			t.Fatalf("dirty marker syncs after burst = %d, want 2 (1 initial + 1 post-checkpoint)", got)
		}
		if _, err := os.Lstat(dirtyPath); err != nil {
			t.Fatalf("expected dirty marker present during paced burst: %v", err)
		}
		cache1.ledger.mu.Lock()
		stillSamePersistAt := cache1.ledger.lastPersistAt.Equal(firstPersistAt)
		dirtyOpsAfterBurst := cache1.ledger.dirtyOps
		cache1.ledger.mu.Unlock()
		if !stillSamePersistAt {
			t.Fatal("unexpected periodic persist inside persistMinInterval burst")
		}
		if dirtyOpsAfterBurst != burstWrites {
			t.Fatalf("dirtyOps after burst = %d, want %d", dirtyOpsAfterBurst, burstWrites)
		}

		// 3. Simulate crash without Close(): restart MUST detect dirty marker and recover all 192 files.
		cache1.rootMu.Lock()
		if cache1.root != nil {
			_ = cache1.root.Close()
			cache1.root = nil
		}
		cache1.rootMu.Unlock()

		wantBurstBytes := int64((ledgerPersistDirtyOps + burstWrites) * len(payload))
		cache2 := newDiskCache(dir, 64*1024*1024)
		cache2.Close()
		cache2.ledger.nowFunc = getNow
		cache2.ledger.persistMinInterval = 5 * time.Second
		if rem := cache2.evictOnce(); rem != wantBurstBytes {
			t.Fatalf("post-crash recovery total = %d, want %d", rem, wantBurstBytes)
		}
		if scans := cache2.ledger.fullScans.Load(); scans != 1 {
			t.Fatalf("expected 1 recovery fullScan after burst crash, got %d", scans)
		}
		if _, err := os.Lstat(dirtyPath); !os.IsNotExist(err) {
			t.Fatalf("expected dirty marker cleared after recovery heal, stat err=%v", err)
		}

		// 4. Once persistMinInterval elapses, the next batch reaching ledgerPersistDirtyOps persists again.
		advance(6 * time.Second)
		const startIdx = ledgerPersistDirtyOps + burstWrites
		for i := range ledgerPersistDirtyOps {
			if err := cache2.WriteBytes(key, fmt.Sprintf("sec-%d.json", startIdx+i), payload); err != nil {
				t.Fatalf("post-interval WriteBytes %d: %v", i, err)
			}
		}
		if _, err := os.Lstat(dirtyPath); !os.IsNotExist(err) {
			t.Fatalf("expected dirty marker cleared after post-interval checkpoint, stat err=%v", err)
		}
		cache3 := newDiskCache(dir, 64*1024*1024)
		defer cache3.Close()
		wantFinalBytes := int64((startIdx + ledgerPersistDirtyOps) * len(payload))
		if rem := cache3.evictOnce(); rem != wantFinalBytes {
			t.Fatalf("post-interval restart total = %d, want %d", rem, wantFinalBytes)
		}
		if scans := cache3.ledger.fullScans.Load(); scans != 0 {
			t.Fatalf("expected 0 fullScans after post-interval checkpoint, got %d", scans)
		}
	})

	t.Run("markPersisted_subtracts_persisted_ops_under_concurrent_writes", func(t *testing.T) {
		ledger := newDiskCacheLedger()
		ledger.loadFromSnapshots(nil)
		key := bookCacheKey("book-mp", "hash-mp", 10, time.Unix(1, 0))
		ts := time.Unix(100, 0)

		for i := range ledgerPersistDirtyOps {
			ledger.recordUpsert(key, fmt.Sprintf("sec-%d.json", i), 64, ts, nil)
		}
		_, ver, persistedOps, ok := ledger.encodeForPersist(false)
		if !ok || persistedOps != ledgerPersistDirtyOps {
			t.Fatalf("encodeForPersist: ok=%v persistedOps=%d want %d", ok, persistedOps, ledgerPersistDirtyOps)
		}

		// Simulate 3 concurrent writes landing before markPersisted runs.
		for i := range 3 {
			ledger.recordUpsert(key, fmt.Sprintf("sec-%d.json", ledgerPersistDirtyOps+i), 64, ts, nil)
		}
		ledger.markPersisted(ver, persistedOps)

		ledger.mu.Lock()
		dirty := ledger.dirty
		dirtyOps := ledger.dirtyOps
		ledger.mu.Unlock()
		if !dirty {
			t.Fatal("expected ledger to remain dirty when newer writes landed during persist")
		}
		if dirtyOps != 3 {
			t.Fatalf("dirtyOps after concurrent markPersisted = %d, want 3", dirtyOps)
		}
		// Must not immediately trigger another periodic persist for just 3 ops.
		if _, _, _, should := ledger.encodeForPersist(false); should {
			t.Fatal("unexpected immediate re-persist for 3 remaining dirty ops")
		}
	})

	t.Run("write_bytes_tmp_stat_matches_disk_and_supports_eviction", func(t *testing.T) {
		dir := t.TempDir()
		key := bookCacheKey("book-stat", "hash-stat", 100, time.Unix(1, 0))
		cache := newDiskCache(dir, 300)
		cache.Close()

		for i := range 4 {
			name := fmt.Sprintf("sec-%d.json", i)
			if err := cache.WriteBytes(key, name, bytes.Repeat([]byte{byte('a' + i)}, 100)); err != nil {
				t.Fatalf("WriteBytes %s: %v", name, err)
			}
			diskInfo, err := os.Lstat(cache.entryPath(key, name))
			if err != nil {
				t.Fatal(err)
			}
			cache.ledger.mu.Lock()
			elem := cache.ledger.entries[ledgerEntryKey{bookKey: key, filename: name}]
			if elem == nil {
				cache.ledger.mu.Unlock()
				t.Fatalf("missing ledger entry for %s", name)
			}
			entry := elem.Value.(*ledgerEntry)
			entryInfo := entry.info
			entrySize := entry.size
			entryMod := entry.modTime
			cache.ledger.mu.Unlock()
			if entryInfo == nil || !os.SameFile(entryInfo, diskInfo) ||
				entrySize != diskInfo.Size() || !entryMod.Equal(diskInfo.ModTime()) {
				t.Fatalf("tmp.Stat mismatch for %s: entry=(size=%d mod=%v) disk=(size=%d mod=%v)",
					name, entrySize, entryMod, diskInfo.Size(), diskInfo.ModTime())
			}
		}
		// 400 bytes > 300 maxBytes (target 255): incremental eviction must evict 2 entries -> 200 bytes.
		if rem := cache.evictOnce(); rem != 200 {
			t.Fatalf("evictOnce remaining = %d, want 200", rem)
		}
	})

	t.Run("parseCacheBookKey_fast_path_matches_regex", func(t *testing.T) {
		hash32 := strings.Repeat("a1", 16)
		cases := []struct {
			key    string
			wantID string
			wantOK bool
		}{
			{"book-001." + cacheSchemaVersion + "." + hash32, "book-001", true},
			{"book_2.v6." + hash32, "book_2", true},
			{"~" + hash32 + "." + cacheSchemaVersion + "." + hash32, "~" + hash32, true},
			{"legacy-id.v5." + hash32[:16], "legacy-id", true},
			{"", "", false},
			{"BADUPPER." + cacheSchemaVersion + "." + hash32, "", false},
			{"book-1." + cacheSchemaVersion + "." + hash32[:31], "", false},
			{"book-1.v9." + hash32, "", false},
			{"~short." + cacheSchemaVersion + "." + hash32, "", false},
			{strings.Repeat("a", 101) + "." + cacheSchemaVersion + "." + hash32, "", false},
		}
		for _, tc := range cases {
			gotID, gotOK := parseCacheBookKey(tc.key)
			if gotID != tc.wantID || gotOK != tc.wantOK {
				t.Errorf("parseCacheBookKey(%q) = (%q, %v), want (%q, %v)",
					tc.key, gotID, gotOK, tc.wantID, tc.wantOK)
			}
		}
	})
}

// evictFullScanLegacy replicates the pre-ledger full-directory walk + sort.Slice eviction
// for apples-to-apples benchmarking against evictIncremental.
func (c *diskCache) evictFullScanLegacy() int64 {
	if !c.enabled() || c.maxBytes <= 0 {
		return 0
	}
	root, err := c.openRoot(false)
	if err != nil {
		return 0
	}
	defer root.Close()
	var files []cachedFileEntry
	var totalBytes int64
	_ = walkCache(root, "", func(_ *os.Root, entry cachedFileEntry) error {
		files = append(files, entry)
		totalBytes += min(entry.info.Size(), math.MaxInt64-totalBytes)
		return nil
	})
	if totalBytes <= c.maxBytes {
		return totalBytes
	}
	targetBytes := evictionTargetBytes(c.maxBytes)
	sort.Slice(files, func(left, right int) bool {
		return files[left].info.ModTime().Before(files[right].info.ModTime())
	})
	selected := make(map[string][]cachedFileEntry)
	for _, entry := range files {
		if totalBytes <= targetBytes {
			break
		}
		selected[entry.key] = append(selected[entry.key], entry)
		totalBytes -= entry.info.Size()
	}
	for key, entries := range selected {
		dir, err := openCacheDir(root, key)
		if err != nil {
			for _, entry := range entries {
				totalBytes += entry.info.Size()
			}
			continue
		}
		for _, entry := range entries {
			if !entry.evictFromDir(dir) {
				totalBytes += entry.info.Size()
			}
		}
		_ = dir.Close()
		_ = root.Remove(key)
	}
	_ = telemetry.RecordRenderEviction
	return totalBytes
}

func BenchmarkDiskCacheEvictionIncrementalVsFullScan(b *testing.B) {
	const (
		numBooks      = 20
		filesPerBook  = 100 // 2,000 files total
		fileSize      = 512
		totalFiles    = numBooks * filesPerBook
		maxCacheBytes = int64(totalFiles-10) * fileSize // triggers eviction down to 85% (~309 files evicted)
	)
	payload := bytes.Repeat([]byte("x"), fileSize)
	keys := make([]string, numBooks)
	for i := range numBooks {
		keys[i] = bookCacheKey(fmt.Sprintf("bench-book-%02d", i), fmt.Sprintf("hash-%02d", i), 100, time.Unix(int64(i+1), 0))
	}

	populate := func(b *testing.B, dir string) (*diskCache, int64) {
		b.Helper()
		base := time.Now().Add(-24 * time.Hour).Truncate(time.Second)
		seq := 0
		for _, key := range keys {
			if err := os.MkdirAll(filepath.Join(dir, key), 0700); err != nil {
				b.Fatal(err)
			}
			for j := range filesPerBook {
				path := filepath.Join(dir, key, fmt.Sprintf("sec-%d.json", j))
				if err := os.WriteFile(path, payload, 0600); err != nil {
					b.Fatal(err)
				}
				ts := base.Add(time.Duration(seq) * time.Second)
				if err := os.Chtimes(path, ts, ts); err != nil {
					b.Fatal(err)
				}
				seq++
			}
		}
		// Build ledger once and restart so benchmark measures steady-state post-restart eviction.
		seed := newDiskCache(dir, int64(totalFiles+10)*fileSize)
		seed.evictOnce()
		seed.Close()

		c := newDiskCache(dir, maxCacheBytes)
		c.Close()
		if !c.ensureLedgerLoaded() {
			b.Fatal("failed to load seeded ledger")
		}
		return c, base.Unix()
	}

	refillEvicted := func(b *testing.B, c *diskCache, dir string, oldestTime time.Time, count int, updateLedger bool) {
		b.Helper()
		for i := count - 1; i >= 0; i-- {
			key := keys[i/filesPerBook]
			name := fmt.Sprintf("sec-%d.json", i%filesPerBook)
			bookDir := filepath.Join(dir, key)
			if err := os.MkdirAll(bookDir, 0700); err != nil {
				b.Fatal(err)
			}
			path := filepath.Join(bookDir, name)
			if err := os.WriteFile(path, payload, 0600); err != nil {
				b.Fatal(err)
			}
			ts := oldestTime.Add(time.Duration(i) * time.Second)
			if err := os.Chtimes(path, ts, ts); err != nil {
				b.Fatal(err)
			}
			if updateLedger {
				info, err := os.Lstat(path)
				if err != nil {
					b.Fatal(err)
				}
				bookID, _ := parseCacheBookKey(key)
				c.ledger.mu.Lock()
				// Insert at the LRU tail (Back) matching its old ModTime.
				k := ledgerEntryKey{bookKey: key, filename: name}
				if existing, ok := c.ledger.entries[k]; ok {
					c.ledger.removeElemLocked(existing)
				}
				entry := &ledgerEntry{
					key:     k,
					bookID:  bookID,
					size:    info.Size(),
					modTime: info.ModTime(),
					info:    info,
					gen:     1,
				}
				elem := c.ledger.lru.PushBack(entry)
				c.ledger.entries[k] = elem
				files := c.ledger.byBook[key]
				if files == nil {
					files = make(map[string]*list.Element)
					c.ledger.byBook[key] = files
				}
				files[name] = elem
				keySet := c.ledger.byBookID[bookID]
				if keySet == nil {
					keySet = make(map[string]struct{})
					c.ledger.byBookID[bookID] = keySet
				}
				keySet[key] = struct{}{}
				c.ledger.totalBytes = addClampedInt64(c.ledger.totalBytes, info.Size())
				c.ledger.mu.Unlock()
			}
		}
	}

	evictCount := totalFiles - int(evictionTargetBytes(maxCacheBytes)/fileSize)

	b.Run("Evict_2000Files_IncrementalLedger", func(b *testing.B) {
		dir := b.TempDir()
		c, baseUnix := populate(b, dir)
		oldest := time.Unix(baseUnix, 0)
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			if i > 0 {
				b.StopTimer()
				refillEvicted(b, c, dir, oldest, evictCount, true)
				b.StartTimer()
			}
			rem := c.evictOnce()
			if rem > evictionTargetBytes(maxCacheBytes) {
				b.Fatalf("remaining %d > target %d", rem, evictionTargetBytes(maxCacheBytes))
			}
		}
		b.StopTimer()
		if scans := c.ledger.fullScans.Load(); scans != 0 {
			b.Fatalf("expected 0 fullScans in IncrementalLedger benchmark, got %d", scans)
		}
		b.ReportMetric(float64(c.ledger.fullScans.Load())/float64(b.N), "full_scans/op")
	})

	b.Run("Evict_2000Files_FullScanWalkAndSort", func(b *testing.B) {
		dir := b.TempDir()
		c, baseUnix := populate(b, dir)
		oldest := time.Unix(baseUnix, 0)
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			if i > 0 {
				b.StopTimer()
				refillEvicted(b, c, dir, oldest, evictCount, false)
				b.StartTimer()
			}
			rem := c.evictFullScanLegacy()
			if rem > evictionTargetBytes(maxCacheBytes) {
				b.Fatalf("remaining %d > target %d", rem, evictionTargetBytes(maxCacheBytes))
			}
		}
		b.StopTimer()
		b.ReportMetric(1, "full_scans/op")
	})

	// Restart recovery (cold process loading cache-ledger.bin vs walking 2,000 files).
	restartDir := b.TempDir()
	_, _ = populate(b, restartDir)
	underBudget := int64(totalFiles+100) * fileSize

	b.Run("RestartLoad_2000Files_Ledger", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			c := newDiskCache(restartDir, underBudget)
			rem := c.evictOnce()
			if rem != int64(totalFiles)*fileSize || c.ledger.fullScans.Load() != 0 {
				b.Fatalf("unexpected restart load: rem=%d scans=%d", rem, c.ledger.fullScans.Load())
			}
			c.Close()
		}
		b.ReportMetric(0, "full_scans/op")
	})

	b.Run("RestartLoad_2000Files_FullScan", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			c := newDiskCache(restartDir, underBudget)
			rem := c.evictFullScanLegacy()
			if rem != int64(totalFiles)*fileSize {
				b.Fatalf("unexpected full scan total: rem=%d", rem)
			}
			c.Close()
		}
		b.ReportMetric(1, "full_scans/op")
	})

	b.Run("UnderBudgetCheck_2000Files_Ledger", func(b *testing.B) {
		c := newDiskCache(restartDir, underBudget)
		defer c.Close()
		if rem := c.evictOnce(); rem != int64(totalFiles)*fileSize {
			b.Fatalf("preload failed: rem=%d", rem)
		}
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			if rem := c.evictOnce(); rem != int64(totalFiles)*fileSize {
				b.Fatalf("unexpected rem=%d", rem)
			}
		}
		b.ReportMetric(0, "full_scans/op")
	})

	b.Run("UnderBudgetCheck_2000Files_FullScan", func(b *testing.B) {
		c := newDiskCache(restartDir, underBudget)
		defer c.Close()
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			if rem := c.evictFullScanLegacy(); rem != int64(totalFiles)*fileSize {
				b.Fatalf("unexpected rem=%d", rem)
			}
		}
		b.ReportMetric(1, "full_scans/op")
	})

	// Small-k eviction: 2,000 files where the oldest 16 entries are 64 KiB PDF/CBZ pages
	// and the remaining 1,984 entries are 512 B sections; evicting to 85% removes only k=6 files.
	const (
		largeCount    = 16
		largeFileSize = 64 * 1024
		smallKTotal   = int64(largeCount)*largeFileSize + int64(totalFiles-largeCount)*fileSize
		smallKMax     = smallKTotal - 1024
		smallKTarget  = smallKMax/100*85 + smallKMax%100*85/100
		smallKEvictN  = int((smallKTotal - smallKTarget + largeFileSize - 1) / largeFileSize)
	)
	largePayload := bytes.Repeat([]byte("L"), largeFileSize)
	populateSmallK := func(b *testing.B, dir string) (*diskCache, time.Time) {
		b.Helper()
		base := time.Now().Add(-24 * time.Hour).Truncate(time.Second)
		seq := 0
		for _, key := range keys {
			if err := os.MkdirAll(filepath.Join(dir, key), 0700); err != nil {
				b.Fatal(err)
			}
			for j := range filesPerBook {
				path := filepath.Join(dir, key, fmt.Sprintf("sec-%d.json", j))
				data := payload
				if seq < largeCount {
					data = largePayload
				}
				if err := os.WriteFile(path, data, 0600); err != nil {
					b.Fatal(err)
				}
				ts := base.Add(time.Duration(seq) * time.Second)
				if err := os.Chtimes(path, ts, ts); err != nil {
					b.Fatal(err)
				}
				seq++
			}
		}
		seed := newDiskCache(dir, smallKTotal+largeFileSize)
		seed.evictOnce()
		seed.Close()

		c := newDiskCache(dir, smallKMax)
		c.Close()
		if !c.ensureLedgerLoaded() {
			b.Fatal("failed to load small-k ledger")
		}
		return c, base
	}
	refillSmallK := func(b *testing.B, c *diskCache, dir string, oldestTime time.Time, updateLedger bool) {
		b.Helper()
		key := keys[0]
		bookDir := filepath.Join(dir, key)
		if err := os.MkdirAll(bookDir, 0700); err != nil {
			b.Fatal(err)
		}
		for i := smallKEvictN - 1; i >= 0; i-- {
			name := fmt.Sprintf("sec-%d.json", i)
			path := filepath.Join(bookDir, name)
			if err := os.WriteFile(path, largePayload, 0600); err != nil {
				b.Fatal(err)
			}
			ts := oldestTime.Add(time.Duration(i) * time.Second)
			if err := os.Chtimes(path, ts, ts); err != nil {
				b.Fatal(err)
			}
			if updateLedger {
				info, err := os.Lstat(path)
				if err != nil {
					b.Fatal(err)
				}
				bookID, _ := parseCacheBookKey(key)
				c.ledger.mu.Lock()
				k := ledgerEntryKey{bookKey: key, filename: name}
				if existing, ok := c.ledger.entries[k]; ok {
					c.ledger.removeElemLocked(existing)
				}
				entry := &ledgerEntry{
					key:     k,
					bookID:  bookID,
					size:    info.Size(),
					modTime: info.ModTime(),
					info:    info,
					gen:     1,
				}
				elem := c.ledger.lru.PushBack(entry)
				c.ledger.entries[k] = elem
				files := c.ledger.byBook[key]
				if files == nil {
					files = make(map[string]*list.Element)
					c.ledger.byBook[key] = files
				}
				files[name] = elem
				keySet := c.ledger.byBookID[bookID]
				if keySet == nil {
					keySet = make(map[string]struct{})
					c.ledger.byBookID[bookID] = keySet
				}
				keySet[key] = struct{}{}
				c.ledger.totalBytes = addClampedInt64(c.ledger.totalBytes, info.Size())
				c.ledger.mu.Unlock()
			}
		}
	}

	b.Run("EvictSmallK_2000Files_IncrementalLedger", func(b *testing.B) {
		dir := b.TempDir()
		c, oldest := populateSmallK(b, dir)
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			if i > 0 {
				b.StopTimer()
				refillSmallK(b, c, dir, oldest, true)
				b.StartTimer()
			}
			rem := c.evictOnce()
			if rem > smallKTarget {
				b.Fatalf("remaining %d > target %d", rem, smallKTarget)
			}
		}
		b.StopTimer()
		if scans := c.ledger.fullScans.Load(); scans != 0 {
			b.Fatalf("expected 0 fullScans, got %d", scans)
		}
		b.ReportMetric(0, "full_scans/op")
	})

	b.Run("EvictSmallK_2000Files_FullScanWalkAndSort", func(b *testing.B) {
		dir := b.TempDir()
		c, oldest := populateSmallK(b, dir)
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			if i > 0 {
				b.StopTimer()
				refillSmallK(b, c, dir, oldest, false)
				b.StartTimer()
			}
			rem := c.evictFullScanLegacy()
			if rem > smallKTarget {
				b.Fatalf("remaining %d > target %d", rem, smallKTarget)
			}
		}
		b.StopTimer()
		b.ReportMetric(1, "full_scans/op")
	})
}
