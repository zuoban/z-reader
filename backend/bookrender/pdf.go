package bookrender

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"image"
	"image/jpeg"
	"image/png"
	"io"
	"math"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/klippa-app/go-pdfium"
	"github.com/klippa-app/go-pdfium/enums"
	"github.com/klippa-app/go-pdfium/requests"
	"github.com/klippa-app/go-pdfium/responses"
	"github.com/klippa-app/go-pdfium/webassembly"
	"github.com/tetratelabs/wazero"
	wazeroapi "github.com/tetratelabs/wazero/api"
	"github.com/tetratelabs/wazero/experimental"

	"z-reader/backend/telemetry"
)

const (
	pdfDefaultWidthPx        = 1200
	pdfHighDPIWidthPx        = 2000
	pdfCoverWidthPx          = 600
	pdfMaxImageDimension     = 2400
	pdfMaxPages              = 20000
	pdfDefaultPageWidth      = 612.0
	pdfDefaultPageHeight     = 792.0
	pdfInstanceTimeout       = 30 * time.Second
	pdfOperationTimeout      = 60 * time.Second
	pdfCoverOperationTimeout = 15 * time.Second
	pdfMaxMemoryPages        = 8192
	pdfPoolSize              = 4
	pdfMaxIdleDocs           = 3
	pdfMaxIdleDocsPerBook    = 2
	pdfIdleDocTTL            = 3 * time.Minute
	pdfSearchBatchSize       = 16
)

type pdfBookIDContextKey struct{}

// withPDFBookID tags ctx with bookID so parked idle PDFium sessions can be
// evicted per-book via purgeBook without altering existing method signatures.
func withPDFBookID(ctx context.Context, bookID string) context.Context {
	if bookID == "" {
		return ctx
	}
	if ctx == nil {
		ctx = context.Background()
	}
	return context.WithValue(ctx, pdfBookIDContextKey{}, bookID)
}

func pdfBookIDFromContext(ctx context.Context) string {
	if ctx == nil {
		return ""
	}
	bookID, _ := ctx.Value(pdfBookIDContextKey{}).(string)
	return bookID
}

func isValidPDFDim(v float64) bool {
	return !math.IsNaN(v) && !math.IsInf(v, 0) && v > 0
}

type pdfReaderSlot struct {
	r io.ReaderAt
}

// pdfSwappableReaderAt lets a cached PDFium document read from the active
// caller's file during a lease while holding zero file handles when idle.
type pdfSwappableReaderAt struct {
	slot atomic.Pointer[pdfReaderSlot]
}

func newPDFSwappableReaderAt(r io.ReaderAt) *pdfSwappableReaderAt {
	s := &pdfSwappableReaderAt{}
	s.bind(r)
	return s
}

func (s *pdfSwappableReaderAt) bind(r io.ReaderAt) {
	if r == nil {
		s.slot.Store(nil)
		return
	}
	s.slot.Store(&pdfReaderSlot{r: r})
}

func (s *pdfSwappableReaderAt) unbind() {
	s.slot.Store(nil)
}

func (s *pdfSwappableReaderAt) ReadAt(p []byte, off int64) (int, error) {
	slot := s.slot.Load()
	if slot == nil || slot.r == nil {
		return 0, io.EOF
	}
	return slot.r.ReadAt(p, off)
}

type pdfStatReaderAt interface {
	Stat() (os.FileInfo, error)
}

func inspectPDFReader(r io.ReaderAt, size int64) (os.FileInfo, bool) {
	sr, ok := r.(pdfStatReaderAt)
	if !ok {
		return nil, false
	}
	info, err := sr.Stat()
	if err != nil || info == nil || !info.Mode().IsRegular() {
		return nil, false
	}
	return info, size > 0 && info.Size() == size
}

func pdfSameFileVersion(a, b os.FileInfo) bool {
	if a == nil || b == nil {
		return false
	}
	return os.SameFile(a, b) && a.Size() == b.Size() && a.ModTime().Equal(b.ModTime())
}

// pdfIdleSession pairs a single PDFium WASM instance with the document handle it
// opened. Each session is exclusively leased by at most one goroutine at a time.
type pdfIdleSession struct {
	bookID    string
	info      os.FileInfo
	instance  pdfium.Pdfium
	doc       *responses.OpenDocument
	swappable *pdfSwappableReaderAt
	timer     *time.Timer
	opSeq     uint64
}

func sameIdleSessionOwner(a, b *pdfIdleSession) bool {
	if a == nil || b == nil {
		return false
	}
	if a.bookID != "" && b.bookID != "" && a.bookID == b.bookID {
		return true
	}
	if a.info != nil && b.info != nil && os.SameFile(a.info, b.info) {
		return true
	}
	return false
}

type pdfRuntime struct {
	initMu      sync.Mutex // serializes cold WASM pool init without blocking mu
	mu          sync.Mutex
	active      sync.WaitGroup
	pool        pdfium.Pool
	closed      bool
	searchSlots chan struct{}

	idle           []*pdfIdleSession // LRU at index 0, MRU at end
	activeOps      int               // active leases or in-flight pool acquisitions (not in idle)
	poolWaiters    int               // invariant: poolWaiters > 0 ==> len(idle) == 0
	searchInFlight int               // goroutines inside withSearchDocument (waiting or active)
	idleTTL        time.Duration
	maxIdleDocs    int
	maxIdlePerBook int
	compCacheDir   string
	diskCompCache  wazero.CompilationCache
	initPoolFn     func(compCacheDir string) (pdfium.Pool, wazero.CompilationCache, error)

	purgeSeq     uint64
	allPurgedAt  uint64
	bookPurgedAt map[string]uint64

	openCount  atomic.Int64
	reuseCount atomic.Int64
}

var pdfCompilationCache = wazero.NewCompilationCache()

type pdfPNGEncoderBufferPool struct {
	pool sync.Pool
}

func (p *pdfPNGEncoderBufferPool) Get() *png.EncoderBuffer {
	if v := p.pool.Get(); v != nil {
		return v.(*png.EncoderBuffer)
	}
	return nil
}

func (p *pdfPNGEncoderBufferPool) Put(b *png.EncoderBuffer) {
	if b != nil {
		p.pool.Put(b)
	}
}

var pdfPNGBufferPool pdfPNGEncoderBufferPool

func newPDFRuntime() *pdfRuntime {
	return newPDFRuntimeWithCacheDir("")
}

func newPDFRuntimeWithCacheDir(cacheDir string) *pdfRuntime {
	var compDir string
	if trimmed := strings.TrimSpace(cacheDir); trimmed != "" {
		compDir = filepath.Join(filepath.Clean(trimmed), "wazero-pdfium")
	}
	return &pdfRuntime{
		searchSlots:    make(chan struct{}, pdfPoolSize-1),
		idleTTL:        pdfIdleDocTTL,
		maxIdleDocs:    pdfMaxIdleDocs,
		maxIdlePerBook: pdfMaxIdleDocsPerBook,
		compCacheDir:   compDir,
	}
}

func initPDFiumPool(compCacheDir string) (pdfium.Pool, wazero.CompilationCache, error) {
	compCache := pdfCompilationCache
	var diskCompCache wazero.CompilationCache
	if compCacheDir != "" {
		if err := os.MkdirAll(compCacheDir, 0700); err == nil {
			if diskCache, cacheErr := wazero.NewCompilationCacheWithDir(compCacheDir); cacheErr == nil {
				diskCompCache = diskCache
				compCache = diskCache
			}
		}
	}
	pool, err := webassembly.Init(webassembly.Config{
		Context:      context.Background(),
		MinIdle:      0,
		MaxIdle:      pdfPoolSize,
		MaxTotal:     pdfPoolSize,
		ReuseWorkers: true,
		FSConfig:     wazero.NewFSConfig(),
		RuntimeConfig: wazero.NewRuntimeConfig().
			WithCoreFeatures(wazeroapi.CoreFeaturesV2 | experimental.CoreFeaturesExceptionHandling).
			WithCloseOnContextDone(true).
			WithMemoryLimitPages(pdfMaxMemoryPages).
			WithCompilationCache(compCache),
		Stdout: io.Discard,
		Stderr: io.Discard,
	})
	if err != nil {
		if diskCompCache != nil {
			_ = diskCompCache.Close(context.Background())
		}
		return nil, nil, fmt.Errorf("init pdfium webassembly pool: %w", err)
	}
	return pool, diskCompCache, nil
}

func (p *pdfRuntime) borrowRawPool() (pdfium.Pool, func(), error) {
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return nil, nil, fmt.Errorf("pdf renderer is closed")
	}
	if p.pool != nil {
		pool := p.pool
		p.active.Add(1)
		p.mu.Unlock()
		return pool, p.active.Done, nil
	}
	p.mu.Unlock()

	p.initMu.Lock()
	defer p.initMu.Unlock()

	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return nil, nil, fmt.Errorf("pdf renderer is closed")
	}
	if p.pool != nil {
		pool := p.pool
		p.active.Add(1)
		p.mu.Unlock()
		return pool, p.active.Done, nil
	}
	compCacheDir := p.compCacheDir
	initFn := p.initPoolFn
	p.mu.Unlock()

	if initFn == nil {
		initFn = initPDFiumPool
	}
	pool, diskCompCache, err := initFn(compCacheDir)
	if err != nil {
		return nil, nil, err
	}

	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		if pool != nil {
			_ = pool.Close()
		}
		if diskCompCache != nil {
			_ = diskCompCache.Close(context.Background())
		}
		return nil, nil, fmt.Errorf("pdf renderer is closed")
	}
	if p.pool != nil {
		existing := p.pool
		p.active.Add(1)
		p.mu.Unlock()
		if pool != nil {
			_ = pool.Close()
		}
		if diskCompCache != nil {
			_ = diskCompCache.Close(context.Background())
		}
		return existing, p.active.Done, nil
	}
	p.pool = pool
	p.diskCompCache = diskCompCache
	p.active.Add(1)
	p.mu.Unlock()
	return pool, p.active.Done, nil
}

// pdfManagedPool ensures direct pool callers cannot be starved by idle cached documents.
type pdfManagedPool struct {
	pdfium.Pool
	runtime *pdfRuntime
}

func (m pdfManagedPool) GetInstanceWithContext(ctx context.Context) (pdfium.Pdfium, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	p := m.runtime
	for {
		p.mu.Lock()
		if len(p.idle) > 0 {
			sess := popIdleAtLocked(&p.idle, 0)
			p.mu.Unlock()
			if inst := closeSessionDocForReuse(sess); inst != nil {
				return inst, nil
			}
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			continue
		}
		p.poolWaiters++
		p.mu.Unlock()

		inst, err := m.Pool.GetInstanceWithContext(ctx)
		p.mu.Lock()
		p.poolWaiters--
		p.mu.Unlock()
		return inst, err
	}
}

func (m pdfManagedPool) GetInstance(timeout time.Duration) (pdfium.Pdfium, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	return m.GetInstanceWithContext(ctx)
}

// borrowPool reserves the pool until release, even if the request has returned.
func (p *pdfRuntime) borrowPool() (pdfium.Pool, func(), error) {
	pool, release, err := p.borrowRawPool()
	if err != nil {
		return nil, nil, err
	}
	return pdfManagedPool{Pool: pool, runtime: p}, release, nil
}

func popIdleAtLocked(idle *[]*pdfIdleSession, idx int) *pdfIdleSession {
	s := *idle
	sess := s[idx]
	if sess.timer != nil {
		sess.timer.Stop()
		sess.timer = nil
	}
	copy(s[idx:], s[idx+1:])
	s[len(s)-1] = nil
	*idle = s[:len(s)-1]
	return sess
}

func closePDFSession(sess *pdfIdleSession) {
	if sess == nil {
		return
	}
	if sess.swappable != nil {
		sess.swappable.unbind()
	}
	if sess.instance != nil {
		if sess.doc != nil {
			_, _ = sess.instance.FPDF_CloseDocument(&requests.FPDF_CloseDocument{
				Document: sess.doc.Document,
			})
		}
		_ = sess.instance.Close()
	}
}

func closeSessionDocForReuse(sess *pdfIdleSession) pdfium.Pdfium {
	if sess == nil || sess.instance == nil {
		return nil
	}
	if sess.swappable != nil {
		sess.swappable.unbind()
	}
	if sess.doc != nil {
		if _, err := sess.instance.FPDF_CloseDocument(&requests.FPDF_CloseDocument{
			Document: sess.doc.Document,
		}); err != nil {
			_ = sess.instance.Close()
			return nil
		}
	}
	return sess.instance
}

func (p *pdfRuntime) decActiveOpsLocked(n int) {
	p.activeOps -= n
	if p.activeOps <= 0 {
		p.activeOps = 0
		p.allPurgedAt = 0
		clear(p.bookPurgedAt)
	}
}

func (p *pdfRuntime) closeEvictedSessions(evicted []*pdfIdleSession) {
	if len(evicted) == 0 {
		return
	}
	for _, sess := range evicted {
		closePDFSession(sess)
	}
	p.mu.Lock()
	p.decActiveOpsLocked(len(evicted))
	p.mu.Unlock()
}

func (p *pdfRuntime) expireSession(target *pdfIdleSession) {
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return
	}
	found := false
	for i, sess := range p.idle {
		if sess == target {
			popIdleAtLocked(&p.idle, i)
			found = true
			break
		}
	}
	if !found {
		p.mu.Unlock()
		return
	}
	p.activeOps++
	p.active.Add(1)
	p.mu.Unlock()

	defer p.active.Done()
	p.closeEvictedSessions([]*pdfIdleSession{target})
}

// purgeAll evicts and closes all idle cached PDF document sessions.
func (p *pdfRuntime) purgeAll() {
	if p == nil {
		return
	}
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return
	}
	p.purgeSeq++
	if p.activeOps > 0 {
		p.allPurgedAt = p.purgeSeq
	}
	if len(p.idle) == 0 {
		p.mu.Unlock()
		return
	}
	evicted := p.idle
	p.idle = nil
	for _, sess := range evicted {
		if sess.timer != nil {
			sess.timer.Stop()
			sess.timer = nil
		}
	}
	p.activeOps += len(evicted)
	p.active.Add(1)
	p.mu.Unlock()

	defer p.active.Done()
	p.closeEvictedSessions(evicted)
}

// purgeBook evicts and closes idle cached PDF sessions belonging to bookID.
// An empty bookID evicts all idle sessions.
func (p *pdfRuntime) purgeBook(bookID string) {
	if p == nil {
		return
	}
	if bookID == "" {
		p.purgeAll()
		return
	}
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return
	}
	p.purgeSeq++
	if p.activeOps > 0 {
		if p.bookPurgedAt == nil {
			p.bookPurgedAt = make(map[string]uint64)
		}
		p.bookPurgedAt[bookID] = p.purgeSeq
	}
	if len(p.idle) == 0 {
		p.mu.Unlock()
		return
	}
	var evicted []*pdfIdleSession
	kept := p.idle[:0]
	for _, sess := range p.idle {
		if sess.bookID == bookID {
			if sess.timer != nil {
				sess.timer.Stop()
				sess.timer = nil
			}
			evicted = append(evicted, sess)
		} else {
			kept = append(kept, sess)
		}
	}
	for i := len(kept); i < len(p.idle); i++ {
		p.idle[i] = nil
	}
	p.idle = kept
	if len(evicted) == 0 {
		p.mu.Unlock()
		return
	}
	p.activeOps += len(evicted)
	p.active.Add(1)
	p.mu.Unlock()

	defer p.active.Done()
	p.closeEvictedSessions(evicted)
}

// purgeFile evicts and closes idle cached PDF sessions matching info's file identity.
func (p *pdfRuntime) purgeFile(info os.FileInfo) {
	if p == nil || info == nil {
		return
	}
	p.mu.Lock()
	if p.closed || len(p.idle) == 0 {
		p.mu.Unlock()
		return
	}
	var evicted []*pdfIdleSession
	kept := p.idle[:0]
	for _, sess := range p.idle {
		if sess.info != nil && os.SameFile(sess.info, info) {
			if sess.timer != nil {
				sess.timer.Stop()
				sess.timer = nil
			}
			evicted = append(evicted, sess)
		} else {
			kept = append(kept, sess)
		}
	}
	for i := len(kept); i < len(p.idle); i++ {
		p.idle[i] = nil
	}
	p.idle = kept
	if len(evicted) == 0 {
		p.mu.Unlock()
		return
	}
	p.activeOps += len(evicted)
	p.active.Add(1)
	p.mu.Unlock()

	defer p.active.Done()
	p.closeEvictedSessions(evicted)
}

func (p *pdfRuntime) checkoutSessionLocked(
	info os.FileInfo,
	cacheable bool,
	isSearch bool,
) (hit *pdfIdleSession, evicted *pdfIdleSession, stale []*pdfIdleSession) {
	if len(p.idle) == 0 {
		return nil, nil, nil
	}

	if info != nil {
		kept := p.idle[:0]
		for _, sess := range p.idle {
			if sess.info != nil && os.SameFile(sess.info, info) &&
				!(cacheable && pdfSameFileVersion(sess.info, info)) {
				if sess.timer != nil {
					sess.timer.Stop()
					sess.timer = nil
				}
				stale = append(stale, sess)
				continue
			}
			kept = append(kept, sess)
		}
		for i := len(kept); i < len(p.idle); i++ {
			p.idle[i] = nil
		}
		p.idle = kept

		if cacheable {
			for i := len(p.idle) - 1; i >= 0; i-- {
				if pdfSameFileVersion(p.idle[i].info, info) {
					return popIdleAtLocked(&p.idle, i), nil, stale
				}
			}
		}
	}

	// Cache miss: reuse an already-evicted stale session's worker before evicting another doc.
	if len(stale) > 0 {
		return nil, stale[0], stale[1:]
	}

	// Reserve one worker outside idle caching for interactive page renders when
	// background search misses the cache; otherwise evict LRU at pool/idle limits.
	capacityLimit := pdfPoolSize
	if isSearch && pdfPoolSize > 1 {
		capacityLimit = pdfPoolSize - 1
	}
	if len(p.idle) > 0 && (p.activeOps+len(p.idle) >= capacityLimit || len(p.idle) >= p.maxIdleDocs) {
		return nil, popIdleAtLocked(&p.idle, 0), nil
	}
	return nil, nil, nil
}

func (p *pdfRuntime) acquireSession(
	ctx context.Context,
	opCtx context.Context,
	pool pdfium.Pool,
	info os.FileInfo,
	cacheable bool,
	isSearch bool,
) (*pdfIdleSession, pdfium.Pdfium, uint64, error) {
	for {
		p.mu.Lock()
		opSeq := p.purgeSeq
		hit, evicted, stale := p.checkoutSessionLocked(info, cacheable, isSearch)
		p.activeOps += 1 + len(stale)
		waiting := hit == nil && evicted == nil && len(p.idle) == 0
		if waiting {
			p.poolWaiters++
		}
		p.mu.Unlock()

		p.closeEvictedSessions(stale)
		if hit != nil {
			p.reuseCount.Add(1)
			return hit, hit.instance, opSeq, nil
		}
		if evicted != nil {
			if err := contextCancellationErr(ctx, opCtx); err != nil {
				closePDFSession(evicted)
				p.mu.Lock()
				p.decActiveOpsLocked(1)
				p.mu.Unlock()
				return nil, nil, 0, err
			}
			if inst := closeSessionDocForReuse(evicted); inst != nil {
				return nil, inst, opSeq, nil
			}
			p.mu.Lock()
			p.decActiveOpsLocked(1)
			p.mu.Unlock()
			if err := contextCancellationErr(ctx, opCtx); err != nil {
				return nil, nil, 0, err
			}
			continue
		}

		acquireCtx, cancel := context.WithTimeout(opCtx, pdfInstanceTimeout)
		startedAt := time.Now()
		inst, acqErr := pool.GetInstanceWithContext(acquireCtx)
		telemetry.Observe("pdfium_wait", time.Since(startedAt), 1)
		cancel()
		if acqErr != nil {
			p.mu.Lock()
			if waiting {
				p.poolWaiters--
			}
			p.decActiveOpsLocked(1)
			p.mu.Unlock()
			if ctxErr := contextCancellationErr(ctx, opCtx); ctxErr != nil {
				return nil, nil, 0, ctxErr
			}
			return nil, nil, 0, fmt.Errorf("acquire pdfium instance: %w", acqErr)
		}
		if waiting {
			p.mu.Lock()
			p.poolWaiters--
			p.mu.Unlock()
		}
		return nil, inst, opSeq, nil
	}
}

func (p *pdfRuntime) parkSession(sess *pdfIdleSession, isSearch bool) (bool, []*pdfIdleSession) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed || p.maxIdleDocs <= 0 || p.idleTTL <= 0 || p.poolWaiters > 0 {
		return false, nil
	}
	if p.allPurgedAt > sess.opSeq ||
		(sess.bookID != "" && p.bookPurgedAt[sess.bookID] > sess.opSeq) {
		return false, nil
	}
	// Concurrent multi-book searches thrash the bounded idle cache and consume
	// workers needed by queued searches or interactive page renders.
	if isSearch && p.searchInFlight > 1 {
		return false, nil
	}

	maxPerBook := p.maxIdlePerBook
	if maxPerBook <= 0 {
		maxPerBook = pdfMaxIdleDocsPerBook
	}
	if maxPerBook > p.maxIdleDocs {
		maxPerBook = p.maxIdleDocs
	}
	sameCount := 0
	for _, existing := range p.idle {
		if sameIdleSessionOwner(existing, sess) {
			sameCount++
		}
	}
	evictSame := max(0, sameCount-(maxPerBook-1))
	remainingAfterSame := len(p.idle) - evictSame
	evictGlobal := max(0, remainingAfterSame-(p.maxIdleDocs-1))
	idleAfter := len(p.idle) - evictSame - evictGlobal + 1

	// Never let idle caching consume the final worker slot in the pool.
	activeAfter := max(0, p.activeOps-1)
	if activeAfter+idleAfter >= pdfPoolSize {
		return false, nil
	}

	var evicted []*pdfIdleSession
	for sameCount >= maxPerBook {
		idx := -1
		for i, existing := range p.idle {
			if sameIdleSessionOwner(existing, sess) {
				idx = i
				break
			}
		}
		if idx < 0 {
			break
		}
		evicted = append(evicted, popIdleAtLocked(&p.idle, idx))
		sameCount--
	}
	for len(p.idle) >= p.maxIdleDocs {
		evicted = append(evicted, popIdleAtLocked(&p.idle, 0))
	}
	sess.timer = time.AfterFunc(p.idleTTL, func() {
		p.expireSession(sess)
	})
	p.idle = append(p.idle, sess)
	if len(evicted) == 0 {
		p.decActiveOpsLocked(1)
	} else {
		p.activeOps += len(evicted) - 1
	}
	return true, evicted
}

func (p *pdfRuntime) Close() error {
	p.mu.Lock()
	pool := p.pool
	p.pool = nil
	diskCompCache := p.diskCompCache
	p.diskCompCache = nil
	p.closed = true
	idle := p.idle
	p.idle = nil
	for _, sess := range idle {
		if sess.timer != nil {
			sess.timer.Stop()
			sess.timer = nil
		}
	}
	p.mu.Unlock()

	for _, sess := range idle {
		closePDFSession(sess)
	}
	p.active.Wait()
	var closeErr error
	if pool != nil {
		closeErr = pool.Close()
	}
	if diskCompCache != nil {
		if err := diskCompCache.Close(context.Background()); err != nil && closeErr == nil {
			closeErr = err
		}
	}
	return closeErr
}

func contextCancellationErr(parentCtx, opCtx context.Context) error {
	if err := parentCtx.Err(); err != nil {
		return err
	}
	return opCtx.Err()
}

func (p *pdfRuntime) withDocument(
	ctx context.Context,
	r io.ReaderAt,
	size int64,
	fn func(instance pdfium.Pdfium, doc *responses.OpenDocument) error,
) error {
	return p.withDocumentTimeout(ctx, pdfOperationTimeout, r, size, fn)
}

func (p *pdfRuntime) withDocumentTimeout(
	ctx context.Context,
	timeout time.Duration,
	r io.ReaderAt,
	size int64,
	fn func(instance pdfium.Pdfium, doc *responses.OpenDocument) error,
) error {
	return p.withDocumentTimeoutKill(ctx, timeout, r, size, func(instance pdfium.Pdfium, doc *responses.OpenDocument, _ func()) error {
		return fn(instance, doc)
	})
}

func (p *pdfRuntime) withDocumentTimeoutKill(
	ctx context.Context,
	timeout time.Duration,
	r io.ReaderAt,
	size int64,
	fn func(instance pdfium.Pdfium, doc *responses.OpenDocument, kill func()) error,
) error {
	return p.withDocumentMode(ctx, timeout, r, size, false, fn)
}

func (p *pdfRuntime) withDocumentMode(
	ctx context.Context,
	timeout time.Duration,
	r io.ReaderAt,
	size int64,
	isSearch bool,
	fn func(instance pdfium.Pdfium, doc *responses.OpenDocument, kill func()) error,
) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	pool, release, err := p.borrowRawPool()
	if err != nil {
		return err
	}
	defer release()

	opCtx, cancelOp := context.WithTimeout(ctx, timeout)
	defer cancelOp()
	if err := contextCancellationErr(ctx, opCtx); err != nil {
		return err
	}

	info, cacheable := inspectPDFReader(r, size)
	hit, instance, opSeq, err := p.acquireSession(ctx, opCtx, pool, info, cacheable, isSearch)
	if err != nil {
		return err
	}

	done := make(chan struct{})
	watchDone := make(chan struct{})
	var killed atomic.Bool
	var killOnce sync.Once
	killInstance := func() {
		killOnce.Do(func() {
			killed.Store(true)
			_ = instance.Kill()
		})
	}
	go func() {
		defer close(watchDone)
		select {
		case <-opCtx.Done():
			killInstance()
		case <-done:
		}
	}()
	var stopWatchOnce sync.Once
	stopWatcher := func() {
		stopWatchOnce.Do(func() {
			close(done)
			<-watchDone
		})
	}

	var (
		doc       *responses.OpenDocument
		swappable *pdfSwappableReaderAt
		parked    bool
	)
	if hit != nil {
		doc = hit.doc
		swappable = hit.swappable
	}

	defer func() {
		stopWatcher()
		if swappable != nil {
			swappable.unbind()
		}
		if parked {
			return
		}
		if doc != nil {
			_, _ = instance.FPDF_CloseDocument(&requests.FPDF_CloseDocument{
				Document: doc.Document,
			})
		}
		if !killed.Load() {
			_ = instance.Close()
		}
		p.mu.Lock()
		p.decActiveOpsLocked(1)
		p.mu.Unlock()
	}()

	if err := contextCancellationErr(ctx, opCtx); err != nil {
		return err
	}
	if hit != nil {
		swappable.bind(r)
	} else {
		reader := r
		if _, isBytes := r.(*bytes.Reader); !isBytes && r != nil {
			swappable = newPDFSwappableReaderAt(r)
			reader = swappable
		}
		sr := io.NewSectionReader(newPDFBufferedReaderAt(reader, size), 0, size)
		p.openCount.Add(1)
		opened, openErr := instance.OpenDocument(&requests.OpenDocument{
			FileReader:     sr,
			FileReaderSize: size,
		})
		if openErr != nil {
			if ctxErr := contextCancellationErr(ctx, opCtx); ctxErr != nil {
				return ctxErr
			}
			return fmt.Errorf("open pdf document: %w", openErr)
		}
		doc = opened
	}

	// Context cancellation or timeout triggers Kill() via the watcher above.
	if err := contextCancellationErr(ctx, opCtx); err != nil {
		return err
	}
	fnErr := fn(instance, doc, killInstance)

	// Stop the watcher and detach the caller's file handle before parking so
	// neither late cancellation nor idle caching can retain or kill the session.
	stopWatcher()
	if swappable != nil {
		swappable.unbind()
	}
	ctxErr := contextCancellationErr(ctx, opCtx)

	if cacheable && doc != nil && swappable != nil && !killed.Load() && ctxErr == nil &&
		(fnErr == nil || errors.Is(fnErr, ErrPageNotFound)) {
		bookID := pdfBookIDFromContext(ctx)
		if bookID == "" && hit != nil {
			bookID = hit.bookID
		}
		sess := &pdfIdleSession{
			bookID:    bookID,
			info:      info,
			instance:  instance,
			doc:       doc,
			swappable: swappable,
			opSeq:     opSeq,
		}
		var evicted []*pdfIdleSession
		parked, evicted = p.parkSession(sess, isSearch)
		p.closeEvictedSessions(evicted)
	}

	if ctxErr != nil {
		return ctxErr
	}
	return fnErr
}

func (p *pdfRuntime) withSearchDocument(
	ctx context.Context,
	r io.ReaderAt,
	size int64,
	fn func(instance pdfium.Pdfium, doc *responses.OpenDocument) error,
) error {
	if ctx == nil {
		ctx = context.Background()
	}
	p.mu.Lock()
	p.searchInFlight++
	p.mu.Unlock()
	defer func() {
		p.mu.Lock()
		p.searchInFlight--
		p.mu.Unlock()
	}()
	select {
	case p.searchSlots <- struct{}{}:
		defer func() { <-p.searchSlots }()
	case <-ctx.Done():
		return ctx.Err()
	}
	return p.withDocumentMode(ctx, pdfOperationTimeout, r, size, true, func(instance pdfium.Pdfium, doc *responses.OpenDocument, _ func()) error {
		return fn(instance, doc)
	})
}

const (
	pdfReadBlockSize  = 64 * 1024
	pdfReadBlockCount = 32
)

// pdfBufferedReaderAt coalesces PDFium's small random reads into 16 KiB cached blocks.
// It is scoped to a single OpenDocument session and therefore needs no mutex.
type pdfBufferedReaderAt struct {
	r      io.ReaderAt
	size   int64
	blocks [pdfReadBlockCount]pdfReadBlock
	clock  uint64
}

type pdfReadBlock struct {
	valid   bool
	offset  int64
	lastUse uint64
	data    []byte
}

func newPDFBufferedReaderAt(r io.ReaderAt, size int64) io.ReaderAt {
	if r == nil || size <= 0 {
		return r
	}
	if _, isBytes := r.(*bytes.Reader); isBytes {
		return r
	}
	return &pdfBufferedReaderAt{r: r, size: size}
}

func (b *pdfBufferedReaderAt) ReadAt(p []byte, off int64) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	if off < 0 {
		return 0, io.EOF
	}
	if off >= b.size {
		return 0, io.EOF
	}
	if len(p) >= pdfReadBlockSize*2 {
		return b.r.ReadAt(p, off)
	}
	total := 0
	for total < len(p) {
		pos := off + int64(total)
		if pos >= b.size {
			return total, io.EOF
		}
		blockOff := (pos / pdfReadBlockSize) * pdfReadBlockSize
		block, err := b.loadBlock(blockOff)
		if len(block) == 0 {
			if total > 0 && err == io.EOF {
				return total, io.EOF
			}
			return total, err
		}
		inBlock := int(pos - blockOff)
		if inBlock >= len(block) {
			return total, io.EOF
		}
		n := copy(p[total:], block[inBlock:])
		total += n
		if inBlock+n < pdfReadBlockSize && blockOff+int64(len(block)) >= b.size {
			if total < len(p) {
				return total, io.EOF
			}
			return total, nil
		}
		if err != nil && err != io.EOF {
			return total, err
		}
	}
	return total, nil
}

func (b *pdfBufferedReaderAt) loadBlock(blockOff int64) ([]byte, error) {
	b.clock++
	evictIdx := 0
	for i := range b.blocks {
		blk := &b.blocks[i]
		if blk.valid && blk.offset == blockOff {
			blk.lastUse = b.clock
			return blk.data, nil
		}
		if !blk.valid || (b.blocks[evictIdx].valid && blk.lastUse < b.blocks[evictIdx].lastUse) {
			evictIdx = i
		}
	}
	blk := &b.blocks[evictIdx]
	want := int(min(int64(pdfReadBlockSize), b.size-blockOff))
	if cap(blk.data) < want {
		blk.data = make([]byte, want)
	} else {
		blk.data = blk.data[:want]
	}
	n, err := b.r.ReadAt(blk.data, blockOff)
	if n == 0 {
		blk.valid = false
		return nil, err
	}
	blk.data = blk.data[:n]
	blk.offset = blockOff
	blk.lastUse = b.clock
	blk.valid = true
	return blk.data, err
}

func quantizePDFWidth(requested int) int {
	if requested > 1400 {
		return pdfHighDPIWidthPx
	}
	return pdfDefaultWidthPx
}

func (p *pdfRuntime) extractManifestFromDoc(
	ctx context.Context,
	instance pdfium.Pdfium,
	doc *responses.OpenDocument,
	bookID, contentHash, fallbackTitle, fallbackAuthor string,
) (*BookManifest, error) {
	countRes, err := instance.FPDF_GetPageCount(&requests.FPDF_GetPageCount{
		Document: doc.Document,
	})
	if err != nil {
		return nil, fmt.Errorf("pdf page count: %w", err)
	}
	numPages := countRes.PageCount
	if numPages <= 0 {
		return nil, fmt.Errorf("pdf has no pages")
	}
	if numPages > pdfMaxPages {
		return nil, fmt.Errorf("pdf page count %d exceeds limit %d", numPages, pdfMaxPages)
	}

	sections := make([]ManifestSection, numPages)
	for i := range numPages {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		w, h := pdfDefaultPageWidth, pdfDefaultPageHeight
		if sz, szErr := instance.FPDF_GetPageSizeByIndex(&requests.FPDF_GetPageSizeByIndex{
			Document: doc.Document,
			Index:    i,
		}); szErr == nil && sz != nil && isValidPDFDim(sz.Width) && isValidPDFDim(sz.Height) {
			w = sz.Width
			h = sz.Height
		}
		sections[i] = ManifestSection{
			Index:  i,
			ID:     fmt.Sprintf("page-%d", i),
			Label:  fmt.Sprintf("第 %d 页", i+1),
			Weight: 1000,
			Linear: true,
			Width:  w,
			Height: h,
		}
	}
	totalWeight := int64(numPages) * 1000
	assignSectionFractions(sections, totalWeight)

	var toc []ManifestTOCItem
	if bmRes, bmErr := instance.GetBookmarks(&requests.GetBookmarks{
		Document: doc.Document,
	}); bmErr == nil && bmRes != nil {
		toc = convertPDFBookmarks(bmRes.Bookmarks, numPages)
	}
	if toc == nil {
		toc = []ManifestTOCItem{}
	}

	return &BookManifest{
		BookID:      bookID,
		ContentHash: contentHash,
		Format:      "pdf",
		Mode:        ModePaged,
		Title:       fallbackTitle,
		Author:      fallbackAuthor,
		Dir:         "ltr",
		TotalWeight: totalWeight,
		TOC:         toc,
		Sections:    sections,
	}, nil
}

func (p *pdfRuntime) buildManifest(
	ctx context.Context,
	r io.ReaderAt,
	size int64,
	bookID, contentHash, fallbackTitle, fallbackAuthor string,
) (*BookManifest, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	ctx = withPDFBookID(ctx, bookID)
	var manifest *BookManifest
	err := p.withDocument(ctx, r, size, func(instance pdfium.Pdfium, doc *responses.OpenDocument) error {
		var buildErr error
		manifest, buildErr = p.extractManifestFromDoc(ctx, instance, doc, bookID, contentHash, fallbackTitle, fallbackAuthor)
		return buildErr
	})
	if err != nil {
		return nil, err
	}
	return manifest, nil
}

func (p *pdfRuntime) buildManifestAndCover(
	ctx context.Context,
	r io.ReaderAt,
	size int64,
	bookID, contentHash, fallbackTitle, fallbackAuthor string,
) (*BookManifest, []byte, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	ctx = withPDFBookID(ctx, bookID)
	var (
		manifest *BookManifest
		cover    []byte
		coverErr error
	)
	err := p.withDocumentTimeoutKill(ctx, pdfOperationTimeout, r, size, func(instance pdfium.Pdfium, doc *responses.OpenDocument, kill func()) error {
		var buildErr error
		manifest, buildErr = p.extractManifestFromDoc(ctx, instance, doc, bookID, contentHash, fallbackTitle, fallbackAuthor)
		if buildErr != nil {
			return buildErr
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		coverCtx, cancel := context.WithTimeout(ctx, pdfCoverOperationTimeout)
		defer cancel()
		var coverKilled atomic.Bool
		coverDone := make(chan struct{})
		coverWatchDone := make(chan struct{})
		go func() {
			defer close(coverWatchDone)
			select {
			case <-coverCtx.Done():
				coverKilled.Store(true)
				kill()
			case <-coverDone:
			}
		}()
		first := manifest.Sections[0]
		cover, coverErr = p.renderPageFromDoc(coverCtx, instance, doc, 0, pdfCoverWidthPx, first.Width, first.Height)
		close(coverDone)
		<-coverWatchDone
		if coverKilled.Load() {
			cover = nil
			if coverErr == nil {
				coverErr = coverCtx.Err()
			}
		}
		return nil
	})
	if err != nil {
		return nil, nil, err
	}
	if coverErr != nil {
		cover = nil
	}
	return manifest, cover, coverErr
}

func convertPDFBookmarks(items []responses.GetBookmarksBookmark, numPages int) []ManifestTOCItem {
	var out []ManifestTOCItem
	for _, item := range items {
		sub := convertPDFBookmarks(item.Children, numPages)
		label := strings.TrimSpace(collapseInlineWhitespace(item.Title))
		pageIdx := -1
		if item.DestInfo != nil {
			pageIdx = item.DestInfo.PageIndex
		} else if item.ActionInfo != nil && item.ActionInfo.DestInfo != nil {
			pageIdx = item.ActionInfo.DestInfo.PageIndex
		}
		if (pageIdx < 0 || pageIdx >= numPages) && len(sub) > 0 {
			pageIdx = sub[0].Section
		}
		if label == "" || pageIdx < 0 || pageIdx >= numPages {
			if len(sub) > 0 {
				out = append(out, sub...)
			}
			continue
		}
		out = append(out, ManifestTOCItem{
			Label:    label,
			Href:     fmt.Sprintf("zr:v1:page=%d", pageIdx),
			Section:  pageIdx,
			Subitems: sub,
		})
	}
	return out
}

// DetectImageContentType inspects magic bytes to distinguish JPEG and PNG page images.
func DetectImageContentType(data []byte) string {
	if len(data) >= 3 && data[0] == 0xff && data[1] == 0xd8 && data[2] == 0xff {
		return "image/jpeg"
	}
	return "image/png"
}

func validCachedPageImage(data []byte) bool {
	if len(data) >= 4 && data[0] == 0xff && data[1] == 0xd8 && data[2] == 0xff {
		if data[len(data)-2] != 0xff || data[len(data)-1] != 0xd9 {
			return false
		}
		cfg, err := jpeg.DecodeConfig(bytes.NewReader(data))
		return err == nil && cfg.Width > 0 && cfg.Height > 0 &&
			cfg.Width <= pdfMaxImageDimension && cfg.Height <= pdfMaxImageDimension
	}
	const pngEnd = "\x00\x00\x00\x00IEND\xaeB`\x82"
	if !bytes.HasSuffix(data, []byte(pngEnd)) {
		return false
	}
	cfg, err := png.DecodeConfig(bytes.NewReader(data))
	return err == nil && cfg.Width > 0 && cfg.Height > 0 &&
		cfg.Width <= pdfMaxImageDimension && cfg.Height <= pdfMaxImageDimension
}

// shouldEncodePDFPageJPEG samples a lightweight grid across the rendered page to
// identify photographic/scanned pages where JPEG Q86 is 4x-12x smaller and 3x-8x
// faster to encode than PNG, while keeping flat vector/text pages razor-sharp PNG.
func shouldEncodePDFPageJPEG(img image.Image) bool {
	rgba, ok := img.(*image.RGBA)
	if !ok {
		return false
	}
	b := rgba.Bounds()
	w, h := b.Dx(), b.Dy()
	if w < 128 || h < 128 {
		return false
	}
	stepX := max(1, w/48)
	stepY := max(1, h/48)
	var seen [4096]uint8
	var midLuma [64]uint16
	distinct := 0
	total := 0
	midTone := 0
	for y := b.Min.Y; y < b.Max.Y; y += stepY {
		row := rgba.Pix[(y-b.Min.Y)*rgba.Stride:]
		for x := b.Min.X; x < b.Max.X; x += stepX {
			off := (x - b.Min.X) * 4
			r, g, bl := row[off], row[off+1], row[off+2]
			total++
			if !((r >= 245 && g >= 245 && bl >= 245) || (r <= 18 && g <= 18 && bl <= 18)) {
				midTone++
				luma := (int(r) + 2*int(g) + int(bl)) >> 4
				if midLuma[luma] < math.MaxUint16 {
					midLuma[luma]++
				}
			}
			bucket := (int(r>>4) << 8) | (int(g>>4) << 4) | int(bl>>4)
			if seen[bucket] == 0 {
				seen[bucket] = 1
				distinct++
			}
		}
	}
	if total == 0 || midTone*100/total < 15 {
		return false
	}
	if distinct >= 24 {
		return true
	}
	// Pure grayscale photos and scans can occupy at most 16 diagonal 4-bit RGB
	// buckets (r == g == bl). Detect continuous-tone grayscale via populated
	// 6-bit luma bins while keeping flat gray vector fills/tables with AA edges
	// encoded as lossless PNG.
	minBin := max(4, total/512)
	populatedLuma := 0
	for _, count := range midLuma {
		if int(count) >= minBin {
			populatedLuma++
		}
	}
	return populatedLuma >= 16
}

func (p *pdfRuntime) renderPageImage(
	ctx context.Context,
	r io.ReaderAt,
	size int64,
	pageIndex int,
	targetWidth int,
) ([]byte, error) {
	return p.renderPageWithWidth(ctx, pdfOperationTimeout, r, size, pageIndex, quantizePDFWidth(targetWidth))
}

func (p *pdfRuntime) renderCover(
	ctx context.Context,
	r io.ReaderAt,
	size int64,
) ([]byte, error) {
	return p.renderPageWithWidth(ctx, pdfCoverOperationTimeout, r, size, 0, pdfCoverWidthPx)
}

func (p *pdfRuntime) renderPageFromDoc(
	ctx context.Context,
	instance pdfium.Pdfium,
	doc *responses.OpenDocument,
	pageIndex, widthPx int,
	pageW, pageH float64,
) ([]byte, error) {
	if !isValidPDFDim(pageW) || !isValidPDFDim(pageH) {
		pageW, pageH = pdfDefaultPageWidth, pdfDefaultPageHeight
	}
	wPx := max(1, min(widthPx, pdfMaxImageDimension))
	hPx := int(math.Round(float64(wPx) * (pageH / pageW)))
	if hPx > pdfMaxImageDimension {
		hPx = pdfMaxImageDimension
		wPx = int(math.Round(float64(hPx) * (pageW / pageH)))
	}
	if wPx > pdfMaxImageDimension {
		wPx = pdfMaxImageDimension
		hPx = int(math.Round(float64(wPx) * (pageH / pageW)))
	}
	wPx = max(1, wPx)
	hPx = max(1, hPx)

	if err := ctx.Err(); err != nil {
		return nil, err
	}
	rendered, err := instance.RenderPageInPixels(&requests.RenderPageInPixels{
		Document: &doc.Document,
		Page: requests.Page{
			ByIndex: &requests.PageByIndex{
				Document: doc.Document,
				Index:    pageIndex,
			},
		},
		Width:       wPx,
		Height:      hPx,
		RenderFlags: enums.FPDF_RENDER_FLAG_ANNOT,
	})
	if err != nil {
		return nil, fmt.Errorf("render pdf page %d: %w", pageIndex, err)
	}
	defer rendered.Cleanup()
	if err := ctx.Err(); err != nil {
		return nil, err
	}

	img := rendered.Result.RenderedImage
	if img == nil {
		img = rendered.Result.Image
	}
	if img == nil {
		return nil, fmt.Errorf("pdfium returned empty image for page %d", pageIndex)
	}

	var buf bytes.Buffer
	if shouldEncodePDFPageJPEG(img) {
		if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: 86}); err != nil {
			return nil, fmt.Errorf("encode pdf page %d jpeg: %w", pageIndex, err)
		}
		return buf.Bytes(), nil
	}
	encoder := png.Encoder{
		CompressionLevel: png.BestSpeed,
		BufferPool:       &pdfPNGBufferPool,
	}
	if err := encoder.Encode(&buf, img); err != nil {
		return nil, fmt.Errorf("encode pdf page %d png: %w", pageIndex, err)
	}
	return buf.Bytes(), nil
}

func (p *pdfRuntime) renderPageWithWidth(
	ctx context.Context,
	timeout time.Duration,
	r io.ReaderAt,
	size int64,
	pageIndex int,
	widthPx int,
) ([]byte, error) {
	var encoded []byte
	err := p.withDocumentTimeout(ctx, timeout, r, size, func(instance pdfium.Pdfium, doc *responses.OpenDocument) error {
		countRes, err := instance.FPDF_GetPageCount(&requests.FPDF_GetPageCount{
			Document: doc.Document,
		})
		if err != nil {
			return err
		}
		if pageIndex < 0 || pageIndex >= countRes.PageCount {
			return ErrPageNotFound
		}
		if err := ctx.Err(); err != nil {
			return err
		}

		sz, err := instance.FPDF_GetPageSizeByIndex(&requests.FPDF_GetPageSizeByIndex{
			Document: doc.Document,
			Index:    pageIndex,
		})
		pageW, pageH := pdfDefaultPageWidth, pdfDefaultPageHeight
		if err == nil && sz != nil && isValidPDFDim(sz.Width) && isValidPDFDim(sz.Height) {
			pageW, pageH = sz.Width, sz.Height
		}

		encoded, err = p.renderPageFromDoc(ctx, instance, doc, pageIndex, widthPx, pageW, pageH)
		return err
	})
	if err != nil {
		return nil, err
	}
	return encoded, nil
}

func (p *pdfRuntime) extractPageText(
	ctx context.Context,
	r io.ReaderAt,
	size int64,
	pageIndex int,
) (*RenderedPDFPageText, error) {
	var result *RenderedPDFPageText
	err := p.withDocument(ctx, r, size, func(instance pdfium.Pdfium, doc *responses.OpenDocument) error {
		var extractErr error
		result, extractErr = extractPageTextFromDoc(ctx, instance, doc, pageIndex)
		return extractErr
	})
	if err != nil {
		return nil, err
	}
	return result, nil
}

const pdfMaxPlainTextChars = 256 * 1024

var errPDFSearchPageTooLarge = fmt.Errorf("PDF page exceeds plain text prefilter limit")

func extractPagePlainTextFromDoc(
	instance pdfium.Pdfium,
	doc *responses.OpenDocument,
	pageIndex int,
) (string, error) {
	textPage, err := instance.FPDFText_LoadPage(&requests.FPDFText_LoadPage{
		Page: requests.Page{
			ByIndex: &requests.PageByIndex{
				Document: doc.Document,
				Index:    pageIndex,
			},
		},
	})
	if err != nil {
		return "", err
	}
	defer func() {
		_, _ = instance.FPDFText_ClosePage(&requests.FPDFText_ClosePage{
			TextPage: textPage.TextPage,
		})
	}()

	countRes, err := instance.FPDFText_CountChars(&requests.FPDFText_CountChars{
		TextPage: textPage.TextPage,
	})
	if err != nil {
		return "", err
	}
	if countRes.Count <= 0 {
		return "", nil
	}
	// A partial page cannot safely rule out matches or populate the plain-text cache.
	if countRes.Count > pdfMaxPlainTextChars {
		return "", errPDFSearchPageTooLarge
	}
	textRes, err := instance.FPDFText_GetText(&requests.FPDFText_GetText{
		TextPage:   textPage.TextPage,
		StartIndex: 0,
		Count:      countRes.Count,
	})
	if err != nil {
		return "", err
	}
	return textRes.Text, nil
}

func extractPageTextFromDoc(
	ctx context.Context,
	instance pdfium.Pdfium,
	doc *responses.OpenDocument,
	pageIndex int,
) (*RenderedPDFPageText, error) {
	countRes, err := instance.FPDF_GetPageCount(&requests.FPDF_GetPageCount{
		Document: doc.Document,
	})
	if err != nil {
		return nil, err
	}
	return extractPageTextFromDocWithCount(ctx, instance, doc, pageIndex, countRes.PageCount)
}

func extractPageTextFromDocWithCount(
	ctx context.Context,
	instance pdfium.Pdfium,
	doc *responses.OpenDocument,
	pageIndex int,
	pageCount int,
) (*RenderedPDFPageText, error) {
	if pageIndex < 0 || pageIndex >= pageCount {
		return nil, ErrPageNotFound
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}

	sz, err := instance.FPDF_GetPageSizeByIndex(&requests.FPDF_GetPageSizeByIndex{
		Document: doc.Document,
		Index:    pageIndex,
	})
	pageW, pageH := pdfDefaultPageWidth, pdfDefaultPageHeight
	if err == nil && sz != nil && isValidPDFDim(sz.Width) && isValidPDFDim(sz.Height) {
		pageW, pageH = sz.Width, sz.Height
	}

	if err := ctx.Err(); err != nil {
		return nil, err
	}
	structured, err := instance.GetPageTextStructured(&requests.GetPageTextStructured{
		Page: requests.Page{
			ByIndex: &requests.PageByIndex{
				Document: doc.Document,
				Index:    pageIndex,
			},
		},
		Mode: requests.GetPageTextStructuredModeRects,
	})
	if err != nil {
		return nil, fmt.Errorf("extract pdf page %d text: %w", pageIndex, err)
	}

	if err := ctx.Err(); err != nil {
		return nil, err
	}
	spans := make([]PDFTextSpan, 0, len(structured.Rects))
	for _, rect := range structured.Rects {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if rect == nil || strings.TrimSpace(rect.Text) == "" {
			continue
		}
		// PDF point coordinates originate at bottom-left (Top > Bottom).
		pt := rect.PointPosition
		yHigh := math.Max(pt.Top, pt.Bottom)
		yLow := math.Min(pt.Top, pt.Bottom)
		left := roundCoord4(clamp01(math.Min(pt.Left, pt.Right) / pageW))
		top := roundCoord4(clamp01((pageH - yHigh) / pageH))
		width := roundCoord4(clamp01(math.Abs(pt.Right-pt.Left) / pageW))
		height := roundCoord4(clamp01((yHigh - yLow) / pageH))
		spans = append(spans, PDFTextSpan{
			Index:  len(spans),
			Text:   rect.Text,
			Left:   left,
			Top:    top,
			Width:  width,
			Height: height,
		})
	}

	return &RenderedPDFPageText{
		Page:   pageIndex,
		Width:  pageW,
		Height: pageH,
		Spans:  spans,
	}, nil
}

func roundCoord4(v float64) float64 {
	return math.Round(v*10000) / 10000
}

func clamp01(v float64) float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) || v < 0 {
		return 0
	}
	if v > 1 {
		return 1
	}
	return v
}
