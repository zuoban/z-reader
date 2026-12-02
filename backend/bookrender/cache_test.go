package bookrender

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestDiskCacheReadWritePurgeAndEviction(t *testing.T) {
	dir := t.TempDir()
	cache := newDiskCache(dir, 300)
	defer cache.Close()

	keyA := bookCacheKey("book-a", "hash-aaaaaaaaaaaa1111", 100, time.Now())
	keyB := bookCacheKey("book-b", "", 200, time.Now())

	if err := cache.WriteBytes(keyA, "item1.bin", bytes.Repeat([]byte("a"), 150)); err != nil {
		t.Fatalf("WriteBytes item1: %v", err)
	}
	// Backdate item1 so it is evicted first.
	oldTime := time.Now().Add(-2 * time.Hour)
	_ = os.Chtimes(filepath.Join(dir, keyA, "item1.bin"), oldTime, oldTime)

	if err := cache.WriteBytes(keyB, "item2.bin", bytes.Repeat([]byte("b"), 200)); err != nil {
		t.Fatalf("WriteBytes item2: %v", err)
	}

	// Run eviction synchronously for deterministic verification.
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
