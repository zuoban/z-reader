package bookrender

import (
	"encoding/binary"
	"fmt"
	"hash/crc32"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unicode"
	"unicode/utf8"
)

func collectBookText(texts ...string) *libraryBookGramCollector {
	c := newLibraryBookGramCollector()
	for _, t := range texts {
		c.AddText(t)
	}
	return c
}

func TestLibraryInvertedIndexChineseAndMixedQueries(t *testing.T) {
	idx := newLibraryInvertedIndex("")
	defer idx.Close()

	// Book 1: Chinese + English + digits via PlainBlocks
	c1 := newLibraryBookGramCollector()
	c1.AddPlainBlocks([]PlainBlock{
		{Index: 0, Text: "人工智能深度学习与搜索引擎原理"},
		{Index: 1, Text: "Go1.26 并发编程与 QuickSort 算法详解"},
		{Index: 2, Text: "哈哈大笑"},
		{Index: 3, Text: "hello world"},
	})
	idx.UpsertBook("book-1", "v1", "epub", 4, c1)

	// Book 2: Separate blocks for "算" and "法" (must not create cross-block 2-gram "算法"),
	// single "哈" (must not match "哈哈"), and PDF spans.
	c2 := newLibraryBookGramCollector()
	c2.AddPDFSpans([]PDFTextSpan{
		{Index: 0, Text: "龙腾四海"},
		{Index: 1, Text: "算"},
		{Index: 2, Text: "法"},
		{Index: 3, Text: "大哈一声"},
		{Index: 4, Text: "UTF-8编码规范"},
	})
	idx.UpsertBook("book-2", "v2", "pdf", 5, c2)

	// Book 3: Confirmed no text (whitespace only)
	c3 := newLibraryBookGramCollector()
	c3.AddText("   \n\t  ")
	if c3.HasText() {
		t.Fatal("whitespace-only collector should report HasText() == false")
	}
	idx.UpsertBook("book-empty", "v3", "pdf", 2, c3)

	cases := []struct {
		query string
		want1 libraryIndexDecision
		want2 libraryIndexDecision
		want3 libraryIndexDecision
	}{
		// 1-char Chinese
		{query: "龙", want1: libraryIndexNoMatch, want2: libraryIndexCandidate, want3: libraryIndexNoText},
		{query: "算", want1: libraryIndexCandidate, want2: libraryIndexCandidate, want3: libraryIndexNoText},
		{query: "龘", want1: libraryIndexNoMatch, want2: libraryIndexNoMatch, want3: libraryIndexNoText},
		// 2-char Chinese & repeated char
		{query: "算法", want1: libraryIndexCandidate, want2: libraryIndexNoMatch, want3: libraryIndexNoText},
		{query: "哈哈", want1: libraryIndexCandidate, want2: libraryIndexNoMatch, want3: libraryIndexNoText},
		{query: "龙腾", want1: libraryIndexNoMatch, want2: libraryIndexCandidate, want3: libraryIndexNoText},
		// Long Chinese phrase
		{query: "人工智能深度学习", want1: libraryIndexCandidate, want2: libraryIndexNoMatch, want3: libraryIndexNoText},
		{query: "搜索引擎原理", want1: libraryIndexCandidate, want2: libraryIndexNoMatch, want3: libraryIndexNoText},
		{query: "深度学习不存在", want1: libraryIndexNoMatch, want2: libraryIndexNoMatch, want3: libraryIndexNoText},
		// Mixed Chinese + English + digits & case-insensitive English
		{query: "go1.26", want1: libraryIndexCandidate, want2: libraryIndexNoMatch, want3: libraryIndexNoText},
		{query: "GO1.26", want1: libraryIndexCandidate, want2: libraryIndexNoMatch, want3: libraryIndexNoText},
		{query: "QUICKSORT", want1: libraryIndexCandidate, want2: libraryIndexNoMatch, want3: libraryIndexNoText},
		{query: "quicksort", want1: libraryIndexCandidate, want2: libraryIndexNoMatch, want3: libraryIndexNoText},
		{query: "utf-8编码", want1: libraryIndexNoMatch, want2: libraryIndexCandidate, want3: libraryIndexNoText},
		{query: "Q", want1: libraryIndexCandidate, want2: libraryIndexNoMatch, want3: libraryIndexNoText},
		{query: "go", want1: libraryIndexCandidate, want2: libraryIndexNoMatch, want3: libraryIndexNoText},
		// Space inside phrase
		{query: "o w", want1: libraryIndexCandidate, want2: libraryIndexNoMatch, want3: libraryIndexNoText},
		{query: "hello world", want1: libraryIndexCandidate, want2: libraryIndexNoMatch, want3: libraryIndexNoText},
		{query: "  QuickSort  ", want1: libraryIndexCandidate, want2: libraryIndexNoMatch, want3: libraryIndexNoText},
	}

	for _, tc := range cases {
		plan := idx.PrepareQuery(tc.query)
		if plan.ConservativeAll() {
			t.Errorf("PrepareQuery(%q) unexpectedly marked conservativeAll", tc.query)
		}
		if got := idx.ClassifyBook(plan, "book-1", "v1"); got != tc.want1 {
			t.Errorf("query %q book-1: got %s, want %s", tc.query, got, tc.want1)
		}
		if got := idx.ClassifyBook(plan, "book-2", "v2"); got != tc.want2 {
			t.Errorf("query %q book-2: got %s, want %s", tc.query, got, tc.want2)
		}
		if got := idx.ClassifyBook(plan, "book-empty", "v3"); got != tc.want3 {
			t.Errorf("query %q book-empty: got %s, want %s", tc.query, got, tc.want3)
		}
		if got := idx.ClassifyBook(plan, "missing-book", "v1"); got != libraryIndexUnindexed {
			t.Errorf("query %q missing-book: got %s, want unindexed", tc.query, got)
		}
	}
}

func TestLibraryInvertedIndexConservativeSpecialCaseAndZeroFalseNegatives(t *testing.T) {
	idx := newLibraryInvertedIndex("")
	defer idx.Close()

	idx.UpsertBook("b-text", "v1", "epub", 1, collectBookText("Istanbul and Kelvin K and Grüße"))
	idx.UpsertBook("b-notext", "v1", "pdf", 1, newLibraryBookGramCollector())
	inc := collectBookText("incomplete pdf")
	inc.MarkIncomplete()
	idx.UpsertBook("b-incomplete", "v1", "pdf", 1, inc)

	conservativeQueries := []string{
		"",
		"   \t\n ",
		"\u0130",                   // İ (Latin Capital Letter I With Dot Above)
		"\u0130stanbul",            // İstanbul
		"\u0131",                   // ı (dotless i)
		"straße",                   // ß
		"STRAẞE",                   // ẞ
		"\u212Aelvin",              // Kelvin sign K
		"cafe\u0301",               // combining acute accent
		string([]byte{0xff, 0xfe}), // invalid UTF-8
	}

	for _, q := range conservativeQueries {
		plan := idx.PrepareQuery(q)
		if !plan.ConservativeAll() {
			t.Errorf("PrepareQuery(%q) should set conservativeAll=true", q)
		}
		if got := idx.ClassifyBook(plan, "b-text", "v1"); got != libraryIndexCandidate {
			t.Errorf("query %q b-text: got %s, want candidate", q, got)
		}
		if got := idx.ClassifyBook(plan, "b-notext", "v1"); got != libraryIndexNoText {
			t.Errorf("query %q b-notext: got %s, want no_text", q, got)
		}
		if got := idx.ClassifyBook(plan, "b-incomplete", "v1"); got != libraryIndexUnindexed {
			t.Errorf("query %q b-incomplete: got %s, want unindexed", q, got)
		}
	}

	// Exhaustive Unicode folding alignment against sanitize.go's textSearchMatcher:
	// for every valid Unicode rune, if textSearchMatcher(q).matches(text) matches,
	// our inverted index must NEVER reject the book.
	for r := rune(0); r <= unicode.MaxRune; r++ {
		if !utf8.ValidRune(r) {
			continue
		}
		var sanitizeFold rune
		if r < utf8.RuneSelf {
			if 'A' <= r && r <= 'Z' {
				sanitizeFold = r + ('a' - 'A')
			} else {
				sanitizeFold = r
			}
		} else if (r >= 0x3000 && r <= 0x9FFF) || (r >= 0xAC00 && r <= 0xD7AF) || r >= 0x20000 {
			sanitizeFold = r
		} else {
			sanitizeFold = unicode.ToLower(r)
		}
		if got := foldRuneForLibraryIndex(r); got != sanitizeFold {
			t.Fatalf("folding mismatch for rune U+%04X: got U+%04X, want U+%04X", r, got, sanitizeFold)
		}
	}

	// Zero-false-negative property check across tricky multi-script texts & queries.
	corpus := []string{
		"Hello WORLD! 12345",
		"中文单字与长短语：天地玄黄宇宙洪荒",
		"CJK Ext-B 𠀀𠀁𠀂 and Emoji 🚀📚✨",
		"Turkish İSTANBUL and i and I",
		"Kelvin K and k and K",
		"German Straße and GROSSE",
		"Greek ΑΒΓΔΕΖΗΘ Σίγμα ς",
		"Cyrillic Привет Мир",
		"Accented Café Éclair Über",
		"Korean 한글 테스트",
		"Control\x00NulByteInside",
	}
	propIdx := newLibraryInvertedIndex("")
	defer propIdx.Close()
	for i, text := range corpus {
		propIdx.UpsertBook(fmt.Sprintf("doc-%d", i), "v1", "epub", 1, collectBookText(text))
	}

	queries := []string{
		"h", "HE", "world!", "123", "地", "玄黄", "天地玄黄", "𠀀", "𠀀𠀁", "🚀", "🚀📚",
		"i", "istanbul", "İ", "k", "K", "K", "straße", "σ", "Σ", "привет", "café", "ÉCLAIR",
		"한글", "\x00", "nulbyte", "notpresentanywhere",
	}
	for _, q := range queries {
		matcher := newTextSearchMatcher(strings.TrimSpace(q))
		plan := propIdx.PrepareQuery(q)
		for i, text := range corpus {
			matched := false
			for range matcher.matches(text) {
				matched = true
				break
			}
			dec := propIdx.ClassifyBook(plan, fmt.Sprintf("doc-%d", i), "v1")
			if matched && dec != libraryIndexCandidate {
				t.Fatalf("FALSE NEGATIVE: query=%q doc=%d (%q) matched exact search but ClassifyBook=%s",
					q, i, text, dec)
			}
		}
	}
}

func TestLibraryInvertedIndexVersioningIncompleteAndPurgeCompaction(t *testing.T) {
	idx := newLibraryInvertedIndex("")
	defer idx.Close()
	idx.compactMinTombstones = 4
	idx.compactMaxTombstones = 8

	// Upload v1
	idx.UpsertBook("b1", "tag-v1", "epub", 3, collectBookText("旧版本独有文本 alpha"))
	idx.UpsertBook("b2", "tag-b2", "epub", 2, collectBookText("常驻书籍内容 beta"))

	planOld := idx.PrepareQuery("旧版本")
	if got := idx.ClassifyBook(planOld, "b1", "tag-v1"); got != libraryIndexCandidate {
		t.Fatalf("b1 v1 should match 旧版本, got %s", got)
	}
	// Version mismatch must return Unindexed
	if got := idx.ClassifyBook(planOld, "b1", "tag-v2"); got != libraryIndexUnindexed {
		t.Fatalf("b1 mismatched versionTag must return unindexed, got %s", got)
	}

	// Update b1 to v2
	idx.UpsertBook("b1", "tag-v2", "epub", 4, collectBookText("新版本内容 gamma"))
	if got := idx.ClassifyBook(planOld, "b1", "tag-v1"); got != libraryIndexUnindexed {
		t.Fatalf("stale v1 must return unindexed after update, got %s", got)
	}
	// A plan prepared BEFORE b1's v2 upsert must conservatively return candidate (zero false negatives!)
	if got := idx.ClassifyBook(planOld, "b1", "tag-v2"); got != libraryIndexCandidate {
		t.Fatalf("plan prepared before b1 v2 upsert must safely return candidate, got %s", got)
	}
	planOldFresh := idx.PrepareQuery("旧版本")
	if got := idx.ClassifyBook(planOldFresh, "b1", "tag-v2"); got != libraryIndexNoMatch {
		t.Fatalf("b1 v2 should no longer match 旧版本, got %s", got)
	}
	planNew := idx.PrepareQuery("新版本")
	if got := idx.ClassifyBook(planNew, "b1", "tag-v2"); got != libraryIndexCandidate {
		t.Fatalf("b1 v2 should match 新版本, got %s", got)
	}

	// PDF incomplete semantics: never marked complete, always returns unindexed
	pdfCollector := collectBookText("pdf plain text only")
	pdfCollector.MarkIncomplete()
	idx.UpsertBook("pdf-plain", "tag-pdf", "pdf", 10, pdfCollector)
	if got := idx.ClassifyBook(idx.PrepareQuery("plain"), "pdf-plain", "tag-pdf"); got != libraryIndexUnindexed {
		t.Fatalf("incomplete PDF must return unindexed, got %s", got)
	}
	// Marking a previously complete book incomplete detaches its old docID
	incB1 := collectBookText("partial")
	incB1.MarkIncomplete()
	idx.UpsertBook("b1", "tag-v2", "epub", 4, incB1)
	if got := idx.ClassifyBook(idx.PrepareQuery("新版本"), "b1", "tag-v2"); got != libraryIndexUnindexed {
		t.Fatalf("downgraded incomplete book must return unindexed, got %s", got)
	}

	// Upsert more books and purge to trigger automatic tombstone compaction
	for i := range 6 {
		id := fmt.Sprintf("temp-%d", i)
		idx.UpsertBook(id, "v1", "epub", 1, collectBookText(fmt.Sprintf("临时文本-%d unique%d", i, i)))
	}
	preCompactPlan := idx.PrepareQuery("常驻书籍")
	if got := idx.ClassifyBook(preCompactPlan, "b2", "tag-b2"); got != libraryIndexCandidate {
		t.Fatalf("b2 should match before compaction, got %s", got)
	}

	idx.PurgeBook("temp-0")
	idx.PurgeBooks([]string{"temp-1", "temp-2", "temp-3", "temp-4", "temp-5", "non-existent"})

	st := idx.Stats()
	if st.Tombstones != 0 {
		t.Fatalf("expected automatic compaction to clear tombstones, got %+v", st)
	}
	if st.Compactions == 0 {
		t.Fatalf("expected at least 1 compaction, got %+v", st)
	}
	if st.ActiveBooks != 1 {
		t.Fatalf("expected 1 active book (b2), got %+v", st)
	}

	// Stale query plan from before compaction must conservatively return Candidate (never NoMatch!)
	if got := idx.ClassifyBook(preCompactPlan, "b2", "tag-b2"); got != libraryIndexCandidate {
		t.Fatalf("pre-compaction plan must safely return candidate for b2, got %s", got)
	}
	// Purged books must return Unindexed
	if got := idx.ClassifyBook(idx.PrepareQuery("unique0"), "temp-0", "v1"); got != libraryIndexUnindexed {
		t.Fatalf("purged book must return unindexed, got %s", got)
	}
	// Dead terms from purged books should be reclaimed by compaction
	if p := idx.PrepareQuery("unique3"); p.CandidateCount() != 0 {
		t.Fatalf("reclaimed term should have 0 candidates, got %d", p.CandidateCount())
	}
	// Surviving book still matches accurately after docID renumbering
	if got := idx.ClassifyBook(idx.PrepareQuery("常驻书籍"), "b2", "tag-b2"); got != libraryIndexCandidate {
		t.Fatalf("b2 should still match after compaction, got %s", got)
	}
	if got := idx.ClassifyBook(idx.PrepareQuery("完全不存在"), "b2", "tag-b2"); got != libraryIndexNoMatch {
		t.Fatalf("b2 should not match absent query after compaction, got %s", got)
	}

	// Purge last active book and explicitly compact -> empty index
	idx.PurgeBook("b2")
	idx.Compact()
	st = idx.Stats()
	if st.ActiveBooks != 0 || st.Tombstones != 0 || st.TermCount != 0 {
		t.Fatalf("expected completely empty postings after purging all active books + compact, got %+v", st)
	}
}

func TestLibraryInvertedIndexPersistenceRestartAndCacheIsolation(t *testing.T) {
	cacheDir := t.TempDir()

	// Verify directory name is outside diskCache key patterns.
	if cacheKeyPattern.MatchString(libraryIndexDirName) || legacyCacheKey.MatchString(libraryIndexDirName) {
		t.Fatalf("%q must not match diskCache key patterns", libraryIndexDirName)
	}

	idx := newLibraryInvertedIndex(cacheDir)
	idx.UpsertBook("cn-1", "hash-1", "epub", 12, collectBookText("三体黑暗森林法则", "面壁计划"))
	idx.UpsertBook("en-2", "hash-2", "mobi", 8, collectBookText("Distributed Consensus Raft Algorithm"))
	idx.UpsertBook("empty-3", "hash-3", "pdf", 5, newLibraryBookGramCollector())
	inc := collectBookText("unmerged pdf")
	inc.MarkIncomplete()
	idx.UpsertBook("inc-4", "hash-4", "pdf", 3, inc)
	idx.UpsertBook("deleted-5", "hash-5", "epub", 1, collectBookText("will be purged"))
	idx.PurgeBook("deleted-5")

	if err := idx.Flush(); err != nil {
		t.Fatalf("Flush failed: %v", err)
	}
	beforeStats := idx.Stats()
	if beforeStats.DiskBytes <= 0 || beforeStats.Flushes == 0 {
		t.Fatalf("expected persisted disk bytes and flush count, got %+v", beforeStats)
	}
	if err := idx.Close(); err != nil {
		t.Fatalf("Close failed: %v", err)
	}

	// Verify diskCache eviction and PurgeBooks do NOT remove library-search-index/index.bin.
	dc := newDiskCache(cacheDir, 128)
	defer dc.Close()
	bookKey := bookCacheKey("cn-1", "hash-1", 0, time.Time{})
	_ = dc.WriteBytes(bookKey, "manifest.json", make([]byte, 100))
	dc.evictOnce()
	_ = dc.PurgeBooks([]string{"cn-1", "en-2", "library-search-index"})

	indexPath := filepath.Join(cacheDir, libraryIndexDirName, libraryIndexFilename)
	if _, err := os.Stat(indexPath); err != nil {
		t.Fatalf("index.bin should remain intact after diskCache eviction/purge: %v", err)
	}

	// Reload in a fresh instance (simulating process restart)
	reloaded := newLibraryInvertedIndex(cacheDir)
	defer reloaded.Close()

	afterStats := reloaded.Stats()
	if afterStats.CorruptFallbackCount != 0 {
		t.Fatalf("unexpected corrupt fallback on clean reload: %+v", afterStats)
	}
	if afterStats.IndexedBooks != beforeStats.IndexedBooks ||
		afterStats.ActiveBooks != beforeStats.ActiveBooks ||
		afterStats.NoTextBooks != beforeStats.NoTextBooks ||
		afterStats.IncompleteBooks != beforeStats.IncompleteBooks ||
		afterStats.Tombstones != beforeStats.Tombstones ||
		afterStats.TermCount != beforeStats.TermCount {
		t.Fatalf("reloaded stats mismatch:\n got: %+v\nwant: %+v", afterStats, beforeStats)
	}

	if got := reloaded.ClassifyBook(reloaded.PrepareQuery("黑暗森林"), "cn-1", "hash-1"); got != libraryIndexCandidate {
		t.Fatalf("reloaded cn-1 should match 黑暗森林, got %s", got)
	}
	if got := reloaded.ClassifyBook(reloaded.PrepareQuery("raft"), "en-2", "hash-2"); got != libraryIndexCandidate {
		t.Fatalf("reloaded en-2 should match raft, got %s", got)
	}
	if got := reloaded.ClassifyBook(reloaded.PrepareQuery("raft"), "cn-1", "hash-1"); got != libraryIndexNoMatch {
		t.Fatalf("reloaded cn-1 should not match raft, got %s", got)
	}
	if got := reloaded.ClassifyBook(reloaded.PrepareQuery("raft"), "empty-3", "hash-3"); got != libraryIndexNoText {
		t.Fatalf("reloaded empty-3 should be no_text, got %s", got)
	}
	if got := reloaded.ClassifyBook(reloaded.PrepareQuery("unmerged"), "inc-4", "hash-4"); got != libraryIndexUnindexed {
		t.Fatalf("reloaded inc-4 should be unindexed, got %s", got)
	}
	if got := reloaded.ClassifyBook(reloaded.PrepareQuery("purged"), "deleted-5", "hash-5"); got != libraryIndexUnindexed {
		t.Fatalf("reloaded deleted-5 should be unindexed, got %s", got)
	}
}

func TestLibraryInvertedIndexBackgroundFlushAndClosePersistence(t *testing.T) {
	cacheDir := t.TempDir()
	idx := newLibraryInvertedIndex(cacheDir)
	idx.flushDebounce = 40 * time.Millisecond
	idx.flushDirtyThreshold = 8

	// Single write should flush automatically via debounce timer.
	idx.UpsertBook("debounced-1", "v1", "epub", 1, collectBookText("防抖自动落盘测试"))

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if idx.Stats().Flushes >= 1 {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if idx.Stats().Flushes < 1 {
		t.Fatalf("expected debounced background flush to run, stats=%+v", idx.Stats())
	}

	// Threshold batch triggers immediate async flush.
	flushesBefore := idx.Stats().Flushes
	for i := range 10 {
		idx.UpsertBook(fmt.Sprintf("batch-%d", i), "v1", "epub", 1, collectBookText(fmt.Sprintf("批量落盘-%d", i)))
	}
	// Close must wait for background worker and flush every remaining dirty entry.
	idx.UpsertBook("final-before-close", "v1", "epub", 1, collectBookText("关闭前最后一本"))
	if err := idx.Close(); err != nil {
		t.Fatalf("Close failed: %v", err)
	}
	if idx.Stats().Flushes <= flushesBefore {
		t.Fatalf("expected additional flushes after batch + Close, before=%d after=%d",
			flushesBefore, idx.Stats().Flushes)
	}

	// Reload and confirm final-before-close is present on disk.
	reloaded := newLibraryInvertedIndex(cacheDir)
	defer reloaded.Close()
	if got := reloaded.ClassifyBook(reloaded.PrepareQuery("关闭前最后一本"), "final-before-close", "v1"); got != libraryIndexCandidate {
		t.Fatalf("final book written before Close was not persisted, got %s", got)
	}
}

func TestLibraryInvertedIndexCorruptFallback(t *testing.T) {
	// Produce a valid baseline snapshot first.
	seedDir := t.TempDir()
	seed := newLibraryInvertedIndex(seedDir)
	seed.UpsertBook("b1", "v1", "epub", 2, collectBookText("正常书籍内容 hello world"))
	seed.UpsertBook("b2", "v2", "epub", 2, collectBookText("第二本书内容 hello golang"))
	if err := seed.Close(); err != nil {
		t.Fatalf("seed Close failed: %v", err)
	}
	validBytes, err := os.ReadFile(filepath.Join(seedDir, libraryIndexDirName, libraryIndexFilename))
	if err != nil {
		t.Fatalf("read seed index.bin: %v", err)
	}

	resign := func(raw []byte) []byte {
		cp := append([]byte(nil), raw...)
		crc := crc32.ChecksumIEEE(cp[:len(cp)-4])
		binary.LittleEndian.PutUint32(cp[len(cp)-4:], crc)
		return cp
	}

	corruptCases := []struct {
		name string
		make func() []byte
	}{
		{
			name: "empty-file",
			make: func() []byte { return nil },
		},
		{
			name: "truncated-header",
			make: func() []byte { return validBytes[:10] },
		},
		{
			name: "truncated-payload",
			make: func() []byte { return validBytes[:len(validBytes)/2] },
		},
		{
			name: "wrong-magic",
			make: func() []byte {
				cp := append([]byte(nil), validBytes...)
				copy(cp[0:4], "BAD!")
				return resign(cp)
			},
		},
		{
			name: "wrong-version",
			make: func() []byte {
				cp := append([]byte(nil), validBytes...)
				cp[4] = 99
				return resign(cp)
			},
		},
		{
			name: "bit-flip-header",
			make: func() []byte {
				cp := append([]byte(nil), validBytes...)
				cp[8] ^= 0x01
				return cp
			},
		},
		{
			name: "bit-flip-body",
			make: func() []byte {
				cp := append([]byte(nil), validBytes...)
				cp[len(cp)/2] ^= 0x80
				return cp
			},
		},
		{
			name: "bit-flip-crc",
			make: func() []byte {
				cp := append([]byte(nil), validBytes...)
				cp[len(cp)-1] ^= 0x01
				return cp
			},
		},
		{
			name: "forged-oob-book-count",
			make: func() []byte {
				cp := append([]byte(nil), validBytes...)
				binary.LittleEndian.PutUint32(cp[12:16], 0xFFFFFFFF)
				return resign(cp)
			},
		},
		{
			name: "forged-oob-term-count",
			make: func() []byte {
				cp := append([]byte(nil), validBytes...)
				binary.LittleEndian.PutUint32(cp[20:24], 0xFFFFFFFF)
				return resign(cp)
			},
		},
		{
			name: "forged-trailing-garbage",
			make: func() []byte {
				cp := append([]byte(nil), validBytes[:len(validBytes)-4]...)
				cp = append(cp, 0xAB, 0xCD, 0, 0, 0, 0)
				return resign(cp)
			},
		},
		{
			name: "forged-docid-zero-tombstone",
			make: func() []byte {
				buf := make([]byte, libraryIndexHeaderSize+8+libraryIndexTrailerSize)
				copy(buf[0:4], libraryIndexMagic)
				buf[4] = libraryIndexFormatVersion
				binary.LittleEndian.PutUint32(buf[8:12], 1)  // nextDocID = 1
				binary.LittleEndian.PutUint32(buf[16:20], 1) // 1 tombstone word
				binary.LittleEndian.PutUint64(buf[24:32], 1) // bit 0 set -> invalid!
				return resign(buf)
			},
		},
	}

	for _, tc := range corruptCases {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			indexDir := filepath.Join(dir, libraryIndexDirName)
			if err := os.MkdirAll(indexDir, 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(indexDir, libraryIndexFilename), tc.make(), 0600); err != nil {
				t.Fatal(err)
			}

			idx := newLibraryInvertedIndex(dir)
			defer idx.Close()

			st := idx.Stats()
			if st.CorruptFallbackCount != 1 {
				t.Fatalf("expected CorruptFallbackCount=1, got %+v", st)
			}
			if st.IndexedBooks != 0 || st.ActiveBooks != 0 || st.TermCount != 0 || st.DiskBytes != 0 {
				t.Fatalf("expected clean empty fallback state, got %+v", st)
			}
			if got := idx.ClassifyBook(idx.PrepareQuery("hello"), "b1", "v1"); got != libraryIndexUnindexed {
				t.Fatalf("expected unindexed after corrupt fallback, got %s", got)
			}

			// Recovery: writing new data and flushing replaces the corrupt file cleanly.
			idx.UpsertBook("recovered", "v1", "epub", 1, collectBookText("恢复重建成功"))
			if err := idx.Flush(); err != nil {
				t.Fatalf("recovery Flush failed: %v", err)
			}
			reopened := newLibraryInvertedIndex(dir)
			defer reopened.Close()
			if reopened.Stats().CorruptFallbackCount != 0 {
				t.Fatalf("reopened index after recovery should not fallback: %+v", reopened.Stats())
			}
			if got := reopened.ClassifyBook(reopened.PrepareQuery("恢复重建"), "recovered", "v1"); got != libraryIndexCandidate {
				t.Fatalf("recovered book should match, got %s", got)
			}
		})
	}

	// Non-regular index.bin (directory) safely falls back to empty index.
	t.Run("index-path-is-directory", func(t *testing.T) {
		dir := t.TempDir()
		if err := os.MkdirAll(filepath.Join(dir, libraryIndexDirName, libraryIndexFilename), 0700); err != nil {
			t.Fatal(err)
		}
		idx := newLibraryInvertedIndex(dir)
		defer idx.Close()
		if st := idx.Stats(); st.CorruptFallbackCount != 1 || st.IndexedBooks != 0 {
			t.Fatalf("directory at index.bin should trigger corrupt fallback, got %+v", st)
		}
	})

	// Missing index file is NOT a corruption fallback.
	t.Run("missing-file-clean", func(t *testing.T) {
		idx := newLibraryInvertedIndex(t.TempDir())
		defer idx.Close()
		if st := idx.Stats(); st.CorruptFallbackCount != 0 || st.IndexedBooks != 0 {
			t.Fatalf("missing file should start clean with 0 fallback count, got %+v", st)
		}
	})
}

func TestLibraryInvertedIndexMemoryLimits(t *testing.T) {
	// 1. Per-book gram collector limit
	smallCollector := newLibraryBookGramCollector()
	smallCollector.maxGrams = 10
	smallCollector.AddText("abcdefghijklmnopqrstuvwxyz0123456789")
	if !smallCollector.Overflowed() || !smallCollector.Incomplete() || !smallCollector.HasText() {
		t.Fatalf("expected collector overflow + incomplete + hasText, got overflow=%v incomplete=%v hasText=%v",
			smallCollector.Overflowed(), smallCollector.Incomplete(), smallCollector.HasText())
	}

	idx := newLibraryInvertedIndex("")
	defer idx.Close()
	idx.UpsertBook("huge-book", "v1", "epub", 100, smallCollector)
	if got := idx.ClassifyBook(idx.PrepareQuery("abc"), "huge-book", "v1"); got != libraryIndexUnindexed {
		t.Fatalf("overflowed book must return unindexed (zero false negatives), got %s", got)
	}

	// 2. Index-wide memory ceiling + tombstone reclamation on update/purge
	capped := newLibraryInvertedIndex("")
	defer capped.Close()
	capped.maxMemoryBytes = 2048

	capped.UpsertBook("fit-1", "v1", "epub", 1, collectBookText("alpha beta"))
	if got := capped.ClassifyBook(capped.PrepareQuery("alpha"), "fit-1", "v1"); got != libraryIndexCandidate {
		t.Fatalf("fit-1 should be indexed under cap, got %s", got)
	}

	// Insert a book with many unique grams that exceeds the 2 KiB cap.
	var sb strings.Builder
	for i := range 200 {
		fmt.Fprintf(&sb, "term%04d ", i)
	}
	capped.UpsertBook("too-big", "v1", "epub", 1, collectBookText(sb.String()))
	if got := capped.ClassifyBook(capped.PrepareQuery("term0010"), "too-big", "v1"); got != libraryIndexUnindexed {
		t.Fatalf("memory-capped book must fall back to unindexed, got %s", got)
	}
	// Earlier indexed book remains intact and accurate.
	if got := capped.ClassifyBook(capped.PrepareQuery("alpha"), "fit-1", "v1"); got != libraryIndexCandidate {
		t.Fatalf("fit-1 should remain indexed, got %s", got)
	}

	// Updating fit-1 should reclaim its own superseded postings via compaction and still fit.
	capped.UpsertBook("fit-1", "v2", "epub", 1, collectBookText("gamma delta"))
	if got := capped.ClassifyBook(capped.PrepareQuery("gamma"), "fit-1", "v2"); got != libraryIndexCandidate {
		t.Fatalf("updated fit-1 should fit after reclaiming old postings, got %s", got)
	}
}

func TestLibraryInvertedIndexClassifyZeroAlloc(t *testing.T) {
	idx := newLibraryInvertedIndex("")
	defer idx.Close()

	idx.UpsertBook("hit", "v1", "epub", 1, collectBookText("人工智能倒排索引"))
	idx.UpsertBook("miss", "v1", "epub", 1, collectBookText("其他无关主题内容"))
	idx.UpsertBook("empty", "v1", "pdf", 1, newLibraryBookGramCollector())
	plan := idx.PrepareQuery("倒排索引")

	checkZeroAlloc := func(name, bookID, versionTag string, want libraryIndexDecision) {
		t.Helper()
		if got := idx.ClassifyBook(plan, bookID, versionTag); got != want {
			t.Fatalf("%s: got %s, want %s", name, got, want)
		}
		allocs := testing.AllocsPerRun(200, func() {
			_ = idx.ClassifyBook(plan, bookID, versionTag)
		})
		if allocs != 0 {
			t.Fatalf("%s: ClassifyBook allocated %.2f allocs/op, want 0", name, allocs)
		}
	}

	checkZeroAlloc("candidate", "hit", "v1", libraryIndexCandidate)
	checkZeroAlloc("no_match", "miss", "v1", libraryIndexNoMatch)
	checkZeroAlloc("no_text", "empty", "v1", libraryIndexNoText)
	checkZeroAlloc("unindexed", "missing", "v1", libraryIndexUnindexed)
}

func TestLibraryInvertedIndexConcurrentRaceAndNoGoroutineLeak(t *testing.T) {
	runtime.GC()
	baselineGoroutines := runtime.NumGoroutine()

	cacheDir := t.TempDir()
	idx := newLibraryInvertedIndex(cacheDir)
	idx.flushDebounce = 20 * time.Millisecond
	idx.flushDirtyThreshold = 16
	idx.compactMinTombstones = 8

	// Seed a stable anchor book that is never deleted so readers can assert zero false negatives.
	idx.UpsertBook("anchor", "v-anchor", "epub", 1, collectBookText("并发读写锚点文本 AnchorToken"))

	var (
		writerWG sync.WaitGroup
		readerWG sync.WaitGroup
		stop     atomic.Bool
		errCh    = make(chan error, 8)
		writers  = 4
		readers  = 4
	)

	for w := range writers {
		writerWG.Add(1)
		go func(workerID int) {
			defer writerWG.Done()
			for step := range 40 {
				bookID := fmt.Sprintf("w%d-b%d", workerID, step%12)
				ver := fmt.Sprintf("v-%d", step)
				idx.UpsertBook(bookID, ver, "epub", 2, collectBookText(
					fmt.Sprintf("并发写入 worker=%d step=%d token-%d", workerID, step, step%7),
				))
				if step%5 == 0 {
					idx.PurgeBook(fmt.Sprintf("w%d-b%d", workerID, (step+3)%12))
				}
				if step%13 == 0 {
					idx.Compact()
				}
				if step%17 == 0 {
					if err := idx.Flush(); err != nil {
						select {
						case errCh <- err:
						default:
						}
					}
				}
			}
		}(w)
	}

	queries := []string{"并发读写", "anchortoken", "token-3", "单", "İ", "不存在的词"}
	for r := range readers {
		readerWG.Add(1)
		go func(readerID int) {
			defer readerWG.Done()
			i := readerID
			for !stop.Load() {
				q := queries[i%len(queries)]
				i++
				plan := idx.PrepareQuery(q)
				if q == "并发读写" || q == "anchortoken" || q == "İ" {
					if got := idx.ClassifyBook(plan, "anchor", "v-anchor"); got != libraryIndexCandidate {
						select {
						case errCh <- fmt.Errorf("concurrent false negative for anchor query=%q: got %s", q, got):
						default:
						}
						return
					}
				}
				_ = idx.ClassifyBook(plan, fmt.Sprintf("w%d-b%d", i%writers, i%12), fmt.Sprintf("v-%d", i%40))
				_ = idx.Stats()
			}
		}(r)
	}

	writerWG.Wait()
	stop.Store(true)
	readerWG.Wait()

	close(errCh)
	for err := range errCh {
		t.Fatal(err)
	}

	// Close must be idempotent and shut down background goroutines cleanly.
	if err := idx.Close(); err != nil {
		t.Fatalf("first Close failed: %v", err)
	}
	if err := idx.Close(); err != nil {
		t.Fatalf("second Close failed: %v", err)
	}
	// Mutating after Close must not panic or spawn background goroutines.
	idx.UpsertBook("after-close", "v1", "epub", 1, collectBookText("安全无泄漏"))

	// Verify goroutine count settles back to baseline (allowing tiny test runtime slack).
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if runtime.NumGoroutine() <= baselineGoroutines+1 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if got := runtime.NumGoroutine(); got > baselineGoroutines+1 {
		t.Fatalf("potential goroutine leak after Close: baseline=%d current=%d", baselineGoroutines, got)
	}
}

func TestLibraryBookGramCollectorExactnessAndPoolReuse(t *testing.T) {
	referenceGrams := func(texts []string) map[uint64]struct{} {
		out := make(map[uint64]struct{})
		for _, text := range texts {
			if strings.TrimSpace(text) == "" {
				continue
			}
			var prev2, prev1 rune
			seen := 0
			for _, char := range text {
				r := foldRuneForLibraryIndex(char)
				out[makeGram1(r)] = struct{}{}
				if seen >= 1 {
					out[makeGram2(prev1, r)] = struct{}{}
					if seen >= 2 {
						out[makeGram3(prev2, prev1, r)] = struct{}{}
					}
				}
				prev2, prev1 = prev1, r
				seen++
			}
		}
		return out
	}

	samples := []string{
		"   \t\n\r  ",
		"a\x00b\x00c",
		"Hello WORLD! Repeated repeated repeated text.",
		"中文全文搜索测试内容，量子纠缠与编译器优化。中文全文搜索测试内容。",
		"Café naïve résumé 😀🚀🔥 mixed 12345",
		strings.Repeat("A realistic book chapter paragraph with English prose and 中文全文搜索测试内容。", 20),
	}

	c1 := newLibraryBookGramCollector()
	for _, s := range samples {
		c1.AddText(s)
	}
	want := referenceGrams(samples)
	if !c1.HasText() || c1.Incomplete() || c1.GramCount() != len(want) {
		t.Fatalf("collector mismatch: hasText=%v incomplete=%v count=%d want=%d",
			c1.HasText(), c1.Incomplete(), c1.GramCount(), len(want))
	}
	for g := range want {
		if _, ok := c1.grams[g]; !ok {
			t.Fatalf("missing expected gram %#x", g)
		}
	}
	for g := range c1.grams {
		if _, ok := want[g]; !ok {
			t.Fatalf("unexpected extra gram %#x", g)
		}
	}
	// NUL byte 1-gram (key 0) must be captured accurately.
	if _, ok := c1.grams[makeGram1(0)]; !ok {
		t.Fatal("expected NUL 1-gram (key 0) to be recorded")
	}
	c1.Release()

	// Reusing a pooled table for a second book must not leak or suppress any grams from c1.
	c2 := newLibraryBookGramCollector()
	defer c2.Release()
	c2Samples := []string{"Hello WORLD!", "中文全文搜索"}
	for _, s := range c2Samples {
		c2.AddText(s)
	}
	want2 := referenceGrams(c2Samples)
	if c2.GramCount() != len(want2) {
		t.Fatalf("reused collector count=%d, want=%d", c2.GramCount(), len(want2))
	}
	for g := range want2 {
		if _, ok := c2.grams[g]; !ok {
			t.Fatalf("reused collector suppressed gram %#x from prior book", g)
		}
	}

	// Overflow limit must still trigger at exact unique gram count and release scratch table.
	c3 := newLibraryBookGramCollector()
	c3.maxGrams = 5
	c3.AddText("abcdef")
	if !c3.Overflowed() || !c3.Incomplete() || c3.seen != nil {
		t.Fatalf("expected overflowed collector with released scratch table: overflow=%v incomplete=%v seenNil=%v",
			c3.Overflowed(), c3.Incomplete(), c3.seen == nil)
	}
}

func TestLibraryInvertedIndexStaleImmediateWakeupSkipped(t *testing.T) {
	dir := t.TempDir()
	idx := newLibraryInvertedIndex(dir)
	idx.flushDirtyThreshold = 4
	idx.flushDebounce = time.Hour

	// Upsert 3 books (< flushDirtyThreshold) so backgroundLoop does not race with our manual Flush.
	for i := range 3 {
		idx.UpsertBook(fmt.Sprintf("b-%d", i), "v1", "epub", 1, collectBookText(fmt.Sprintf("unique-term-%d", i)))
	}
	if err := idx.Flush(); err != nil {
		t.Fatal(err)
	}
	flushesAfterFirst := idx.Stats().Flushes
	if flushesAfterFirst != 1 {
		t.Fatalf("expected 1 flush after initial sync, got %d", flushesAfterFirst)
	}

	// Add 1 more book (< flushDirtyThreshold) and inject a stale immediate wakeup:
	// backgroundLoop must skip immediate Flush since dirtyOps < flushDirtyThreshold.
	idx.UpsertBook("b-extra", "v1", "epub", 1, collectBookText("extra-book-term"))
	idx.scheduleAsyncFlush(true)

	// Give backgroundLoop a chance to process wakeCh, then verify no immediate flush fired.
	deadline := time.Now().Add(200 * time.Millisecond)
	for time.Now().Before(deadline) {
		idx.bgMu.Lock()
		cleared := !idx.immediateRequested
		idx.bgMu.Unlock()
		if cleared {
			break
		}
		time.Sleep(2 * time.Millisecond)
	}
	if got := idx.Stats().Flushes; got != flushesAfterFirst {
		t.Fatalf("stale immediate wakeup triggered spurious flush: before=%d after=%d", flushesAfterFirst, got)
	}

	// Close still flushes the remaining dirty book synchronously so nothing is lost on restart.
	if err := idx.Close(); err != nil {
		t.Fatal(err)
	}
	reloaded := newLibraryInvertedIndex(dir)
	defer reloaded.Close()
	plan := reloaded.PrepareQuery("extra-book-term")
	if got := reloaded.ClassifyBook(plan, "b-extra", "v1"); got != libraryIndexCandidate {
		t.Fatalf("reloaded ClassifyBook(b-extra) = %v, want candidate", got)
	}
}

func buildBenchBooks10K() (bookIDs, versionTags []string, collectors []*libraryBookGramCollector) {
	const totalBooks = 10_000
	bookIDs = make([]string, totalBooks)
	versionTags = make([]string, totalBooks)
	collectors = make([]*libraryBookGramCollector, totalBooks)

	topics := []string{
		"计算机系统结构与编译器优化原理",
		"中国近代史与经济思想演变研究",
		"现代物理学量子力学与相对论导论",
		"Distributed Systems Storage Engine Architecture",
		"Functional Programming Type Theory Compiler Design",
		"文学批评叙事学与古典诗词鉴赏",
		"生物信息学基因组测序与蛋白质折叠",
		"Financial Markets Risk Management Portfolio Theory",
	}

	for i := range totalBooks {
		bookIDs[i] = fmt.Sprintf("book-%05d", i)
		versionTags[i] = fmt.Sprintf("ver-%05d", i)
		c := newLibraryBookGramCollector()
		c.AddText(topics[i%len(topics)])
		c.AddText(fmt.Sprintf("章节索引编号第%d卷 Chapter-%04d Section-%02d", i%500, i%250, i%20))
		if i%1000 == 42 {
			c.AddText("稀有命中关键词：量子纠缠倒排加速 RareNeedleToken")
		}
		collectors[i] = c
	}
	return bookIDs, versionTags, collectors
}

func BenchmarkLibraryInvertedIndexBuild10K(b *testing.B) {
	bookIDs, versionTags, collectors := buildBenchBooks10K()
	b.ReportAllocs()
	b.ResetTimer()
	for range b.N {
		idx := newLibraryInvertedIndex("")
		for i := range bookIDs {
			idx.UpsertBook(bookIDs[i], versionTags[i], "epub", 10, collectors[i])
		}
		_ = idx.Close()
	}
}

func BenchmarkLibraryInvertedIndexQuery10KHit(b *testing.B) {
	bookIDs, versionTags, collectors := buildBenchBooks10K()
	idx := newLibraryInvertedIndex("")
	for i := range bookIDs {
		idx.UpsertBook(bookIDs[i], versionTags[i], "epub", 10, collectors[i])
	}
	defer idx.Close()

	b.ReportAllocs()
	b.ResetTimer()
	for range b.N {
		plan := idx.PrepareQuery("量子纠缠倒排加速")
		hits := 0
		for i := range bookIDs {
			if idx.ClassifyBook(plan, bookIDs[i], versionTags[i]) == libraryIndexCandidate {
				hits++
			}
		}
		if hits != 10 {
			b.Fatalf("expected 10 candidate hits, got %d", hits)
		}
	}
}

func BenchmarkLibraryInvertedIndexQuery10KMiss(b *testing.B) {
	bookIDs, versionTags, collectors := buildBenchBooks10K()
	idx := newLibraryInvertedIndex("")
	for i := range bookIDs {
		idx.UpsertBook(bookIDs[i], versionTags[i], "epub", 10, collectors[i])
	}
	defer idx.Close()

	b.ReportAllocs()
	b.ResetTimer()
	for range b.N {
		plan := idx.PrepareQuery("全库绝不存在的冷门短语XYZ999")
		hits := 0
		for i := range bookIDs {
			if idx.ClassifyBook(plan, bookIDs[i], versionTags[i]) == libraryIndexCandidate {
				hits++
			}
		}
		if hits != 0 {
			b.Fatalf("expected 0 hits, got %d", hits)
		}
	}
}

func BenchmarkLibraryInvertedIndexQuery10KShortCN(b *testing.B) {
	bookIDs, versionTags, collectors := buildBenchBooks10K()
	idx := newLibraryInvertedIndex("")
	for i := range bookIDs {
		idx.UpsertBook(bookIDs[i], versionTags[i], "epub", 10, collectors[i])
	}
	defer idx.Close()

	b.ReportAllocs()
	b.ResetTimer()
	for range b.N {
		plan := idx.PrepareQuery("纠缠")
		hits := 0
		for i := range bookIDs {
			if idx.ClassifyBook(plan, bookIDs[i], versionTags[i]) == libraryIndexCandidate {
				hits++
			}
		}
		if hits != 10 {
			b.Fatalf("expected 10 hits, got %d", hits)
		}
	}
}

func BenchmarkLibraryInvertedIndexFlushAndReload10K(b *testing.B) {
	bookIDs, versionTags, collectors := buildBenchBooks10K()
	dir := b.TempDir()
	idx := newLibraryInvertedIndex(dir)
	for i := range bookIDs {
		idx.UpsertBook(bookIDs[i], versionTags[i], "epub", 10, collectors[i])
	}
	if err := idx.Flush(); err != nil {
		b.Fatal(err)
	}
	defer idx.Close()

	b.ReportAllocs()
	b.ResetTimer()
	for range b.N {
		idx.mu.Lock()
		idx.mutationSeq++
		idx.mu.Unlock()
		if err := idx.Flush(); err != nil {
			b.Fatal(err)
		}
		reloaded := newLibraryInvertedIndex(dir)
		if reloaded.Stats().ActiveBooks != len(bookIDs) {
			b.Fatalf("reloaded active books mismatch: %+v", reloaded.Stats())
		}
		_ = reloaded.Close()
	}
}
