package bookrender

import (
	"bytes"
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
)

func TestHotByteCacheDualPoolIsolation(t *testing.T) {
	c := newHotByteCache(defaultHotCacheMaxBytes)
	st := c.stats()
	if st.TextMaxBytes != defaultHotTextPoolMaxBytes ||
		st.MediaMaxBytes != defaultHotMediaPoolMaxBytes ||
		st.MaxBytes != defaultHotCacheMaxBytes {
		t.Fatalf("unexpected default pool limits: %+v", st)
	}

	// Populate textPool with manifest, chapters, and PDF text layers.
	const bookKey = "book1.v7.0123456789abcdef0123456789abcdef"
	textItems := map[string][]byte{
		"manifest.json":    []byte(`{"book_id":"book1","sections":[{"index":0}]}`),
		"sec-0.json":       []byte(`{"index":0,"html":"<p>chapter 0</p>"}`),
		"sec-1.json":       []byte(`{"index":1,"html":"<p>chapter 1</p>"}`),
		"pdf-p0-text.json": []byte(`{"page":0,"width":612,"height":792,"spans":[]}`),
		"pdf-p1-text.json": []byte(`{"page":1,"width":612,"height":792,"spans":[]}`),
	}
	for name, payload := range textItems {
		c.put("book1", bookKey, name, "application/json", payload)
	}

	// Ensure res:* keys always route to mediaPool even if their suffix looks like text.
	c.put("book1", bookKey, "res:sec-0-text.json", "application/octet-stream", []byte("resource-bytes"))
	if st := c.stats(); st.TextEntries != len(textItems) || st.MediaEntries != 1 {
		t.Fatalf("unexpected pool routing stats: %+v", st)
	}

	// Flood mediaPool with > 32 MiB of high-resolution PDF/CBZ page images (2 MiB each x 24 = 48 MiB).
	imgChunk := bytes.Repeat([]byte{0xab}, 2*1024*1024)
	for i := range 24 {
		name := fmt.Sprintf("pdf-p%d-w2000.png", i)
		if i%2 == 1 {
			name = fmt.Sprintf("cbz-p%d.jpg", i)
		}
		c.put("book2", "book2.v7.fedcba9876543210fedcba9876543210", name, "image/jpeg", imgChunk)
	}

	// Oversized (> 4 MiB) single media entry must be rejected without exceeding bounds.
	oversized := make([]byte, maxHotCacheSingleEntryLen+1)
	c.put("book2", "book2.v7.fedcba9876543210fedcba9876543210", "cbz-p999.png", "image/png", oversized)
	if _, _, hit := c.get("book2.v7.fedcba9876543210fedcba9876543210", "cbz-p999.png"); hit {
		t.Fatal("oversized >4 MiB entry should not be cached")
	}

	// Verify 100% of textPool metadata/chapters survived the 48 MiB media flood.
	for name, want := range textItems {
		got, ct, hit := c.get(bookKey, name)
		if !hit || ct != "application/json" || !bytes.Equal(got, want) {
			t.Fatalf("textPool entry %q evicted or corrupted after media flood: hit=%v ct=%q", name, hit, ct)
		}
	}

	st = c.stats()
	if st.TextBytes > st.TextMaxBytes || st.MediaBytes > st.MediaMaxBytes || st.TotalBytes > st.MaxBytes {
		t.Fatalf("pool bounds violated: %+v", st)
	}
	if st.MediaBytes != defaultHotMediaPoolMaxBytes {
		t.Fatalf("expected mediaPool saturated at 32 MiB, got %d", st.MediaBytes)
	}

	// Updating an existing cached key with an oversized payload removes the stale entry.
	c.put("book1", bookKey, "cbz-p0.png", "image/png", []byte("small-v1"))
	if _, _, hit := c.get(bookKey, "cbz-p0.png"); !hit {
		t.Fatal("expected small-v1 to be cached")
	}
	c.put("book1", bookKey, "cbz-p0.png", "image/png", oversized)
	if _, _, hit := c.get(bookKey, "cbz-p0.png"); hit {
		t.Fatal("expected oversized overwrite to evict stale smaller entry")
	}
}

func TestHotByteCacheManifestMetaAndPurge(t *testing.T) {
	c := newHotByteCache(6 * 1024) // 2 KiB textPool + 4 KiB mediaPool
	if st := c.stats(); st.TextMaxBytes != 2048 || st.MediaMaxBytes != 4096 || st.MaxBytes != 6144 {
		t.Fatalf("unexpected custom pool split: %+v", st)
	}

	inputMeta := hotManifestMeta{
		bookID:      "book-a",
		contentHash: "hash-a",
		format:      "epub",
		title:       "Original Title",
		author:      "Original Author",
	}
	rawV1 := []byte(`{"book_id":"book-a","title":"Original Title"}`)
	c.putWithMeta("book-a", "key-a", "manifest.json", "application/json", rawV1, &inputMeta)

	// Mutating caller's struct must not affect cached metadata.
	inputMeta.title = "Mutated Caller Copy"

	gotRaw, gotCT, gotMeta, hit := c.getWithMeta("key-a", "manifest.json")
	if !hit || gotCT != "application/json" || !bytes.Equal(gotRaw, rawV1) {
		t.Fatalf("getWithMeta miss or mismatch: hit=%v ct=%q raw=%q", hit, gotCT, gotRaw)
	}
	if gotMeta == nil || gotMeta.bookID != "book-a" || gotMeta.contentHash != "hash-a" ||
		gotMeta.format != "epub" || gotMeta.title != "Original Title" || gotMeta.author != "Original Author" {
		t.Fatalf("unexpected cached meta: %+v", gotMeta)
	}

	// Title update write-back updates both bytes and meta cleanly.
	rawV2 := []byte(`{"book_id":"book-a","title":"Renamed Title"}`)
	c.putWithMeta("book-a", "key-a", "manifest.json", "application/json", rawV2, &hotManifestMeta{
		bookID:      "book-a",
		contentHash: "hash-a",
		format:      "epub",
		title:       "Renamed Title",
		author:      "New Author",
	})
	gotRaw, _, gotMeta, hit = c.getWithMeta("key-a", "manifest.json")
	if !hit || !bytes.Equal(gotRaw, rawV2) || gotMeta == nil || gotMeta.title != "Renamed Title" || gotMeta.author != "New Author" {
		t.Fatalf("updated manifest meta mismatch: hit=%v raw=%q meta=%+v", hit, gotRaw, gotMeta)
	}

	// Plain put clears old metadata so stale meta is never returned.
	c.put("book-a", "key-a", "manifest.json", "", rawV1)
	if _, _, metaAfterPlainPut, hit := c.getWithMeta("key-a", "manifest.json"); !hit || metaAfterPlainPut != nil {
		t.Fatalf("expected nil meta after plain put, got hit=%v meta=%+v", hit, metaAfterPlainPut)
	}

	// Purge isolation across both pools.
	c.put("book-a", "key-a", "pdf-p0-w1200.png", "image/png", []byte("img-a"))
	c.put("book-b", "key-b", "manifest.json", "", []byte("manifest-b"))
	c.put("book-b", "key-b", "cbz-p0.jpg", "image/jpeg", []byte("img-b"))

	c.purge("book-a")
	if _, _, hit := c.get("key-a", "manifest.json"); hit {
		t.Fatal("book-a text entry should have been purged")
	}
	if _, _, hit := c.get("key-a", "pdf-p0-w1200.png"); hit {
		t.Fatal("book-a media entry should have been purged")
	}
	if _, _, hit := c.get("key-b", "manifest.json"); !hit {
		t.Fatal("book-b text entry should survive book-a purge")
	}
	if _, _, hit := c.get("key-b", "cbz-p0.jpg"); !hit {
		t.Fatal("book-b media entry should survive book-a purge")
	}

	c.purge("")
	if st := c.stats(); st.TotalBytes != 0 || st.TextEntries != 0 || st.MediaEntries != 0 {
		t.Fatalf("expected empty cache after purge(\"\"), got %+v", st)
	}
}

func TestHotByteCacheOnHitCallback(t *testing.T) {
	c := newHotByteCache(64 * 1024)
	var hits []string
	var mu sync.Mutex
	c.setOnHit(func(bookKey, filename string) {
		// Re-entering cache methods from onHit must not deadlock (callback runs outside pool lock).
		_ = c.stats()
		mu.Lock()
		hits = append(hits, bookKey+"/"+filename)
		mu.Unlock()
	})

	// Miss must not fire callback.
	if _, _, hit := c.get("k1", "manifest.json"); hit {
		t.Fatal("unexpected hit on empty cache")
	}
	if len(hits) != 0 {
		t.Fatalf("expected 0 hits on miss, got %v", hits)
	}

	c.putWithMeta("b1", "k1", "manifest.json", "", []byte("m1"), &hotManifestMeta{bookID: "b1"})
	c.put("b1", "k1", "cbz-p0.webp", "image/webp", []byte("img"))

	if _, _, _, hit := c.getWithMeta("k1", "manifest.json"); !hit {
		t.Fatal("expected manifest hit")
	}
	if _, _, hit := c.get("k1", "cbz-p0.webp"); !hit {
		t.Fatal("expected image hit")
	}

	mu.Lock()
	got := append([]string(nil), hits...)
	mu.Unlock()
	if len(got) != 2 || got[0] != "k1/manifest.json" || got[1] != "k1/cbz-p0.webp" {
		t.Fatalf("unexpected onHit callbacks: %v", got)
	}

	// Clearing callback stops notifications.
	c.setOnHit(nil)
	if _, _, hit := c.get("k1", "cbz-p0.webp"); !hit {
		t.Fatal("expected image hit after clearing callback")
	}
	mu.Lock()
	afterClear := len(hits)
	mu.Unlock()
	if afterClear != 2 {
		t.Fatalf("expected no callback after setOnHit(nil), got count=%d", afterClear)
	}
}

func TestHotByteCacheConcurrentAccess(t *testing.T) {
	const maxBytes int64 = 96 * 1024 // 32 KiB text + 64 KiB media
	c := newHotByteCache(maxBytes)

	var hitCount atomic.Int64
	c.setOnHit(func(string, string) {
		hitCount.Add(1)
	})

	payloadText := bytes.Repeat([]byte("t"), 2048)
	payloadMedia := bytes.Repeat([]byte("m"), 4096)

	var wg sync.WaitGroup
	for w := range 16 {
		wg.Add(1)
		go func(worker int) {
			defer wg.Done()
			for step := range 200 {
				bookIdx := (worker + step) % 6
				bookID := fmt.Sprintf("book-%d", bookIdx)
				bookKey := fmt.Sprintf("%s.v7.%032d", bookID, bookIdx)

				switch step % 5 {
				case 0:
					c.putWithMeta(bookID, bookKey, "manifest.json", "application/json", payloadText, &hotManifestMeta{
						bookID: bookID,
						format: "epub",
						title:  fmt.Sprintf("Title %d", step),
					})
					if _, _, meta, ok := c.getWithMeta(bookKey, "manifest.json"); ok && meta != nil {
						_ = meta.title
					}
				case 1:
					secName := fmt.Sprintf("sec-%d.json", step%8)
					c.put(bookID, bookKey, secName, "application/json", payloadText)
					_, _, _ = c.get(bookKey, secName)
				case 2:
					imgName := fmt.Sprintf("cbz-p%d.jpg", step%12)
					c.put(bookID, bookKey, imgName, "image/jpeg", payloadMedia)
					_, _, _ = c.get(bookKey, imgName)
				case 3:
					resName := fmt.Sprintf("res:img-%d.png", step%10)
					c.put(bookID, bookKey, resName, "image/png", payloadMedia)
					_, _, _ = c.get(bookKey, resName)
				case 4:
					if step%20 == 4 {
						c.purge(bookID)
					}
					st := c.stats()
					if st.TextBytes > st.TextMaxBytes || st.MediaBytes > st.MediaMaxBytes || st.TotalBytes > st.MaxBytes {
						t.Errorf("concurrent bounds violated: %+v", st)
					}
				}
			}
		}(w)
	}
	wg.Wait()

	if hitCount.Load() == 0 {
		t.Fatal("expected concurrent hot cache hits")
	}
	st := c.stats()
	if st.TextBytes > st.TextMaxBytes || st.MediaBytes > st.MediaMaxBytes || st.TotalBytes > st.MaxBytes {
		t.Fatalf("final bounds violated: %+v", st)
	}

	// Nil cache must be safe across all methods.
	var nilCache *hotByteCache
	nilCache.setOnHit(func(string, string) {})
	nilCache.put("b", "k", "manifest.json", "", []byte("x"))
	nilCache.putWithMeta("b", "k", "manifest.json", "", []byte("x"), &hotManifestMeta{bookID: "b"})
	if _, _, hit := nilCache.get("k", "manifest.json"); hit {
		t.Fatal("nil cache returned hit")
	}
	if _, _, _, hit := nilCache.getWithMeta("k", "manifest.json"); hit {
		t.Fatal("nil cache returned getWithMeta hit")
	}
	nilCache.purge("b")
	if st := nilCache.stats(); st.TotalBytes != 0 || st.MaxBytes != 0 {
		t.Fatalf("nil cache stats = %+v", st)
	}
}
