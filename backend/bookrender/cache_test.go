package bookrender

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestDiskCacheSearchReadKeepsEvictionOrder(t *testing.T) {
	cache := newDiskCache(t.TempDir(), 1024*1024)
	defer cache.Close()
	const bookKey, filename, content = "book", "text.json", "cached text"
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
	dir := t.TempDir()
	cache := newDiskCache(dir, 300)
	cache.Close()

	keyA := bookCacheKey("book-a", "hash-aaaaaaaaaaaa1111", 100, time.Now())
	keyB := bookCacheKey("book-b", "", 200, time.Now())

	if err := cache.WriteBytes(keyA, "item1.bin", bytes.Repeat([]byte("a"), 150)); err != nil {
		t.Fatalf("WriteBytes item1: %v", err)
	}
	oldTime := time.Now().Add(-2 * time.Hour)
	if err := os.Chtimes(filepath.Join(dir, keyA, "item1.bin"), oldTime, oldTime); err != nil {
		t.Fatal(err)
	}

	if err := cache.WriteBytes(keyB, "item2.bin", bytes.Repeat([]byte("b"), 200)); err != nil {
		t.Fatalf("WriteBytes item2: %v", err)
	}

	cache.evictOnce()

	if _, ok := cache.ReadBytes(keyA, "item1.bin"); ok {
		t.Fatalf("expected oldest item1.bin to be evicted")
	}
	if got, ok := cache.ReadBytes(keyB, "item2.bin"); !ok || len(got) != 200 {
		t.Fatalf("expected newer item2.bin to remain cached, ok=%v len=%d", ok, len(got))
	}

	if err := cache.PurgeBook("book-b"); err != nil {
		t.Fatalf("PurgeBook: %v", err)
	}
	if _, ok := cache.ReadBytes(keyB, "item2.bin"); ok {
		t.Fatalf("expected purged book-b entry to be removed")
	}
}

func TestDiskCacheWriteSchedulesEviction(t *testing.T) {
	cache := newDiskCache(t.TempDir(), 300)
	defer cache.Close()

	key := bookCacheKey("book", "", 100, time.Now())
	if err := cache.WriteBytes(key, "old.bin", make([]byte, 150)); err != nil {
		t.Fatal(err)
	}
	oldTime := time.Now().Add(-2 * time.Hour)
	if err := os.Chtimes(cache.entryPath(key, "old.bin"), oldTime, oldTime); err != nil {
		t.Fatal(err)
	}
	if err := cache.WriteBytes(key, "new.bin", make([]byte, 200)); err != nil {
		t.Fatal(err)
	}
	cache.wg.Wait()

	if _, ok := cache.ReadBytes(key, "old.bin"); ok {
		t.Fatal("expected old entry to be evicted by the background worker")
	}
	if _, ok := cache.ReadBytes(key, "new.bin"); !ok {
		t.Fatal("expected new entry to remain cached")
	}
}

func TestDiskCacheScansAgainWhenWritesUseRemainingBudget(t *testing.T) {
	cache := newDiskCache(t.TempDir(), 300)
	defer cache.Close()

	write := func(name string, size int) {
		t.Helper()
		if err := cache.WriteBytes("book", name, make([]byte, size)); err != nil {
			t.Fatal(err)
		}
		cache.wg.Wait()
	}

	write("old.bin", 100)
	oldTime := time.Now().Add(-time.Hour)
	if err := os.Chtimes(cache.entryPath("book", "old.bin"), oldTime, oldTime); err != nil {
		t.Fatal(err)
	}
	firstScan := cache.scannedAt

	write("middle.bin", 100)
	if !cache.scannedAt.Equal(firstScan) {
		t.Fatal("write inside the remaining budget triggered a scan")
	}

	write("recent.bin", 125)
	if !cache.scannedAt.After(firstScan) {
		t.Fatal("writes exceeded the remaining budget without triggering a scan")
	}
	if _, ok := cache.ReadBytes("book", "old.bin"); ok {
		t.Fatal("expected the oldest entry to be evicted")
	}
	for _, file := range []string{"middle.bin", "recent.bin"} {
		if _, ok := cache.ReadBytes("book", file); !ok {
			t.Fatalf("expected %s to remain cached", file)
		}
	}
}
