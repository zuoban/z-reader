package bookrender

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"image/png"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/klippa-app/go-pdfium"
	"github.com/klippa-app/go-pdfium/requests"
	"github.com/klippa-app/go-pdfium/responses"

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
