package bookrender

import (
	"bytes"
	"context"
	"fmt"
	"image/png"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"z-reader/backend/models"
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

	imgBytes, etag, err := engine.GetPDFPageImage(book, f, 0, 1200)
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
	text0, _, err := engine.GetPDFPageText(book, f, 0)
	if err != nil {
		t.Fatalf("GetPDFPageText(0): %v", err)
	}
	if len(text0.Spans) == 0 || !strings.Contains(text0.Spans[0].Text, "Hello PDF Page 1 Top") {
		t.Fatalf("unexpected page 0 text spans: %+v", text0.Spans)
	}
	if text0.Spans[0].Top > 0.3 {
		t.Fatalf("page 0 text expected near top (Top <= 0.3), got Top=%f", text0.Spans[0].Top)
	}

	text1, _, err := engine.GetPDFPageText(book, f, 1)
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

func TestPDFSearchReturnsWorkersBeforeStreaming(t *testing.T) {
	engine := NewEngine(t.TempDir(), 64*1024*1024)
	defer engine.Close()

	file, err := os.Open(buildTestTwoPagePDF(t))
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()

	book := &models.Book{ID: "pdf-search", Format: "pdf"}
	if _, _, err := engine.GetPDFPageText(book, file, 0); err != nil {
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

		pool, err := engine.pdf.getPool()
		if err != nil {
			return err
		}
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
