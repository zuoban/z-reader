package bookrender

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/klippa-app/go-pdfium"
	"github.com/klippa-app/go-pdfium/requests"
	"github.com/klippa-app/go-pdfium/responses"
	"github.com/tetratelabs/wazero"

	"z-reader/backend/models"
	"z-reader/backend/telemetry"
)

func buildTestTwoPagePDF(t *testing.T) string {
	t.Helper()
	stream1 := "BT /F1 18 Tf 72 700 Td (Hello PDF Page 1 Top) Tj ET"
	stream2 := "BT /F1 18 Tf 72 100 Td (Hello PDF Page 2 Bottom) Tj ET"

	objects := []string{
		`<< /Type /Catalog /Pages 2 0 R >>`,
		`<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>`,
		`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>`,
		`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 7 0 R >>`,
		`<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>`,
		fmt.Sprintf("<< /Length %d >>\nstream\n%s\nendstream", len(stream1), stream1),
		fmt.Sprintf("<< /Length %d >>\nstream\n%s\nendstream", len(stream2), stream2),
	}

	var buf bytes.Buffer
	buf.WriteString("%PDF-1.4\n")
	offsets := make([]int, len(objects))
	for i, obj := range objects {
		offsets[i] = buf.Len()
		fmt.Fprintf(&buf, "%d 0 obj\n%s\nendobj\n", i+1, obj)
	}
	xref := buf.Len()
	fmt.Fprintf(&buf, "xref\n0 %d\n0000000000 65535 f \n", len(objects)+1)
	for _, off := range offsets {
		fmt.Fprintf(&buf, "%010d 00000 n \n", off)
	}
	fmt.Fprintf(&buf, "trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n", len(objects)+1, xref)

	p := filepath.Join(t.TempDir(), "sample.pdf")
	if err := os.WriteFile(p, buf.Bytes(), 0600); err != nil {
		t.Fatalf("write pdf: %v", err)
	}
	return p
}

func testPDFPageSource(t *testing.T, path string) PDFPageSource {
	t.Helper()
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	return PDFPageSource{Info: info, Open: func() (*os.File, error) { return os.Open(path) }}
}

func TestPDFEngineManifestImageTextCoordinatesAndSearch(t *testing.T) {
	pdfPath := buildTestTwoPagePDF(t)
	engine := NewEngine(t.TempDir(), 64*1024*1024)
	defer engine.Close()

	f, err := os.Open(pdfPath)
	if err != nil {
		t.Fatalf("open pdf: %v", err)
	}
	defer f.Close()

	book := &models.Book{
		ID:          "pdf-1",
		Title:       "Sample PDF",
		Author:      "PDF Author",
		Format:      "pdf",
		ContentHash: "pdfhash123456789",
	}

	manifest, err := engine.GetManifest(book, f)
	if err != nil {
		t.Fatalf("GetManifest: %v", err)
	}
	if manifest.Mode != ModePaged || len(manifest.Sections) != 2 {
		t.Fatalf("unexpected PDF manifest: %+v", manifest)
	}
	if manifest.Sections[0].Width < 600 || manifest.Sections[0].Height < 780 {
		t.Fatalf("unexpected PDF page dimensions: %+v", manifest.Sections[0])
	}

	source := testPDFPageSource(t, pdfPath)
	imgBytes, etag, err := engine.GetPDFPageImage(t.Context(), book, source, 0, 1200)
	if err != nil {
		t.Fatalf("GetPDFPageImage(0): %v", err)
	}
	if etag == "" {
		t.Fatal("expected non-empty ETag")
	}
	cfg, err := png.DecodeConfig(bytes.NewReader(imgBytes))
	if err != nil {
		t.Fatalf("decode rendered PNG: %v", err)
	}
	if cfg.Width <= 0 || cfg.Height <= 0 {
		t.Fatalf("invalid rendered PNG dimensions: %dx%d", cfg.Width, cfg.Height)
	}

	// Verify top-left coordinate normalization:
	// Page 0 text is placed at PDF y=700 (near top of 792pt page -> top < 0.25).
	// Page 1 text is placed at PDF y=100 (near bottom of 792pt page -> top > 0.75).
	text0, _, err := engine.GetPDFPageText(t.Context(), book, source, 0)
	if err != nil {
		t.Fatalf("GetPDFPageText(0): %v", err)
	}
	if len(text0.Spans) == 0 || !strings.Contains(text0.Spans[0].Text, "Hello PDF Page 1 Top") {
		t.Fatalf("unexpected page 0 text spans: %+v", text0.Spans)
	}
	if text0.Spans[0].Top > 0.3 {
		t.Fatalf("page 0 text expected near top (Top <= 0.3), got Top=%f", text0.Spans[0].Top)
	}

	text1, _, err := engine.GetPDFPageText(t.Context(), book, source, 1)
	if err != nil {
		t.Fatalf("GetPDFPageText(1): %v", err)
	}
	if len(text1.Spans) == 0 || !strings.Contains(text1.Spans[0].Text, "Hello PDF Page 2 Bottom") {
		t.Fatalf("unexpected page 1 text spans: %+v", text1.Spans)
	}
	if text1.Spans[0].Top < 0.7 {
		t.Fatalf("page 1 text expected near bottom (Top >= 0.7), got Top=%f", text1.Spans[0].Top)
	}

	// Search across PDF text layers.
	var matchedCFI string
	if err := engine.SearchContent(context.Background(), book, f, "Page 2 Bottom", func(ev ContentSearchEvent) error {
		if ev.Type == "results" && len(ev.Items) > 0 {
			matchedCFI = ev.Items[0].CFI
		}
		return nil
	}); err != nil {
		t.Fatalf("SearchContent PDF: %v", err)
	}
	if !strings.HasPrefix(matchedCFI, "zr:v1:page=1&blk=0&") {
		t.Fatalf("unexpected PDF search locator: %q", matchedCFI)
	}
}

func TestPDFRebuildsDamagedCacheEntries(t *testing.T) {
	engine := NewEngine(t.TempDir(), 64*1024*1024)
	defer engine.Close()
	path := buildTestTwoPagePDF(t)
	source := testPDFPageSource(t, path)
	book := &models.Book{ID: "rebuild", Format: "pdf"}
	key := bookCacheKey(book.ID, "", source.Info.Size(), source.Info.ModTime())
	const imageName = "pdf-p0-w1200.png"
	if err := engine.cache.WriteBytes(key, imageName, []byte("\x89PNG\r\n\x1a\n")); err != nil {
		t.Fatal(err)
	}
	data, _, err := engine.GetPDFPageImage(t.Context(), book, source, 0, 1200)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := png.DecodeConfig(bytes.NewReader(data)); err != nil {
		t.Fatalf("image not rebuilt: %v", err)
	}
	if err := engine.cache.WriteBytes(key, "pdf-p0-text.json",
		[]byte(`{"width":200,"height":300,"spans":[]}`)); err != nil {
		t.Fatal(err)
	}
	first, _, err := engine.GetPDFPageText(t.Context(), book, source, 0)
	if err != nil || len(first.Spans) == 0 {
		t.Fatalf("missing page number treated as zero: %+v, %v", first, err)
	}
	const textName = "pdf-p1-text.json"
	for _, invalid := range []string{
		`{"page":0,"width":200,"height":300,"spans":[]}`,
		`{"page":1,"width":0,"height":300,"spans":[]}`,
		`{"page":1,"width":200,"height":300}`,
	} {
		if err := engine.cache.WriteBytes(key, textName, []byte(invalid)); err != nil {
			t.Fatal(err)
		}
		text, _, err := engine.GetPDFPageText(t.Context(), book, source, 1)
		if err != nil || text.Page != 1 || len(text.Spans) == 0 {
			t.Fatalf("text not rebuilt: %+v, %v", text, err)
		}
	}
	if err := engine.cache.WriteBytes(key, textName, []byte(`{"page":0,"spans":[]}`)); err != nil {
		t.Fatal(err)
	}
	file, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	var matches int
	err = engine.SearchContent(t.Context(), book, file, "Page 2 Bottom", func(event ContentSearchEvent) error {
		matches += len(event.Items)
		return nil
	})
	if err != nil || matches != 1 {
		t.Fatalf("search used another page's text: %d, %v", matches, err)
	}
}

func TestPDFSearchReturnsWorkersBeforeStreaming(t *testing.T) {
	engine := NewEngine(t.TempDir(), 64*1024*1024)
	defer engine.Close()

	file, err := os.Open(buildTestTwoPagePDF(t))
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()

	book := &models.Book{ID: "pdf-search", Format: "pdf"}
	if _, _, err := engine.GetPDFPageText(t.Context(), book, testPDFPageSource(t, file.Name()), 0); err != nil {
		t.Fatalf("warm first text layer: %v", err)
	}

	var events []string
	var mixed []ContentSearchEvent
	err = engine.SearchContent(context.Background(), book, file, "Page 2 Bottom", func(event ContentSearchEvent) error {
		mixed = append(mixed, event)
		events = append(events, event.Type)
		if event.Type != "progress" || *event.Progress != 1 {
			return nil
		}

		pool, release, err := engine.pdf.borrowPool()
		if err != nil {
			return err
		}
		defer release()
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		for range pdfPoolSize {
			instance, err := pool.GetInstanceWithContext(ctx)
			if err != nil {
				return fmt.Errorf("acquire PDFium worker during search emit: %w", err)
			}
			defer instance.Close()
		}
		return nil
	})
	if err != nil {
		t.Fatalf("search mixed cached and uncached pages: %v", err)
	}
	if got := strings.Join(events, ","); got != "progress,progress,results,done" {
		t.Fatalf("unexpected search events: %s", got)
	}
	var cached []ContentSearchEvent
	err = engine.SearchContent(context.Background(), book, file, "Page 2 Bottom", func(event ContentSearchEvent) error {
		cached = append(cached, event)
		return nil
	})
	if err != nil || !reflect.DeepEqual(cached, mixed) {
		t.Fatalf("warm search differs from mixed search: %v, events=%+v", err, cached)
	}
}

type pdfTestPool struct {
	pdfium.Pool
	acquire func(context.Context) (pdfium.Pdfium, error)
}

func (p pdfTestPool) GetInstanceWithContext(ctx context.Context) (pdfium.Pdfium, error) {
	return p.acquire(ctx)
}

func (p pdfTestPool) Close() error {
	if p.Pool == nil {
		return nil
	}
	return p.Pool.Close()
}

type pdfTestOpenInstance struct {
	pdfium.Pdfium
	open      func(*requests.OpenDocument) (*responses.OpenDocument, error)
	docClosed chan struct{}
	closeFn   func() error
	killFn    func() error
}

func (i pdfTestOpenInstance) OpenDocument(req *requests.OpenDocument) (*responses.OpenDocument, error) {
	return i.open(req)
}

func (i pdfTestOpenInstance) FPDF_CloseDocument(*requests.FPDF_CloseDocument) (*responses.FPDF_CloseDocument, error) {
	close(i.docClosed)
	return &responses.FPDF_CloseDocument{}, nil
}

func (i pdfTestOpenInstance) Close() error {
	if i.closeFn != nil {
		return i.closeFn()
	}
	return nil
}

func (i pdfTestOpenInstance) Kill() error {
	if i.killFn != nil {
		return i.killFn()
	}
	return nil
}

func awaitPDFTest[T any](t *testing.T, ch <-chan T, stage string) T {
	t.Helper()
	select {
	case result := <-ch:
		return result
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for %s", stage)
		var zero T
		return zero
	}
}

func waitPDFTest(t *testing.T, condition func() bool, stage string) {
	t.Helper()
	timer := time.NewTimer(5 * time.Second)
	defer timer.Stop()
	ticker := time.NewTicker(time.Millisecond)
	defer ticker.Stop()
	for !condition() {
		select {
		case <-timer.C:
			t.Fatalf("timed out waiting for %s", stage)
		case <-ticker.C:
		}
	}
}

func observePDFTestOpen(source PDFPageSource) (PDFPageSource, <-chan *os.File) {
	opened := make(chan *os.File, 1)
	open := source.Open
	source.Open = func() (*os.File, error) {
		file, err := open()
		if err == nil {
			opened <- file
		}
		return file, err
	}
	return source, opened
}

func TestPDFPageImageSharedFlightKeepsSourceUntilDone(t *testing.T) {
	engine := NewEngine(t.TempDir(), 64*1024*1024)
	defer engine.Close()
	pool, release, err := engine.pdf.borrowPool()
	if err != nil {
		t.Fatal(err)
	}
	release()

	acquiring := make(chan struct{})
	allowAcquire := make(chan struct{})
	engine.pdf.pool = pdfTestPool{Pool: pool, acquire: func(ctx context.Context) (pdfium.Pdfium, error) {
		close(acquiring)
		select {
		case <-allowAcquire:
			return pool.GetInstanceWithContext(ctx)
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}}
	leaderCtx, cancelLeader := context.WithCancel(t.Context())
	defer cancelLeader()
	followerCtx, cancelFollower := context.WithCancel(t.Context())
	defer cancelFollower()
	survivorCtx, cancelSurvivor := context.WithCancel(t.Context())
	defer cancelSurvivor()

	book := &models.Book{ID: "shared-image", Format: "pdf"}
	source, opened := observePDFTestOpen(testPDFPageSource(t, buildTestTwoPagePDF(t)))
	getImage := func(ctx context.Context, source PDFPageSource) <-chan error {
		done := make(chan error, 1)
		go func() {
			data, etag, err := engine.GetPDFPageImage(ctx, book, source, 0, 1200)
			if err == nil && (len(data) == 0 || etag != PDFImageETag(book, source.Info, 0, 1200)) {
				err = fmt.Errorf("invalid PDF image or ETag %q", etag)
			}
			done <- err
		}()
		return done
	}
	leader := getImage(leaderCtx, source)
	awaitPDFTest(t, acquiring, "PDF worker acquisition")
	workFile := awaitPDFTest(t, opened, "shared source open")

	joinSource := PDFPageSource{Info: source.Info, Open: func() (*os.File, error) {
		return nil, errors.New("unexpected reopen by another waiter")
	}}
	follower := getImage(followerCtx, joinSource)
	survivor := getImage(survivorCtx, joinSource)
	key := bookCacheKey(book.ID, book.ContentHash, source.Info.Size(), source.Info.ModTime())
	waiters := func() int64 { return engine.pdfImgSF.Waiters(key + ":img:0:1200") }
	waitPDFTest(t, func() bool { return waiters() == 3 }, "two joined waiters")

	cancelFollower()
	if err := awaitPDFTest(t, follower, "canceled follower"); !errors.Is(err, context.Canceled) {
		t.Fatalf("follower error = %v, want canceled", err)
	}
	cancelLeader()
	if err := awaitPDFTest(t, leader, "canceled leader"); !errors.Is(err, context.Canceled) {
		t.Fatalf("leader error = %v, want canceled", err)
	}
	if waiters() != 1 {
		t.Fatalf("shared work should still have one waiter, got %d", waiters())
	}
	var signature [8]byte
	if _, err := workFile.ReadAt(signature[:], 0); err != nil || string(signature[:]) != "%PDF-1.4" {
		t.Fatalf("shared source no longer readable: %q, %v", signature, err)
	}
	close(allowAcquire)
	if err := awaitPDFTest(t, survivor, "surviving waiter"); err != nil {
		t.Fatal(err)
	}
	if _, err := workFile.Stat(); !errors.Is(err, os.ErrClosed) {
		t.Fatalf("shared source not closed after rendering: %v", err)
	}
	if err := awaitPDFTest(t, getImage(t.Context(), joinSource), "cached image"); err != nil {
		t.Fatal(err)
	}
}

func TestPDFPageTextLastWaiterCancelsWork(t *testing.T) {
	for _, stage := range []string{"instance wait", "synchronous document open"} {
		t.Run(stage, func(t *testing.T) {
			engine := NewEngine(t.TempDir(), 64*1024*1024)
			defer engine.Close()
			book := &models.Book{ID: "canceled-text", Format: "pdf"}
			source, opened := observePDFTestOpen(testPDFPageSource(t, buildTestTwoPagePDF(t)))
			started := make(chan struct{})
			allowFinish := make(chan struct{}, 1)
			defer close(allowFinish)
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()

			acquireCanceled := make(chan error, 1)
			docClosed := make(chan struct{})
			engine.pdf.pool = pdfTestPool{acquire: func(ctx context.Context) (pdfium.Pdfium, error) {
				if stage == "instance wait" {
					close(started)
					select {
					case <-ctx.Done():
						acquireCanceled <- ctx.Err()
						return nil, ctx.Err()
					case <-allowFinish:
						return nil, errors.New("test stopped waiting for cancel")
					}
				}
				return pdfTestOpenInstance{docClosed: docClosed, open: func(req *requests.OpenDocument) (*responses.OpenDocument, error) {
					close(started)
					<-allowFinish
					var signature [8]byte
					if _, err := io.ReadFull(req.FileReader, signature[:]); err != nil || string(signature[:]) != "%PDF-1.4" {
						t.Errorf("source closed during PDFium call: %q, %v", signature, err)
						return nil, errors.New("unreadable PDF source")
					}
					return &responses.OpenDocument{}, nil
				}}, nil
			}}

			done := make(chan error, 1)
			go func() {
				_, _, err := engine.GetPDFPageText(ctx, book, source, 0)
				done <- err
			}()
			awaitPDFTest(t, started, stage)
			workFile := awaitPDFTest(t, opened, "shared source open")
			cancel()
			if err := awaitPDFTest(t, done, "canceled text request"); !errors.Is(err, context.Canceled) {
				t.Fatalf("request error = %v, want canceled", err)
			}
			if stage == "instance wait" {
				if err := awaitPDFTest(t, acquireCanceled, "canceled instance acquisition"); !errors.Is(err, context.Canceled) {
					t.Fatalf("acquire error = %v, want canceled", err)
				}
			} else {
				allowFinish <- struct{}{}
				awaitPDFTest(t, docClosed, "PDF document cleanup")
			}
			waitPDFTest(t, func() bool {
				_, err := workFile.Stat()
				return errors.Is(err, os.ErrClosed)
			}, "shared source close")
			key := bookCacheKey(book.ID, book.ContentHash, source.Info.Size(), source.Info.ModTime())
			if _, ok := engine.cache.ReadBytes(key, "pdf-p0-text.json"); ok {
				t.Fatal("canceled extraction populated the cache")
			}
		})
	}
}

func TestPDFPageSourceRejectsReplacementAndClosesIt(t *testing.T) {
	source := testPDFPageSource(t, buildTestTwoPagePDF(t))
	replacement := buildTestTwoPagePDF(t)
	if err := os.Chtimes(replacement, source.Info.ModTime(), source.Info.ModTime()); err != nil {
		t.Fatal(err)
	}
	source.Open = func() (*os.File, error) { return os.Open(replacement) }
	source, opened := observePDFTestOpen(source)
	file, err := source.openVerified(t.Context())
	if err == nil {
		_ = file.Close()
		t.Fatal("accepted replacement source")
	}
	if _, err := awaitPDFTest(t, opened, "replacement open").Stat(); !errors.Is(err, os.ErrClosed) {
		t.Fatalf("replacement file not closed: %v", err)
	}
}

func TestPDFWaitIncludesCancelledAcquire(t *testing.T) {
	waitSeconds := func() float64 {
		var output strings.Builder
		telemetry.AppendPrometheus(&output)
		const prefix = `z_reader_operation_duration_seconds_sum{operation="pdfium_wait"} `
		for line := range strings.SplitSeq(output.String(), "\n") {
			if value, ok := strings.CutPrefix(line, prefix); ok {
				n, err := strconv.ParseFloat(value, 64)
				if err != nil {
					t.Fatal(err)
				}
				return n
			}
		}
		return 0
	}
	before := waitSeconds()
	synctest.Test(t, func(t *testing.T) {
		p := newPDFRuntime()
		p.pool = pdfTestPool{acquire: func(ctx context.Context) (pdfium.Pdfium, error) {
			<-ctx.Done()
			return nil, ctx.Err()
		}}
		ctx, cancel := context.WithTimeout(t.Context(), 250*time.Millisecond)
		defer cancel()
		if err := p.withDocument(ctx, nil, 0, nil); !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("acquire returned %v", err)
		}
	})
	if delta := waitSeconds() - before; delta < 0.249999 || delta > 0.250001 {
		t.Fatalf("PDFium wait = %g, want 0.25 seconds", delta)
	}
}

func TestPDFRuntimeKillsInstanceOnCancel(t *testing.T) {
	engine := NewEngine(t.TempDir(), 64*1024*1024)
	defer engine.Close()

	pdfPath := buildTestTwoPagePDF(t)
	info, err := os.Stat(pdfPath)
	if err != nil {
		t.Fatal(err)
	}
	file, err := os.Open(pdfPath)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()

	var killCount atomic.Int32
	var closeCount atomic.Int32
	killedCh := make(chan struct{})
	docClosed := make(chan struct{})
	inFn := make(chan struct{})
	releaseFn := make(chan struct{})
	defer func() {
		select {
		case <-releaseFn:
		default:
			close(releaseFn)
		}
	}()

	engine.pdf.pool = pdfTestPool{acquire: func(context.Context) (pdfium.Pdfium, error) {
		return pdfTestOpenInstance{
			docClosed: docClosed,
			open: func(*requests.OpenDocument) (*responses.OpenDocument, error) {
				return &responses.OpenDocument{}, nil
			},
			killFn: func() error {
				if killCount.Add(1) == 1 {
					close(killedCh)
				}
				return nil
			},
			closeFn: func() error {
				closeCount.Add(1)
				return nil
			},
		}, nil
	}}

	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()

	done := make(chan error, 1)
	go func() {
		done <- engine.pdf.withDocument(ctx, file, info.Size(), func(pdfium.Pdfium, *responses.OpenDocument) error {
			close(inFn)
			<-releaseFn
			return errors.New("interrupted wasm execution")
		})
	}()

	awaitPDFTest(t, inFn, "document callback entry")
	cancel()
	awaitPDFTest(t, killedCh, "Kill() on canceled context")
	close(releaseFn)

	if err := awaitPDFTest(t, done, "withDocument return"); !errors.Is(err, context.Canceled) {
		t.Fatalf("withDocument() error = %v, want context.Canceled", err)
	}
	awaitPDFTest(t, docClosed, "FPDF_CloseDocument")
	if got := killCount.Load(); got != 1 {
		t.Fatalf("Kill() count = %d, want 1", got)
	}
	if got := closeCount.Load(); got != 0 {
		t.Fatalf("Close() count = %d, want 0 after Kill()", got)
	}
}

func TestPDFRenderCover(t *testing.T) {
	pdfPath := buildTestTwoPagePDF(t)
	engine := NewEngine(t.TempDir(), 64*1024*1024)
	defer engine.Close()

	info, err := os.Stat(pdfPath)
	if err != nil {
		t.Fatal(err)
	}
	file, err := os.Open(pdfPath)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()

	data, err := engine.RenderPDFCover(t.Context(), file, info.Size())
	if err != nil {
		t.Fatalf("RenderPDFCover: %v", err)
	}
	cfg, err := png.DecodeConfig(bytes.NewReader(data))
	if err != nil {
		t.Fatalf("decode PDF cover PNG: %v", err)
	}
	if cfg.Width <= 0 || cfg.Width > pdfCoverWidthPx || cfg.Height <= 0 {
		t.Fatalf("unexpected PDF cover dimensions: %dx%d", cfg.Width, cfg.Height)
	}
	if _, err := engine.RenderPDFCover(t.Context(), nil, 0); err == nil {
		t.Fatal("expected error for empty PDF source")
	}
	canceledCtx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := engine.RenderPDFCover(canceledCtx, file, info.Size()); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled from RenderPDFCover, got %v", err)
	}
	var nilCtx context.Context
	if _, err := engine.RenderPDFCover(nilCtx, nil, 0); err == nil {
		t.Fatal("expected error for nil PDF reader with nil context")
	}
}

func TestPreparePDFUpload(t *testing.T) {
	pdfPath := buildTestTwoPagePDF(t)
	file, err := os.Open(pdfPath)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()

	engine := NewEngine(t.TempDir(), 16*1024*1024)
	defer engine.Close()
	book := &models.Book{ID: "pdf-upload", Format: "pdf", Title: "Upload Test", ContentHash: "ph1"}

	manifest, cover, err := engine.PreparePDFUpload(t.Context(), book, file, true)
	if err != nil {
		t.Fatalf("PreparePDFUpload: %v", err)
	}
	if manifest == nil || len(manifest.Sections) != 2 {
		t.Fatalf("unexpected manifest: %+v", manifest)
	}
	if _, err := png.DecodeConfig(bytes.NewReader(cover)); err != nil {
		t.Fatalf("expected valid PNG cover, got err: %v", err)
	}

	// Second call hits cached manifest and still skips cover work when needCover=false.
	cached, cover2, err := engine.PreparePDFUpload(t.Context(), book, file, false)
	if err != nil || cached == nil || len(cached.Sections) != 2 || cover2 != nil {
		t.Fatalf("cached PreparePDFUpload(needCover=false) = (%v, %d, %v)", cached, len(cover2), err)
	}

	canceledCtx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, _, err := engine.PreparePDFUpload(canceledCtx, book, file, true); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled, got %v", err)
	}
}

func buildTestPDFBytes(pageTexts []string) []byte {
	const (
		catalog   = 1
		pageTree  = 2
		font      = 3
		firstPage = 4
	)
	refs := make([]string, len(pageTexts))
	for i := range pageTexts {
		refs[i] = fmt.Sprintf("%d 0 R", firstPage+i*2)
	}
	objects := make([]string, 0, 3+len(pageTexts)*2)
	objects = append(objects,
		fmt.Sprintf("<< /Type /Catalog /Pages %d 0 R >>", pageTree),
		fmt.Sprintf("<< /Type /Pages /Kids [%s] /Count %d >>", strings.Join(refs, " "), len(pageTexts)),
		"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
	)
	for i, text := range pageTexts {
		streamID := firstPage + i*2 + 1
		content := fmt.Sprintf("BT\n/F1 14 Tf\n72 700 Td\n(%s) Tj\nET\n", text)
		objects = append(objects,
			fmt.Sprintf("<< /Type /Page /Parent %d 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 %d 0 R >> >> /Contents %d 0 R >>", pageTree, font, streamID),
			fmt.Sprintf("<< /Length %d >>\nstream\n%sendstream", len(content), content),
		)
	}

	var buf bytes.Buffer
	buf.WriteString("%PDF-1.4\n")
	offsets := make([]int, len(objects))
	for i, obj := range objects {
		offsets[i] = buf.Len()
		fmt.Fprintf(&buf, "%d 0 obj\n%s\nendobj\n", i+1, obj)
	}
	xref := buf.Len()
	fmt.Fprintf(&buf, "xref\n0 %d\n0000000000 65535 f \n", len(objects)+1)
	for _, off := range offsets {
		fmt.Fprintf(&buf, "%010d 00000 n \n", off)
	}
	fmt.Fprintf(&buf, "trailer\n<< /Size %d /Root %d 0 R >>\nstartxref\n%d\n%%%%EOF\n", len(objects)+1, catalog, xref)
	return buf.Bytes()
}

func buildTestMultiPagePDF(tb testing.TB, pageCount int, marker string) string {
	tb.Helper()
	const (
		catalog   = 1
		pageTree  = 2
		font      = 3
		firstPage = 4
	)
	refs := make([]string, pageCount)
	for i := range pageCount {
		refs[i] = fmt.Sprintf("%d 0 R", firstPage+i*2)
	}
	objects := make([]string, 0, 3+pageCount*2)
	objects = append(objects,
		fmt.Sprintf("<< /Type /Catalog /Pages %d 0 R >>", pageTree),
		fmt.Sprintf("<< /Type /Pages /Kids [%s] /Count %d >>", strings.Join(refs, " "), pageCount),
		"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
	)
	var content strings.Builder
	for i := range pageCount {
		content.Reset()
		content.WriteString("BT\n/F1 12 Tf\n22 TL\n72 720 Td\n")
		for line := range 20 {
			fmt.Fprintf(&content, "(%s Page %d, line %d: first edition reference text.) Tj T*\n", marker, i+1, line+1)
		}
		content.WriteString("ET\n")
		stream := content.String()
		streamID := firstPage + i*2 + 1
		objects = append(objects,
			fmt.Sprintf("<< /Type /Page /Parent %d 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 %d 0 R >> >> /Contents %d 0 R >>", pageTree, font, streamID),
			fmt.Sprintf("<< /Length %d >>\nstream\n%sendstream", len(stream), stream),
		)
	}

	var buf bytes.Buffer
	fmt.Fprintf(&buf, "%%PDF-1.7\n%% Benchmark %s\n", marker)
	offsets := make([]int, len(objects))
	for i, obj := range objects {
		offsets[i] = buf.Len()
		fmt.Fprintf(&buf, "%d 0 obj\n%s\nendobj\n", i+1, obj)
	}
	xref := buf.Len()
	fmt.Fprintf(&buf, "xref\n0 %d\n0000000000 65535 f \n", len(objects)+1)
	for _, off := range offsets {
		fmt.Fprintf(&buf, "%010d 00000 n \n", off)
	}
	fmt.Fprintf(&buf, "trailer\n<< /Size %d /Root %d 0 R >>\nstartxref\n%d\n%%%%EOF\n", len(objects)+1, catalog, xref)

	path := filepath.Join(tb.TempDir(), fmt.Sprintf("multi-%s-%d.pdf", marker, pageCount))
	if err := os.WriteFile(path, buf.Bytes(), 0600); err != nil {
		tb.Fatalf("write multi-page pdf: %v", err)
	}
	return path
}

func pdfIdleCount(rt *pdfRuntime) int {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	return len(rt.idle)
}

func pdfTextJoined(text *RenderedPDFPageText) string {
	var b strings.Builder
	for _, s := range text.Spans {
		b.WriteString(s.Text)
		b.WriteByte(' ')
	}
	return b.String()
}

func TestPDFDocumentReuseSameFileAndFDClosure(t *testing.T) {
	pdfPath := buildTestMultiPagePDF(t, 6, "ReuseDoc")
	rt := newPDFRuntime()
	defer rt.Close()

	withFreshFile := func(fn func(f *os.File, size int64)) {
		t.Helper()
		f, err := os.Open(pdfPath)
		if err != nil {
			t.Fatalf("open pdf: %v", err)
		}
		info, err := f.Stat()
		if err != nil {
			_ = f.Close()
			t.Fatalf("stat pdf: %v", err)
		}
		fn(f, info.Size())
		if err := f.Close(); err != nil {
			t.Fatalf("close pdf: %v", err)
		}
		if _, err := f.Stat(); !errors.Is(err, os.ErrClosed) {
			t.Fatalf("expected closed file descriptor, got %v", err)
		}
	}

	withFreshFile(func(f *os.File, size int64) {
		m, err := rt.buildManifest(t.Context(), f, size, "b1", "h1", "Title", "Author")
		if err != nil {
			t.Fatalf("buildManifest: %v", err)
		}
		if len(m.Sections) != 6 {
			t.Fatalf("manifest pages = %d, want 6", len(m.Sections))
		}
	})
	if got := rt.openCount.Load(); got != 1 {
		t.Fatalf("openCount after buildManifest = %d, want 1", got)
	}
	if got := pdfIdleCount(rt); got != 1 {
		t.Fatalf("idle sessions = %d, want 1", got)
	}

	// Verify idle session releases all file references while parked.
	rt.mu.Lock()
	swappable := rt.idle[0].swappable
	rt.mu.Unlock()
	var probe [8]byte
	if n, err := swappable.ReadAt(probe[:], 0); n != 0 || !errors.Is(err, io.EOF) {
		t.Fatalf("unbound swappable.ReadAt = (%d, %v), want (0, io.EOF)", n, err)
	}

	withFreshFile(func(f *os.File, size int64) {
		img, err := rt.renderPageImage(t.Context(), f, size, 0, 1200)
		if err != nil {
			t.Fatalf("renderPageImage(0): %v", err)
		}
		if _, err := png.DecodeConfig(bytes.NewReader(img)); err != nil {
			t.Fatalf("invalid PNG page 0: %v", err)
		}
	})
	withFreshFile(func(f *os.File, size int64) {
		txt, err := rt.extractPageText(t.Context(), f, size, 0)
		if err != nil {
			t.Fatalf("extractPageText(0): %v", err)
		}
		if !strings.Contains(pdfTextJoined(txt), "ReuseDoc Page 1") {
			t.Fatalf("unexpected page 0 text: %q", pdfTextJoined(txt))
		}
	})
	withFreshFile(func(f *os.File, size int64) {
		img, err := rt.renderPageImage(t.Context(), f, size, 3, 1200)
		if err != nil {
			t.Fatalf("renderPageImage(3): %v", err)
		}
		if _, err := png.DecodeConfig(bytes.NewReader(img)); err != nil {
			t.Fatalf("invalid PNG page 3: %v", err)
		}
	})
	withFreshFile(func(f *os.File, size int64) {
		txt, err := rt.extractPageText(t.Context(), f, size, 5)
		if err != nil {
			t.Fatalf("extractPageText(5): %v", err)
		}
		if !strings.Contains(pdfTextJoined(txt), "ReuseDoc Page 6") {
			t.Fatalf("unexpected page 5 text: %q", pdfTextJoined(txt))
		}
	})
	withFreshFile(func(f *os.File, size int64) {
		if _, err := rt.extractPageText(t.Context(), f, size, 99); !errors.Is(err, ErrPageNotFound) {
			t.Fatalf("extractPageText(99) err = %v, want ErrPageNotFound", err)
		}
	})

	if got := rt.openCount.Load(); got != 1 {
		t.Fatalf("openCount across 6 operations = %d, want 1", got)
	}
	if got := rt.reuseCount.Load(); got != 5 {
		t.Fatalf("reuseCount across 6 operations = %d, want 5", got)
	}
	if got := pdfIdleCount(rt); got != 1 {
		t.Fatalf("idle sessions after reuse = %d, want 1", got)
	}

	// Non-*os.File io.ReaderAt (bytes.Reader) bypasses idle caching cleanly without adding idle sessions.
	raw, err := os.ReadFile(pdfPath)
	if err != nil {
		t.Fatal(err)
	}
	for range 2 {
		br := bytes.NewReader(raw)
		txt, err := rt.extractPageText(t.Context(), br, int64(len(raw)), 1)
		if err != nil {
			t.Fatalf("extractPageText(bytes.Reader): %v", err)
		}
		if !strings.Contains(pdfTextJoined(txt), "ReuseDoc Page 2") {
			t.Fatalf("unexpected bytes.Reader text: %q", pdfTextJoined(txt))
		}
	}
	if got := rt.openCount.Load(); got != 3 {
		t.Fatalf("openCount after two bytes.Reader ops = %d, want 3", got)
	}
	if got := pdfIdleCount(rt); got != 1 {
		t.Fatalf("bytes.Reader should not add idle sessions, got %d want 1", got)
	}
}

func TestPDFDocumentReuseFileVersionIsolation(t *testing.T) {
	t.Run("atomic rename same size and mtime", func(t *testing.T) {
		dir := t.TempDir()
		pdfPath := filepath.Join(dir, "doc.pdf")
		v1 := buildTestPDFBytes([]string{"Alpha Token 0001"})
		v2 := buildTestPDFBytes([]string{"Bravo Token 0002"})
		if len(v1) != len(v2) {
			t.Fatalf("expected identical PDF lengths, got %d vs %d", len(v1), len(v2))
		}
		if err := os.WriteFile(pdfPath, v1, 0600); err != nil {
			t.Fatal(err)
		}
		oldInfo, err := os.Stat(pdfPath)
		if err != nil {
			t.Fatal(err)
		}

		rt := newPDFRuntime()
		defer rt.Close()

		readPage0 := func() string {
			t.Helper()
			f, err := os.Open(pdfPath)
			if err != nil {
				t.Fatal(err)
			}
			defer f.Close()
			info, err := f.Stat()
			if err != nil {
				t.Fatal(err)
			}
			txt, err := rt.extractPageText(t.Context(), f, info.Size(), 0)
			if err != nil {
				t.Fatalf("extractPageText: %v", err)
			}
			return pdfTextJoined(txt)
		}

		if got := readPage0(); !strings.Contains(got, "Alpha Token 0001") {
			t.Fatalf("initial text = %q, want Alpha Token 0001", got)
		}

		tmpPath := filepath.Join(dir, "doc.pdf.tmp")
		if err := os.WriteFile(tmpPath, v2, 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(tmpPath, oldInfo.ModTime(), oldInfo.ModTime()); err != nil {
			t.Fatal(err)
		}
		if err := os.Rename(tmpPath, pdfPath); err != nil {
			t.Fatal(err)
		}
		newInfo, err := os.Stat(pdfPath)
		if err != nil {
			t.Fatal(err)
		}
		if os.SameFile(oldInfo, newInfo) {
			t.Fatal("expected atomic rename to produce a new inode")
		}
		if oldInfo.Size() != newInfo.Size() || !oldInfo.ModTime().Equal(newInfo.ModTime()) {
			t.Fatalf("expected matching size/mtime across rename")
		}

		if got := readPage0(); !strings.Contains(got, "Bravo Token 0002") {
			t.Fatalf("after atomic rename text = %q, want Bravo Token 0002", got)
		}
		if got := rt.openCount.Load(); got != 2 {
			t.Fatalf("openCount = %d, want 2", got)
		}
		if got := rt.reuseCount.Load(); got != 0 {
			t.Fatalf("reuseCount = %d, want 0", got)
		}
	})

	t.Run("in-place overwrite same inode", func(t *testing.T) {
		dir := t.TempDir()
		pdfPath := filepath.Join(dir, "inplace.pdf")
		v1 := buildTestPDFBytes([]string{"Delta Token 0001"})
		v2 := buildTestPDFBytes([]string{"Epsilon Updated Longer Token 0002"})
		if err := os.WriteFile(pdfPath, v1, 0600); err != nil {
			t.Fatal(err)
		}
		oldInfo, err := os.Stat(pdfPath)
		if err != nil {
			t.Fatal(err)
		}

		rt := newPDFRuntime()
		defer rt.Close()

		readPage0 := func() string {
			t.Helper()
			f, err := os.Open(pdfPath)
			if err != nil {
				t.Fatal(err)
			}
			defer f.Close()
			info, err := f.Stat()
			if err != nil {
				t.Fatal(err)
			}
			txt, err := rt.extractPageText(t.Context(), f, info.Size(), 0)
			if err != nil {
				t.Fatalf("extractPageText: %v", err)
			}
			return pdfTextJoined(txt)
		}

		if got := readPage0(); !strings.Contains(got, "Delta Token 0001") {
			t.Fatalf("initial text = %q, want Delta Token 0001", got)
		}
		if got := pdfIdleCount(rt); got != 1 {
			t.Fatalf("idle count = %d, want 1", got)
		}

		wf, err := os.OpenFile(pdfPath, os.O_WRONLY|os.O_TRUNC, 0600)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := wf.Write(v2); err != nil {
			_ = wf.Close()
			t.Fatal(err)
		}
		if err := wf.Close(); err != nil {
			t.Fatal(err)
		}
		nextMod := oldInfo.ModTime().Add(2 * time.Second)
		if err := os.Chtimes(pdfPath, nextMod, nextMod); err != nil {
			t.Fatal(err)
		}
		newInfo, err := os.Stat(pdfPath)
		if err != nil {
			t.Fatal(err)
		}
		if !os.SameFile(oldInfo, newInfo) {
			t.Fatal("expected in-place overwrite to preserve inode")
		}

		if got := readPage0(); !strings.Contains(got, "Epsilon Updated Longer Token 0002") {
			t.Fatalf("after in-place overwrite text = %q, want Epsilon Updated Longer Token 0002", got)
		}
		if got := rt.openCount.Load(); got != 2 {
			t.Fatalf("openCount = %d, want 2", got)
		}
		if got := rt.reuseCount.Load(); got != 0 {
			t.Fatalf("reuseCount = %d, want 0", got)
		}
		if got := pdfIdleCount(rt); got != 1 {
			t.Fatalf("stale inode session was not evicted, idle count = %d, want 1", got)
		}
	})

	t.Run("purgeFile and purgeAll", func(t *testing.T) {
		pathA := buildTestMultiPagePDF(t, 2, "PurgeA")
		pathB := buildTestMultiPagePDF(t, 2, "PurgeB")
		infoA, err := os.Stat(pathA)
		if err != nil {
			t.Fatal(err)
		}

		rt := newPDFRuntime()
		defer rt.Close()

		openExtract := func(path string) {
			t.Helper()
			f, err := os.Open(path)
			if err != nil {
				t.Fatal(err)
			}
			defer f.Close()
			info, err := f.Stat()
			if err != nil {
				t.Fatal(err)
			}
			if _, err := rt.extractPageText(t.Context(), f, info.Size(), 0); err != nil {
				t.Fatalf("extractPageText(%s): %v", path, err)
			}
		}

		openExtract(pathA)
		openExtract(pathB)
		if got := pdfIdleCount(rt); got != 2 {
			t.Fatalf("idle count = %d, want 2", got)
		}

		rt.purgeFile(infoA)
		if got := pdfIdleCount(rt); got != 1 {
			t.Fatalf("idle count after purgeFile(A) = %d, want 1", got)
		}
		openExtract(pathB)
		if got := rt.reuseCount.Load(); got != 1 {
			t.Fatalf("expected B to reuse cached session after purgeFile(A), reuseCount = %d", got)
		}
		openExtract(pathA)
		if got := rt.openCount.Load(); got != 3 {
			t.Fatalf("expected A to reopen after purgeFile(A), openCount = %d", got)
		}

		rt.purgeAll()
		if got := pdfIdleCount(rt); got != 0 {
			t.Fatalf("idle count after purgeAll = %d, want 0", got)
		}
	})
}

func TestPDFDocumentReuseIdleTTLExpiry(t *testing.T) {
	pdfPath := buildTestMultiPagePDF(t, 2, "TTLExpiry")
	rt := newPDFRuntime()
	rt.idleTTL = 60 * time.Millisecond
	defer rt.Close()

	extract := func() {
		t.Helper()
		f, err := os.Open(pdfPath)
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		info, err := f.Stat()
		if err != nil {
			t.Fatal(err)
		}
		txt, err := rt.extractPageText(t.Context(), f, info.Size(), 0)
		if err != nil {
			t.Fatalf("extractPageText: %v", err)
		}
		if !strings.Contains(pdfTextJoined(txt), "TTLExpiry Page 1") {
			t.Fatalf("unexpected text: %q", pdfTextJoined(txt))
		}
	}

	extract()
	if got := rt.openCount.Load(); got != 1 {
		t.Fatalf("openCount = %d, want 1", got)
	}
	if got := pdfIdleCount(rt); got != 1 {
		t.Fatalf("idle count = %d, want 1", got)
	}

	waitPDFTest(t, func() bool { return pdfIdleCount(rt) == 0 }, "idle session TTL expiry")

	extract()
	if got := rt.openCount.Load(); got != 2 {
		t.Fatalf("openCount after TTL expiry = %d, want 2", got)
	}
	if got := rt.reuseCount.Load(); got != 0 {
		t.Fatalf("reuseCount after TTL expiry = %d, want 0", got)
	}
}

func TestPDFDocumentReuseConcurrentMixedWorkloadNoStarvation(t *testing.T) {
	t.Run("mixed renders text and search across more docs than pool", func(t *testing.T) {
		const numDocs = pdfPoolSize + 2 // 6 distinct PDFs > pdfPoolSize (4)
		paths := make([]string, numDocs)
		markers := make([]string, numDocs)
		for i := range numDocs {
			markers[i] = fmt.Sprintf("DocMarker-%d", i)
			paths[i] = buildTestMultiPagePDF(t, 4, markers[i])
		}

		rt := newPDFRuntime()
		defer rt.Close()

		ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
		defer cancel()

		var wg sync.WaitGroup
		errCh := make(chan error, numDocs*4)
		for docIdx := range numDocs {
			// Two concurrent workers per PDF exercise both same-doc concurrency and >pool multi-doc churn.
			for worker := range 2 {
				wg.Add(1)
				go func(docIdx, worker int) {
					defer wg.Done()
					path := paths[docIdx]
					marker := markers[docIdx]

					open := func() (*os.File, int64, error) {
						f, err := os.Open(path)
						if err != nil {
							return nil, 0, err
						}
						info, err := f.Stat()
						if err != nil {
							_ = f.Close()
							return nil, 0, err
						}
						return f, info.Size(), nil
					}

					for round := range 2 {
						page := (worker*2 + round) % 4

						if round == 0 {
							f, size, err := open()
							if err != nil {
								errCh <- err
								return
							}
							img, err := rt.renderPageImage(ctx, f, size, page, 1200)
							_ = f.Close()
							if err != nil {
								errCh <- fmt.Errorf("doc %d render page %d: %w", docIdx, page, err)
								return
							}
							if _, err := png.DecodeConfig(bytes.NewReader(img)); err != nil {
								errCh <- fmt.Errorf("doc %d invalid png page %d: %w", docIdx, page, err)
								return
							}
						}

						f, size, err := open()
						if err != nil {
							errCh <- err
							return
						}
						txt, err := rt.extractPageText(ctx, f, size, page)
						_ = f.Close()
						if err != nil {
							errCh <- fmt.Errorf("doc %d text page %d: %w", docIdx, page, err)
							return
						}
						joined := pdfTextJoined(txt)
						want := fmt.Sprintf("%s Page %d", marker, page+1)
						if !strings.Contains(joined, want) {
							errCh <- fmt.Errorf("doc %d page %d text mismatch: got %q, want %q", docIdx, page, joined, want)
							return
						}

						f, size, err = open()
						if err != nil {
							errCh <- err
							return
						}
						err = rt.withSearchDocument(ctx, f, size, func(instance pdfium.Pdfium, doc *responses.OpenDocument) error {
							plain, err := extractPagePlainTextFromDoc(instance, doc, page)
							if err != nil {
								return err
							}
							if !strings.Contains(plain, want) {
								return fmt.Errorf("doc %d search page %d mismatch: got %q, want %q", docIdx, page, plain, want)
							}
							return nil
						})
						_ = f.Close()
						if err != nil {
							errCh <- fmt.Errorf("doc %d search page %d: %w", docIdx, page, err)
							return
						}
					}
				}(docIdx, worker)
			}
		}

		wg.Wait()
		close(errCh)
		for err := range errCh {
			t.Fatal(err)
		}

		rt.mu.Lock()
		idle := len(rt.idle)
		activeOps := rt.activeOps
		waiters := rt.poolWaiters
		rt.mu.Unlock()
		if idle > rt.maxIdleDocs {
			t.Fatalf("idle sessions %d exceeded maxIdleDocs %d", idle, rt.maxIdleDocs)
		}
		if activeOps != 0 {
			t.Fatalf("activeOps = %d, want 0", activeOps)
		}
		if waiters != 0 {
			t.Fatalf("poolWaiters = %d, want 0", waiters)
		}
	})

	t.Run("pool waiter prevents parking starvation", func(t *testing.T) {
		paths := make([]string, pdfPoolSize+1)
		for i := range paths {
			paths[i] = buildTestMultiPagePDF(t, 1, fmt.Sprintf("Waiter-%d", i))
		}

		rt := newPDFRuntime()
		rt.idleTTL = 10 * time.Second
		defer rt.Close()

		entered := make(chan int, pdfPoolSize)
		release := make([]chan struct{}, pdfPoolSize)
		done := make([]chan error, pdfPoolSize)
		for i := range pdfPoolSize {
			release[i] = make(chan struct{})
			done[i] = make(chan error, 1)
			go func(idx int) {
				f, err := os.Open(paths[idx])
				if err != nil {
					done[idx] <- err
					return
				}
				defer f.Close()
				info, err := f.Stat()
				if err != nil {
					done[idx] <- err
					return
				}
				done[idx] <- rt.withDocument(t.Context(), f, info.Size(), func(pdfium.Pdfium, *responses.OpenDocument) error {
					entered <- idx
					<-release[idx]
					return nil
				})
			}(i)
		}
		for range pdfPoolSize {
			awaitPDFTest(t, entered, "active worker saturating pool")
		}

		// Launch a 5th request while all 4 pool slots are occupied.
		waiterDone := make(chan error, 1)
		go func() {
			ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
			defer cancel()
			f, err := os.Open(paths[pdfPoolSize])
			if err != nil {
				waiterDone <- err
				return
			}
			defer f.Close()
			info, err := f.Stat()
			if err != nil {
				waiterDone <- err
				return
			}
			txt, err := rt.extractPageText(ctx, f, info.Size(), 0)
			if err == nil && !strings.Contains(pdfTextJoined(txt), fmt.Sprintf("Waiter-%d", pdfPoolSize)) {
				err = fmt.Errorf("unexpected waiter text: %q", pdfTextJoined(txt))
			}
			waiterDone <- err
		}()

		waitPDFTest(t, func() bool {
			rt.mu.Lock()
			defer rt.mu.Unlock()
			return rt.poolWaiters == 1
		}, "5th request waiting on pool")

		// Release only worker 0; it must return to the pool instead of parking in idle.
		close(release[0])
		if err := awaitPDFTest(t, done[0], "worker 0 finish"); err != nil {
			t.Fatalf("worker 0: %v", err)
		}
		if err := awaitPDFTest(t, waiterDone, "5th waiter wake without TTL delay"); err != nil {
			t.Fatalf("5th waiter starved: %v", err)
		}

		for i := 1; i < pdfPoolSize; i++ {
			close(release[i])
			if err := awaitPDFTest(t, done[i], fmt.Sprintf("worker %d finish", i)); err != nil {
				t.Fatalf("worker %d: %v", i, err)
			}
		}
	})

	t.Run("concurrent searches preserve interactive worker headroom", func(t *testing.T) {
		// Build 5 distinct PDFs: 2 pre-parked in idle, 3 searched concurrently, and 1 interactive render.
		paths := make([]string, 6)
		for i := range paths {
			paths[i] = buildTestMultiPagePDF(t, 1, fmt.Sprintf("Headroom-%d", i))
		}
		rt := newPDFRuntime()
		rt.idleTTL = 10 * time.Second
		defer rt.Close()

		// Pre-park 2 idle sessions (simulating freshly uploaded books).
		for i := range 2 {
			f, err := os.Open(paths[i])
			if err != nil {
				t.Fatal(err)
			}
			info, err := f.Stat()
			if err != nil {
				_ = f.Close()
				t.Fatal(err)
			}
			if _, err := rt.extractPageText(t.Context(), f, info.Size(), 0); err != nil {
				_ = f.Close()
				t.Fatalf("warm idle %d: %v", i, err)
			}
			_ = f.Close()
		}

		// Start pdfPoolSize-1 (3) concurrent searches on different PDFs.
		const searchCount = pdfPoolSize - 1
		entered := make(chan int, searchCount)
		release := make(chan struct{})
		searchDone := make([]chan error, searchCount)
		for i := range searchCount {
			searchDone[i] = make(chan error, 1)
			go func(slot int) {
				f, err := os.Open(paths[2+slot])
				if err != nil {
					searchDone[slot] <- err
					return
				}
				defer f.Close()
				info, err := f.Stat()
				if err != nil {
					searchDone[slot] <- err
					return
				}
				searchDone[slot] <- rt.withSearchDocument(t.Context(), f, info.Size(), func(pdfium.Pdfium, *responses.OpenDocument) error {
					entered <- slot
					<-release
					return nil
				})
			}(i)
		}
		for range searchCount {
			awaitPDFTest(t, entered, "concurrent search entering pool")
		}

		// Searches must have drained idle sessions rather than consuming the reserved interactive worker.
		rt.mu.Lock()
		idleDuringSearch := len(rt.idle)
		activeDuringSearch := rt.activeOps
		rt.mu.Unlock()
		if idleDuringSearch != 0 {
			t.Fatalf("expected concurrent searches to drain idle cache to preserve interactive slot, got idle=%d", idleDuringSearch)
		}
		if activeDuringSearch != searchCount {
			t.Fatalf("expected activeOps=%d during search, got %d", searchCount, activeDuringSearch)
		}

		// Interactive page text extraction must complete immediately on the reserved 4th worker.
		f, err := os.Open(paths[5])
		if err != nil {
			t.Fatal(err)
		}
		info, err := f.Stat()
		if err != nil {
			_ = f.Close()
			t.Fatal(err)
		}
		ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
		defer cancel()
		txt, err := rt.extractPageText(ctx, f, info.Size(), 0)
		_ = f.Close()
		if err != nil || !strings.Contains(pdfTextJoined(txt), "Headroom-5") {
			t.Fatalf("interactive request blocked or failed under concurrent search: txt=%+v err=%v", txt, err)
		}

		// Release all concurrent searches; multi-search batches must not park back into idle.
		close(release)
		for i := range searchCount {
			if err := awaitPDFTest(t, searchDone[i], fmt.Sprintf("search %d finish", i)); err != nil {
				t.Fatalf("search %d: %v", i, err)
			}
		}
		rt.mu.Lock()
		idleAfterMultiSearch := len(rt.idle)
		inFlightAfter := rt.searchInFlight
		rt.mu.Unlock()
		if inFlightAfter != 0 {
			t.Fatalf("searchInFlight = %d, want 0", inFlightAfter)
		}
		// At most 1 (the last exiting search sees searchInFlight==1 if the others already decremented);
		// verify single-book search still parks and reuses across consecutive batches.
		if idleAfterMultiSearch > 1 {
			t.Fatalf("expected multi-book search not to fill idle cache, got %d", idleAfterMultiSearch)
		}

		rt.purgeAll()
		reusesBefore := rt.reuseCount.Load()
		for batch := range 2 {
			sf, err := os.Open(paths[5])
			if err != nil {
				t.Fatal(err)
			}
			sinfo, err := sf.Stat()
			if err != nil {
				_ = sf.Close()
				t.Fatal(err)
			}
			err = rt.withSearchDocument(t.Context(), sf, sinfo.Size(), func(instance pdfium.Pdfium, doc *responses.OpenDocument) error {
				_, pErr := extractPagePlainTextFromDoc(instance, doc, 0)
				return pErr
			})
			_ = sf.Close()
			if err != nil {
				t.Fatalf("single-book search batch %d: %v", batch, err)
			}
		}
		if rt.reuseCount.Load() != reusesBefore+1 {
			t.Fatalf("expected single-book search to reuse parked doc across batches, reuses=%d want=%d",
				rt.reuseCount.Load(), reusesBefore+1)
		}
	})
}

func TestPDFDocumentReuseCancelTimeoutAndErrorNeverPark(t *testing.T) {
	pdfPath := buildTestMultiPagePDF(t, 2, "CancelError")

	warm := func(t *testing.T, rt *pdfRuntime) {
		t.Helper()
		f, err := os.Open(pdfPath)
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		info, err := f.Stat()
		if err != nil {
			t.Fatal(err)
		}
		txt, err := rt.extractPageText(t.Context(), f, info.Size(), 0)
		if err != nil {
			t.Fatalf("extractPageText: %v", err)
		}
		if !strings.Contains(pdfTextJoined(txt), "CancelError Page 1") {
			t.Fatalf("unexpected text: %q", pdfTextJoined(txt))
		}
	}

	t.Run("cancel kills reused session and never parks", func(t *testing.T) {
		rt := newPDFRuntime()
		defer rt.Close()

		warm(t, rt)
		if got := pdfIdleCount(rt); got != 1 {
			t.Fatalf("idle count = %d, want 1", got)
		}

		f, err := os.Open(pdfPath)
		if err != nil {
			t.Fatal(err)
		}
		info, err := f.Stat()
		if err != nil {
			_ = f.Close()
			t.Fatal(err)
		}

		ctx, cancel := context.WithCancel(t.Context())
		inFn := make(chan struct{})
		done := make(chan error, 1)
		go func() {
			done <- rt.withDocument(ctx, f, info.Size(), func(instance pdfium.Pdfium, doc *responses.OpenDocument) error {
				close(inFn)
				<-ctx.Done()
				// Exercise instance after cancel/kill.
				_, err := instance.FPDF_GetPageCount(&requests.FPDF_GetPageCount{Document: doc.Document})
				return err
			})
		}()
		awaitPDFTest(t, inFn, "reused callback entry")
		cancel()
		err = awaitPDFTest(t, done, "canceled reused call")
		_ = f.Close()
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("err = %v, want context.Canceled", err)
		}
		if got := pdfIdleCount(rt); got != 0 {
			t.Fatalf("killed session must not park, idle count = %d", got)
		}

		// Subsequent call cleanly reopens and succeeds.
		warm(t, rt)
		if got := rt.openCount.Load(); got != 2 {
			t.Fatalf("openCount after reopen = %d, want 2", got)
		}
	})

	t.Run("timeout kills reused session and never parks", func(t *testing.T) {
		rt := newPDFRuntime()
		defer rt.Close()

		warm(t, rt)

		f, err := os.Open(pdfPath)
		if err != nil {
			t.Fatal(err)
		}
		info, err := f.Stat()
		if err != nil {
			_ = f.Close()
			t.Fatal(err)
		}
		err = rt.withDocumentTimeout(t.Context(), 40*time.Millisecond, f, info.Size(), func(pdfium.Pdfium, *responses.OpenDocument) error {
			time.Sleep(100 * time.Millisecond)
			return nil
		})
		_ = f.Close()
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("err = %v, want context.DeadlineExceeded", err)
		}
		if got := pdfIdleCount(rt); got != 0 {
			t.Fatalf("timed-out session must not park, idle count = %d", got)
		}

		warm(t, rt)
		if got := rt.openCount.Load(); got != 2 {
			t.Fatalf("openCount after timeout reopen = %d, want 2", got)
		}
	})

	t.Run("operation error discards session", func(t *testing.T) {
		rt := newPDFRuntime()
		defer rt.Close()

		warm(t, rt)

		f, err := os.Open(pdfPath)
		if err != nil {
			t.Fatal(err)
		}
		info, err := f.Stat()
		if err != nil {
			_ = f.Close()
			t.Fatal(err)
		}
		wantErr := errors.New("synthetic pdfium failure")
		err = rt.withDocument(t.Context(), f, info.Size(), func(pdfium.Pdfium, *responses.OpenDocument) error {
			return wantErr
		})
		_ = f.Close()
		if !errors.Is(err, wantErr) {
			t.Fatalf("err = %v, want %v", err, wantErr)
		}
		if got := pdfIdleCount(rt); got != 0 {
			t.Fatalf("errored session must not park, idle count = %d", got)
		}

		warm(t, rt)
		if got := rt.openCount.Load(); got != 2 {
			t.Fatalf("openCount after error reopen = %d, want 2", got)
		}
	})
}

func TestPDFRuntimeCloseDrainsIdleSessionsCleanly(t *testing.T) {
	pathA := buildTestMultiPagePDF(t, 2, "CloseA")
	pathB := buildTestMultiPagePDF(t, 2, "CloseB")
	pathC := buildTestMultiPagePDF(t, 2, "CloseC")

	rt := newPDFRuntime()
	rt.idleTTL = 10 * time.Second

	for _, p := range []string{pathA, pathB} {
		f, err := os.Open(p)
		if err != nil {
			t.Fatal(err)
		}
		info, err := f.Stat()
		if err != nil {
			_ = f.Close()
			t.Fatal(err)
		}
		if _, err := rt.extractPageText(t.Context(), f, info.Size(), 0); err != nil {
			_ = f.Close()
			t.Fatalf("warm %s: %v", p, err)
		}
		_ = f.Close()
	}
	if got := pdfIdleCount(rt); got != 2 {
		t.Fatalf("idle count before Close = %d, want 2", got)
	}

	inFlight := make(chan struct{})
	releaseInFlight := make(chan struct{})
	opDone := make(chan error, 1)
	go func() {
		f, err := os.Open(pathC)
		if err != nil {
			opDone <- err
			return
		}
		defer f.Close()
		info, err := f.Stat()
		if err != nil {
			opDone <- err
			return
		}
		opDone <- rt.withDocument(t.Context(), f, info.Size(), func(pdfium.Pdfium, *responses.OpenDocument) error {
			close(inFlight)
			<-releaseInFlight
			return nil
		})
	}()
	awaitPDFTest(t, inFlight, "in-flight operation before Close")

	closeDone := make(chan error, 1)
	go func() {
		closeDone <- rt.Close()
	}()

	waitPDFTest(t, func() bool {
		rt.mu.Lock()
		defer rt.mu.Unlock()
		return rt.closed && len(rt.idle) == 0
	}, "Close marks closed and drains idle sessions")

	select {
	case err := <-closeDone:
		t.Fatalf("Close returned before in-flight operation finished: %v", err)
	default:
	}

	close(releaseInFlight)
	if err := awaitPDFTest(t, opDone, "in-flight op completion"); err != nil {
		t.Fatalf("in-flight op: %v", err)
	}
	if err := awaitPDFTest(t, closeDone, "Close completion"); err != nil {
		t.Fatalf("Close: %v", err)
	}
	if err := rt.Close(); err != nil {
		t.Fatalf("second Close: %v", err)
	}

	f, err := os.Open(pathA)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := rt.extractPageText(t.Context(), f, info.Size(), 0); err == nil {
		t.Fatal("expected error after Close")
	}
}

func BenchmarkPDFDocumentReuse(b *testing.B) {
	const pageCount = 320
	pdfPath := buildTestMultiPagePDF(b, pageCount, "Bench320")
	info, err := os.Stat(pdfPath)
	if err != nil {
		b.Fatal(err)
	}
	fileSize := info.Size()

	openPDF := func(b *testing.B) *os.File {
		b.Helper()
		f, err := os.Open(pdfPath)
		if err != nil {
			b.Fatal(err)
		}
		return f
	}

	warmupPath := buildTestMultiPagePDF(b, 1, "BenchWarmup")
	warmupInfo, err := os.Stat(warmupPath)
	if err != nil {
		b.Fatal(err)
	}

	warmRuntime := func(b *testing.B, maxIdle int) *pdfRuntime {
		b.Helper()
		rt := newPDFRuntime()
		rt.maxIdleDocs = maxIdle
		// Warm WASM module, exported function cache, and FreeType rasterizer on a
		// throwaway 1-page PDF, then purge idle sessions so the 320-page benchmark
		// PDF opens cold on its first timed iteration.
		wf, err := os.Open(warmupPath)
		if err != nil {
			b.Fatal(err)
		}
		if _, err := rt.renderPageImage(context.Background(), wf, warmupInfo.Size(), 0, pdfDefaultWidthPx); err != nil {
			_ = wf.Close()
			b.Fatal(err)
		}
		if _, err := rt.extractPageText(context.Background(), wf, warmupInfo.Size(), 0); err != nil {
			_ = wf.Close()
			b.Fatal(err)
		}
		_ = wf.Close()
		rt.purgeAll()
		rt.openCount.Store(0)
		rt.reuseCount.Store(0)
		return rt
	}

	for _, mode := range []struct {
		name    string
		maxIdle int
	}{
		{name: "UncachedPerOp", maxIdle: 0},
		{name: "ReusedSession", maxIdle: pdfMaxIdleDocs},
	} {
		b.Run("RenderAndText320p/"+mode.name, func(b *testing.B) {
			const pagesPerOp = 4
			rt := warmRuntime(b, mode.maxIdle)
			defer rt.Close()

			ctx := context.Background()
			b.ReportAllocs()
			b.ResetTimer()
			for i := range b.N {
				base := (i * pagesPerOp) % (pageCount - pagesPerOp)
				for offset := range pagesPerOp {
					page := base + offset

					f := openPDF(b)
					img, err := rt.renderPageImage(ctx, f, fileSize, page, pdfDefaultWidthPx)
					_ = f.Close()
					if err != nil || len(img) == 0 {
						b.Fatalf("renderPageImage(%d): len=%d err=%v", page, len(img), err)
					}

					f = openPDF(b)
					txt, err := rt.extractPageText(ctx, f, fileSize, page)
					_ = f.Close()
					if err != nil || len(txt.Spans) == 0 {
						b.Fatalf("extractPageText(%d): spans=%d err=%v", page, len(txt.Spans), err)
					}
				}
			}
			b.StopTimer()
			b.ReportMetric(float64(rt.openCount.Load())/float64(b.N), "opens/op")
			b.ReportMetric(float64(rt.reuseCount.Load())/float64(b.N), "reuses/op")
		})

		b.Run("TextExtract320p/"+mode.name, func(b *testing.B) {
			const pagesPerOp = 16
			rt := warmRuntime(b, mode.maxIdle)
			defer rt.Close()

			ctx := context.Background()
			b.ReportAllocs()
			b.ResetTimer()
			for i := range b.N {
				base := (i * pagesPerOp) % (pageCount - pagesPerOp)
				for offset := range pagesPerOp {
					page := base + offset

					f := openPDF(b)
					txt, err := rt.extractPageText(ctx, f, fileSize, page)
					_ = f.Close()
					if err != nil || len(txt.Spans) == 0 {
						b.Fatalf("extractPageText(%d): spans=%d err=%v", page, len(txt.Spans), err)
					}
				}
			}
			b.StopTimer()
			b.ReportMetric(float64(rt.openCount.Load())/float64(b.N), "opens/op")
			b.ReportMetric(float64(rt.reuseCount.Load())/float64(b.N), "reuses/op")
		})
	}
}

func TestShouldEncodePDFPageJPEG(t *testing.T) {
	newPage := func(w, h int, fill func(x, y int) color.RGBA) *image.RGBA {
		img := image.NewRGBA(image.Rect(0, 0, w, h))
		for y := range h {
			for x := range w {
				img.SetRGBA(x, y, fill(x, y))
			}
		}
		return img
	}

	t.Run("color photograph encodes as JPEG", func(t *testing.T) {
		img := newPage(600, 800, func(x, y int) color.RGBA {
			return color.RGBA{R: uint8((x * 255) / 600), G: uint8((y * 255) / 800), B: uint8(((x + y) * 255) / 1400), A: 255}
		})
		if !shouldEncodePDFPageJPEG(img) {
			t.Fatal("expected color gradient/photo page to encode as JPEG")
		}
	})

	t.Run("grayscale continuous-tone scan encodes as JPEG", func(t *testing.T) {
		img := newPage(600, 800, func(x, y int) color.RGBA {
			v := uint8(24 + ((x+y)*210)/1400)
			return color.RGBA{R: v, G: v, B: v, A: 255}
		})
		if !shouldEncodePDFPageJPEG(img) {
			t.Fatal("expected continuous-tone grayscale scan/photo page to encode as JPEG")
		}
	})

	t.Run("pure vector text on white stays PNG", func(t *testing.T) {
		img := newPage(600, 800, func(x, y int) color.RGBA {
			if y%24 == 0 && x >= 60 && x <= 540 {
				return color.RGBA{R: 10, G: 10, B: 10, A: 255}
			}
			if y%24 == 1 && x >= 60 && x <= 540 {
				v := uint8(40 + (x*17)%180)
				return color.RGBA{R: v, G: v, B: v, A: 255}
			}
			return color.RGBA{R: 255, G: 255, B: 255, A: 255}
		})
		if shouldEncodePDFPageJPEG(img) {
			t.Fatal("expected vector text page on white background to stay PNG")
		}
	})

	t.Run("vector table with flat gray fills and AA edges stays PNG", func(t *testing.T) {
		shades := []uint8{220, 200, 180, 160, 140, 120}
		img := newPage(600, 800, func(x, y int) color.RGBA {
			if y < 400 {
				v := shades[(y/67)%len(shades)]
				if y%67 == 0 {
					// Simulated thin AA edge along table rule.
					v = uint8(30 + (x*29)%190)
				}
				return color.RGBA{R: v, G: v, B: v, A: 255}
			}
			return color.RGBA{R: 255, G: 255, B: 255, A: 255}
		})
		if shouldEncodePDFPageJPEG(img) {
			t.Fatal("expected flat gray vector table page to stay PNG")
		}
	})

	t.Run("flat gray slide with black text stays PNG", func(t *testing.T) {
		img := newPage(600, 800, func(x, y int) color.RGBA {
			if y%30 == 0 && x >= 40 && x <= 560 {
				return color.RGBA{R: 0, G: 0, B: 0, A: 255}
			}
			return color.RGBA{R: 204, G: 204, B: 204, A: 255}
		})
		if shouldEncodePDFPageJPEG(img) {
			t.Fatal("expected flat gray slide with vector text to stay PNG")
		}
	})

	t.Run("small or non-RGBA image stays PNG", func(t *testing.T) {
		small := newPage(64, 64, func(x, y int) color.RGBA {
			return color.RGBA{R: uint8(x * 4), G: uint8(y * 4), B: 128, A: 255}
		})
		if shouldEncodePDFPageJPEG(small) {
			t.Fatal("expected small image to stay PNG")
		}
		if shouldEncodePDFPageJPEG(image.NewGray(image.Rect(0, 0, 600, 800))) {
			t.Fatal("expected non-RGBA image to stay PNG")
		}
	})
}

func buildImageTestPDFBytes(colorSpace string, w, h int, pixels []byte) []byte {
	content := "q 612 0 0 792 0 0 cm /Im0 Do Q"
	objects := [][]byte{
		[]byte(`<< /Type /Catalog /Pages 2 0 R >>`),
		[]byte(`<< /Type /Pages /Kids [3 0 R] /Count 1 >>`),
		[]byte(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>`),
		append(
			append([]byte(fmt.Sprintf("<< /Type /XObject /Subtype /Image /Width %d /Height %d /ColorSpace /%s /BitsPerComponent 8 /Length %d >>\nstream\n", w, h, colorSpace, len(pixels))), pixels...),
			[]byte("\nendstream")...,
		),
		[]byte(fmt.Sprintf("<< /Length %d >>\nstream\n%s\nendstream", len(content), content)),
	}
	var buf bytes.Buffer
	buf.WriteString("%PDF-1.4\n")
	offsets := make([]int, len(objects))
	for i, obj := range objects {
		offsets[i] = buf.Len()
		fmt.Fprintf(&buf, "%d 0 obj\n", i+1)
		buf.Write(obj)
		buf.WriteString("\nendobj\n")
	}
	xref := buf.Len()
	fmt.Fprintf(&buf, "xref\n0 %d\n0000000000 65535 f \n", len(objects)+1)
	for _, off := range offsets {
		fmt.Fprintf(&buf, "%010d 00000 n \n", off)
	}
	fmt.Fprintf(&buf, "trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n", len(objects)+1, xref)
	return buf.Bytes()
}

func TestPDFRenderCoverAutoFormatJPEGAndPNG(t *testing.T) {
	rt := newPDFRuntime()
	defer rt.Close()

	const w, h = 64, 64
	colorPix := make([]byte, w*h*3)
	grayPix := make([]byte, w*h)
	for y := range h {
		for x := range w {
			off := (y*w + x) * 3
			colorPix[off] = byte((x*4 + y) % 256)
			colorPix[off+1] = byte((y*4 + x/2) % 256)
			colorPix[off+2] = byte(((x + y) * 2) % 256)
			grayPix[y*w+x] = byte(24 + ((x+y)*210)/(w+h))
		}
	}

	colorPDF := buildImageTestPDFBytes("DeviceRGB", w, h, colorPix)
	grayPDF := buildImageTestPDFBytes("DeviceGray", w, h, grayPix)
	vectorPDF := buildTestPDFBytes([]string{"Vector Cover Page"})

	for _, tc := range []struct {
		name     string
		pdf      []byte
		wantMIME string
	}{
		{"color photo PDF", colorPDF, "image/jpeg"},
		{"grayscale scan PDF", grayPDF, "image/jpeg"},
		{"vector text PDF", vectorPDF, "image/png"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			data, err := rt.renderCover(t.Context(), bytes.NewReader(tc.pdf), int64(len(tc.pdf)))
			if err != nil {
				t.Fatalf("renderCover: %v", err)
			}
			if got := DetectImageContentType(data); got != tc.wantMIME {
				t.Fatalf("DetectImageContentType = %q, want %q", got, tc.wantMIME)
			}
			if tc.wantMIME == "image/jpeg" {
				if _, err := jpeg.DecodeConfig(bytes.NewReader(data)); err != nil {
					t.Fatalf("invalid JPEG bytes: %v", err)
				}
			} else {
				if _, err := png.DecodeConfig(bytes.NewReader(data)); err != nil {
					t.Fatalf("invalid PNG bytes: %v", err)
				}
			}
		})
	}
}

func TestPDFPurgeBookIsolation(t *testing.T) {
	pathA := buildTestMultiPagePDF(t, 2, "PurgeBookA")
	pathB := buildTestMultiPagePDF(t, 2, "PurgeBookB")

	rt := newPDFRuntime()
	defer rt.Close()

	extractBook := func(ctx context.Context, path string) {
		t.Helper()
		f, err := os.Open(path)
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		info, err := f.Stat()
		if err != nil {
			t.Fatal(err)
		}
		if _, err := rt.extractPageText(ctx, f, info.Size(), 0); err != nil {
			t.Fatalf("extractPageText(%s): %v", path, err)
		}
	}

	// Build manifest for book-a (auto-tags bookID) and extract text for book-b via withPDFBookID.
	fA, err := os.Open(pathA)
	if err != nil {
		t.Fatal(err)
	}
	infoA, err := fA.Stat()
	if err != nil {
		_ = fA.Close()
		t.Fatal(err)
	}
	if _, err := rt.buildManifest(t.Context(), fA, infoA.Size(), "book-a", "ha", "Book A", "Author A"); err != nil {
		_ = fA.Close()
		t.Fatalf("buildManifest(book-a): %v", err)
	}
	_ = fA.Close()

	// Subsequent operation without explicit bookID preserves hit.bookID ("book-a").
	extractBook(t.Context(), pathA)
	extractBook(withPDFBookID(t.Context(), "book-b"), pathB)

	if got := pdfIdleCount(rt); got != 2 {
		t.Fatalf("idle count = %d, want 2", got)
	}

	// Deleting an unrelated book (e.g. an EPUB) must not evict any PDF sessions.
	rt.purgeBook("unrelated-epub")
	if got := pdfIdleCount(rt); got != 2 {
		t.Fatalf("idle count after purging unrelated book = %d, want 2", got)
	}

	// Purging book-a evicts only book-a and preserves book-b's reusable session.
	reusesBefore := rt.reuseCount.Load()
	opensBefore := rt.openCount.Load()
	rt.purgeBook("book-a")
	if got := pdfIdleCount(rt); got != 1 {
		t.Fatalf("idle count after purgeBook(book-a) = %d, want 1", got)
	}

	extractBook(withPDFBookID(t.Context(), "book-b"), pathB)
	if got := rt.reuseCount.Load(); got != reusesBefore+1 {
		t.Fatalf("expected book-b session reuse after purgeBook(book-a), reuseCount=%d want=%d", got, reusesBefore+1)
	}
	if got := rt.openCount.Load(); got != opensBefore {
		t.Fatalf("book-b should not have reopened, openCount=%d want=%d", got, opensBefore)
	}

	extractBook(withPDFBookID(t.Context(), "book-a"), pathA)
	if got := rt.openCount.Load(); got != opensBefore+1 {
		t.Fatalf("expected book-a to reopen after purgeBook(book-a), openCount=%d want=%d", got, opensBefore+1)
	}

	// Empty bookID delegates to purgeAll.
	rt.purgeBook("")
	if got := pdfIdleCount(rt); got != 0 {
		t.Fatalf("idle count after purgeBook(\"\") = %d, want 0", got)
	}

	// In-flight op started before purgeBook("book-a") must not park a zombie session on completion,
	// while a concurrent in-flight op for book-b still parks normally.
	inFlightA := make(chan struct{})
	releaseA := make(chan struct{})
	doneA := make(chan error, 1)
	go func() {
		f, err := os.Open(pathA)
		if err != nil {
			doneA <- err
			return
		}
		defer f.Close()
		info, err := f.Stat()
		if err != nil {
			doneA <- err
			return
		}
		doneA <- rt.withDocument(withPDFBookID(t.Context(), "book-a"), f, info.Size(), func(pdfium.Pdfium, *responses.OpenDocument) error {
			close(inFlightA)
			<-releaseA
			return nil
		})
	}()

	inFlightB := make(chan struct{})
	releaseB := make(chan struct{})
	doneB := make(chan error, 1)
	go func() {
		f, err := os.Open(pathB)
		if err != nil {
			doneB <- err
			return
		}
		defer f.Close()
		info, err := f.Stat()
		if err != nil {
			doneB <- err
			return
		}
		doneB <- rt.withDocument(withPDFBookID(t.Context(), "book-b"), f, info.Size(), func(pdfium.Pdfium, *responses.OpenDocument) error {
			close(inFlightB)
			<-releaseB
			return nil
		})
	}()

	awaitPDFTest(t, inFlightA, "book-a in-flight")
	awaitPDFTest(t, inFlightB, "book-b in-flight")
	rt.purgeBook("book-a")
	close(releaseA)
	close(releaseB)
	if err := awaitPDFTest(t, doneA, "book-a completion"); err != nil {
		t.Fatalf("book-a op: %v", err)
	}
	if err := awaitPDFTest(t, doneB, "book-b completion"); err != nil {
		t.Fatalf("book-b op: %v", err)
	}
	rt.mu.Lock()
	idleCount := len(rt.idle)
	var remainingBookID string
	if idleCount == 1 {
		remainingBookID = rt.idle[0].bookID
	}
	rt.mu.Unlock()
	if idleCount != 1 || remainingBookID != "book-b" {
		t.Fatalf("expected only book-b parked after in-flight purgeBook(book-a), got count=%d bookID=%q", idleCount, remainingBookID)
	}
}

func TestPDFParkSessionPerBookLimit(t *testing.T) {
	pathA := buildTestMultiPagePDF(t, 1, "LimitA")
	pathB := buildTestMultiPagePDF(t, 1, "LimitB")
	infoA, err := os.Stat(pathA)
	if err != nil {
		t.Fatal(err)
	}
	infoB, err := os.Stat(pathB)
	if err != nil {
		t.Fatal(err)
	}

	makeFakeSession := func(bookID string, info os.FileInfo) (*pdfIdleSession, chan struct{}, *atomic.Int32) {
		docClosed := make(chan struct{})
		var instClosed atomic.Int32
		return &pdfIdleSession{
			bookID: bookID,
			info:   info,
			doc:    &responses.OpenDocument{},
			instance: pdfTestOpenInstance{
				docClosed: docClosed,
				closeFn: func() error {
					instClosed.Add(1)
					return nil
				},
			},
			swappable: newPDFSwappableReaderAt(nil),
		}, docClosed, &instClosed
	}

	t.Run("third session for same book evicts oldest same-book session and spares other book", func(t *testing.T) {
		rt := newPDFRuntime()
		rt.idleTTL = 10 * time.Second
		defer rt.Close()

		sessB, _, closedB := makeFakeSession("book-b", infoB)
		sessA1, docClosedA1, closedA1 := makeFakeSession("book-a", infoA)
		sessA2, _, closedA2 := makeFakeSession("book-a", infoA)
		sessA3, _, closedA3 := makeFakeSession("book-a", infoA)

		park := func(s *pdfIdleSession) (bool, []*pdfIdleSession) {
			rt.mu.Lock()
			rt.activeOps++
			rt.mu.Unlock()
			parked, evicted := rt.parkSession(s, false)
			rt.closeEvictedSessions(evicted)
			return parked, evicted
		}

		if parked, evicted := park(sessB); !parked || len(evicted) != 0 {
			t.Fatalf("park(book-b) = (%v, %d), want (true, 0)", parked, len(evicted))
		}
		if parked, evicted := park(sessA1); !parked || len(evicted) != 0 {
			t.Fatalf("park(book-a #1) = (%v, %d), want (true, 0)", parked, len(evicted))
		}
		if parked, evicted := park(sessA2); !parked || len(evicted) != 0 {
			t.Fatalf("park(book-a #2) = (%v, %d), want (true, 0)", parked, len(evicted))
		}

		// Parking a 3rd session for book-a must evict book-a #1 (not book-b!) and keep book-a <= 2.
		parked, evicted := park(sessA3)
		if !parked || len(evicted) != 1 || evicted[0] != sessA1 {
			t.Fatalf("park(book-a #3) = (%v, %v), want eviction of sessA1", parked, evicted)
		}
		awaitPDFTest(t, docClosedA1, "sessA1 doc close")
		if closedA1.Load() != 1 {
			t.Fatalf("sessA1 close count = %d, want 1", closedA1.Load())
		}
		if closedB.Load() != 0 || closedA2.Load() != 0 || closedA3.Load() != 0 {
			t.Fatalf("unexpected close on surviving sessions: B=%d A2=%d A3=%d",
				closedB.Load(), closedA2.Load(), closedA3.Load())
		}

		rt.mu.Lock()
		var countA, countB int
		for _, s := range rt.idle {
			switch s.bookID {
			case "book-a":
				countA++
			case "book-b":
				countB++
			}
		}
		activeOps := rt.activeOps
		rt.mu.Unlock()
		if countA != 2 || countB != 1 || activeOps != 0 {
			t.Fatalf("idle distribution = (A:%d, B:%d) activeOps=%d, want (2, 1) activeOps=0", countA, countB, activeOps)
		}
	})

	t.Run("same file without bookID still enforces per-book cap of 2", func(t *testing.T) {
		rt := newPDFRuntime()
		rt.idleTTL = 10 * time.Second
		defer rt.Close()

		for range 3 {
			s, _, _ := makeFakeSession("", infoA)
			rt.mu.Lock()
			rt.activeOps++
			rt.mu.Unlock()
			parked, evicted := rt.parkSession(s, false)
			rt.closeEvictedSessions(evicted)
			if !parked {
				t.Fatal("expected session to park")
			}
		}
		if got := pdfIdleCount(rt); got != pdfMaxIdleDocsPerBook {
			t.Fatalf("idle count for single file = %d, want %d", got, pdfMaxIdleDocsPerBook)
		}
	})
}

type pdfTestClosablePool struct {
	pdfium.Pool
	closed atomic.Int32
}

func (p *pdfTestClosablePool) Close() error {
	p.closed.Add(1)
	return nil
}

func TestPDFBorrowRawPoolConcurrencyAndClose(t *testing.T) {
	t.Run("cold init does not block purgeBook or status checks and coalesces callers", func(t *testing.T) {
		rt := newPDFRuntime()
		defer rt.Close()

		var initCalls atomic.Int32
		initStarted := make(chan struct{})
		releaseInit := make(chan struct{})
		fakePool := &pdfTestClosablePool{}

		rt.initPoolFn = func(string) (pdfium.Pool, wazero.CompilationCache, error) {
			if initCalls.Add(1) == 1 {
				close(initStarted)
			}
			<-releaseInit
			return fakePool, nil, nil
		}

		const callers = 6
		type borrowRes struct {
			pool pdfium.Pool
			err  error
		}
		resCh := make(chan borrowRes, callers)
		for range callers {
			go func() {
				pool, release, err := rt.borrowRawPool()
				if err == nil {
					release()
				}
				resCh <- borrowRes{pool: pool, err: err}
			}()
		}

		awaitPDFTest(t, initStarted, "cold init start")

		// While slow WASM initialization is blocked inside initMu, mu-protected
		// operations (purgeBook, purgeAll, status checks) must not block.
		nonBlockingDone := make(chan struct{})
		go func() {
			rt.purgeBook("book-x")
			rt.purgeAll()
			_ = pdfIdleCount(rt)
			close(nonBlockingDone)
		}()
		select {
		case <-nonBlockingDone:
		case <-time.After(time.Second):
			t.Fatal("purgeBook/status check blocked while borrowRawPool was initializing")
		}

		close(releaseInit)
		for range callers {
			res := awaitPDFTest(t, resCh, "borrowRawPool completion")
			if res.err != nil {
				t.Fatalf("borrowRawPool error: %v", res.err)
			}
			if res.pool != fakePool {
				t.Fatalf("unexpected pool pointer returned")
			}
		}
		if got := initCalls.Load(); got != 1 {
			t.Fatalf("initPoolFn calls = %d, want 1", got)
		}
	})

	t.Run("Close during cold init does not block and closes late-initialized pool", func(t *testing.T) {
		rt := newPDFRuntime()

		var initCalls atomic.Int32
		initStarted := make(chan struct{})
		releaseInit := make(chan struct{})
		fakePool := &pdfTestClosablePool{}

		rt.initPoolFn = func(string) (pdfium.Pool, wazero.CompilationCache, error) {
			if initCalls.Add(1) == 1 {
				close(initStarted)
			}
			<-releaseInit
			return fakePool, nil, nil
		}

		firstDone := make(chan error, 1)
		secondDone := make(chan error, 1)
		go func() {
			_, release, err := rt.borrowRawPool()
			if err == nil {
				release()
			}
			firstDone <- err
		}()
		awaitPDFTest(t, initStarted, "cold init start before Close")

		// Second caller queues behind initMu while first caller is initializing.
		go func() {
			_, release, err := rt.borrowRawPool()
			if err == nil {
				release()
			}
			secondDone <- err
		}()

		// Close must complete immediately without blocking on cold WASM init.
		closeDone := make(chan error, 1)
		go func() {
			closeDone <- rt.Close()
		}()
		select {
		case err := <-closeDone:
			if err != nil {
				t.Fatalf("Close returned error: %v", err)
			}
		case <-time.After(time.Second):
			t.Fatal("Close blocked while borrowRawPool was initializing")
		}

		// Finish the in-flight init; pool must be closed and both callers must get closed error.
		close(releaseInit)
		if err := awaitPDFTest(t, firstDone, "first borrowRawPool after Close"); err == nil {
			t.Fatal("expected closed error from first borrowRawPool")
		}
		if err := awaitPDFTest(t, secondDone, "second borrowRawPool after Close"); err == nil {
			t.Fatal("expected closed error from second borrowRawPool")
		}
		if got := fakePool.closed.Load(); got != 1 {
			t.Fatalf("late-initialized pool Close count = %d, want 1", got)
		}
		if got := initCalls.Load(); got != 1 {
			t.Fatalf("expected no init after Close, initCalls = %d", got)
		}

		// Subsequent borrowRawPool after Close must fail immediately without invoking initPoolFn.
		if _, _, err := rt.borrowRawPool(); err == nil {
			t.Fatal("expected error from borrowRawPool after Close")
		}
		if got := initCalls.Load(); got != 1 {
			t.Fatalf("initPoolFn called after Close: %d", got)
		}
	})
}
