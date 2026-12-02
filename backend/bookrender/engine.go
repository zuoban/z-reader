package bookrender

import (
	"context"
	"fmt"
	"os"
	"strings"

	"z-reader/backend/internal/singleflight"
	"z-reader/backend/models"
)

const MaxSearchResults = 500

type Engine struct {
	cache      *diskCache
	pdf        *pdfRuntime
	manifestSF singleflight.Group[*BookManifest]
	sectionSF  singleflight.Group[*SectionCachePayload]
	pdfImgSF   singleflight.Group[[]byte]
	pdfTextSF  singleflight.Group[*RenderedPDFPageText]
}

func NewEngine(cacheDir string, maxCacheBytes int64) *Engine {
	return &Engine{
		cache: newDiskCache(cacheDir, maxCacheBytes),
		pdf:   newPDFRuntime(),
	}
}

func (e *Engine) Close() error {
	if e == nil {
		return nil
	}
	e.cache.Close()
	if e.pdf != nil {
		return e.pdf.Close()
	}
	return nil
}

func (e *Engine) PurgeBook(bookID string) error {
	if e == nil || e.cache == nil {
		return nil
	}
	return e.cache.PurgeBook(bookID)
}

func (e *Engine) cacheKeyForBook(book *models.Book, file *os.File) (string, int64, error) {
	info, err := file.Stat()
	if err != nil {
		return "", 0, err
	}
	return bookCacheKey(book.ID, book.ContentHash, info.Size(), info.ModTime()), info.Size(), nil
}

func versionTagForBook(book *models.Book, cacheKey string) string {
	if len(book.ContentHash) >= 12 {
		return book.ContentHash[:12]
	}
	if len(cacheKey) > 16 {
		return cacheKey[len(cacheKey)-16:]
	}
	return cacheKey
}

func (e *Engine) GetManifest(book *models.Book, file *os.File) (*BookManifest, error) {
	cacheKey, size, err := e.cacheKeyForBook(book, file)
	if err != nil {
		return nil, err
	}
	var cached BookManifest
	if e.cache.ReadJSON(cacheKey, "manifest.json", &cached) && len(cached.Sections) > 0 {
		cached.BookID = book.ID
		cached.ContentHash = book.ContentHash
		return &cached, nil
	}

	return e.manifestSF.Do(cacheKey, func() (*BookManifest, error) {
		var rechecked BookManifest
		if e.cache.ReadJSON(cacheKey, "manifest.json", &rechecked) && len(rechecked.Sections) > 0 {
			rechecked.BookID = book.ID
			rechecked.ContentHash = book.ContentHash
			return &rechecked, nil
		}

		format := strings.ToLower(strings.TrimSpace(book.Format))
		var manifest *BookManifest
		switch format {
		case "epub":
			eb, err := openEPUBBook(file, size)
			if err != nil {
				return nil, err
			}
			manifest = eb.buildManifest(book.ID, book.ContentHash, book.Title, book.Author)
		case "mobi", "azw3":
			mb, err := openMOBIBook(file, size)
			if err != nil {
				return nil, err
			}
			manifest = mb.buildManifest(book.ID, book.ContentHash, format, book.Title, book.Author)
		case "pdf":
			manifest, err = e.pdf.buildManifest(file, size, book.ID, book.ContentHash, book.Title, book.Author)
			if err != nil {
				return nil, err
			}
		default:
			return nil, ErrUnsupportedFormat
		}

		_ = e.cache.WriteJSON(cacheKey, "manifest.json", manifest)
		return manifest, nil
	})
}

func (e *Engine) getSectionPayload(book *models.Book, file *os.File, sectionIndex int) (*SectionCachePayload, error) {
	if sectionIndex < 0 {
		return nil, ErrSectionNotFound
	}
	cacheKey, size, err := e.cacheKeyForBook(book, file)
	if err != nil {
		return nil, err
	}
	cacheFile := fmt.Sprintf("sec-%d.json", sectionIndex)
	var cached SectionCachePayload
	if e.cache.ReadJSON(cacheKey, cacheFile, &cached) {
		return &cached, nil
	}

	sfKey := fmt.Sprintf("%s:%d", cacheKey, sectionIndex)
	return e.sectionSF.Do(sfKey, func() (*SectionCachePayload, error) {
		var rechecked SectionCachePayload
		if e.cache.ReadJSON(cacheKey, cacheFile, &rechecked) {
			return &rechecked, nil
		}

		format := strings.ToLower(strings.TrimSpace(book.Format))
		versionTag := versionTagForBook(book, cacheKey)
		var payload *SectionCachePayload
		switch format {
		case "epub":
			eb, err := openEPUBBook(file, size)
			if err != nil {
				return nil, err
			}
			payload, err = eb.renderSection(book.ID, versionTag, sectionIndex)
			if err != nil {
				return nil, err
			}
		case "mobi", "azw3":
			mb, err := openMOBIBook(file, size)
			if err != nil {
				return nil, err
			}
			payload, err = mb.renderSection(book.ID, versionTag, sectionIndex)
			if err != nil {
				return nil, err
			}
		default:
			return nil, ErrUnsupportedFormat
		}

		_ = e.cache.WriteJSON(cacheKey, cacheFile, payload)
		return payload, nil
	})
}

func (e *Engine) GetSection(book *models.Book, file *os.File, sectionIndex int) (*RenderedSection, error) {
	payload, err := e.getSectionPayload(book, file, sectionIndex)
	if err != nil {
		return nil, err
	}
	sec := payload.Section
	return &sec, nil
}

func (e *Engine) GetResource(book *models.Book, file *os.File, relPath string) (*ResourceData, error) {
	cacheKey, size, err := e.cacheKeyForBook(book, file)
	if err != nil {
		return nil, err
	}
	format := strings.ToLower(strings.TrimSpace(book.Format))
	var res *ResourceData
	switch format {
	case "epub":
		eb, err := openEPUBBook(file, size)
		if err != nil {
			return nil, err
		}
		res, err = eb.readResource(relPath)
		if err != nil {
			return nil, err
		}
	case "mobi", "azw3":
		res, err = readMOBIResource(file, size, relPath)
		if err != nil {
			return nil, err
		}
	default:
		return nil, ErrResourceNotFound
	}
	res.ETag = fmt.Sprintf(`"%s:%s"`, versionTagForBook(book, cacheKey), cleanZipPath(relPath))
	return res, nil
}

func (e *Engine) GetPDFPageImage(book *models.Book, file *os.File, pageIndex, requestedWidth int) ([]byte, string, error) {
	if strings.ToLower(strings.TrimSpace(book.Format)) != "pdf" {
		return nil, "", ErrUnsupportedFormat
	}
	if pageIndex < 0 {
		return nil, "", ErrPageNotFound
	}
	cacheKey, size, err := e.cacheKeyForBook(book, file)
	if err != nil {
		return nil, "", err
	}
	w := quantizePDFWidth(requestedWidth)
	cacheFile := fmt.Sprintf("pdf-p%d-w%d.png", pageIndex, w)
	etag := fmt.Sprintf(`"%s:p%d-w%d"`, versionTagForBook(book, cacheKey), pageIndex, w)

	if data, ok := e.cache.ReadBytes(cacheKey, cacheFile); ok {
		return data, etag, nil
	}

	sfKey := fmt.Sprintf("%s:img:%d:%d", cacheKey, pageIndex, w)
	data, err := e.pdfImgSF.Do(sfKey, func() ([]byte, error) {
		if data, ok := e.cache.ReadBytes(cacheKey, cacheFile); ok {
			return data, nil
		}
		imgBytes, err := e.pdf.renderPageImage(file, size, pageIndex, w)
		if err != nil {
			return nil, err
		}
		_ = e.cache.WriteBytes(cacheKey, cacheFile, imgBytes)
		return imgBytes, nil
	})
	if err != nil {
		return nil, "", err
	}
	return data, etag, nil
}

func (e *Engine) GetPDFPageText(book *models.Book, file *os.File, pageIndex int) (*RenderedPDFPageText, string, error) {
	if strings.ToLower(strings.TrimSpace(book.Format)) != "pdf" {
		return nil, "", ErrUnsupportedFormat
	}
	if pageIndex < 0 {
		return nil, "", ErrPageNotFound
	}
	cacheKey, size, err := e.cacheKeyForBook(book, file)
	if err != nil {
		return nil, "", err
	}
	cacheFile := fmt.Sprintf("pdf-p%d-text.json", pageIndex)
	etag := fmt.Sprintf(`"%s:p%d-text"`, versionTagForBook(book, cacheKey), pageIndex)

	var cached RenderedPDFPageText
	if e.cache.ReadJSON(cacheKey, cacheFile, &cached) {
		return &cached, etag, nil
	}

	sfKey := fmt.Sprintf("%s:text:%d", cacheKey, pageIndex)
	textLayer, err := e.pdfTextSF.Do(sfKey, func() (*RenderedPDFPageText, error) {
		var rechecked RenderedPDFPageText
		if e.cache.ReadJSON(cacheKey, cacheFile, &rechecked) {
			return &rechecked, nil
		}
		extracted, err := e.pdf.extractPageText(file, size, pageIndex)
		if err != nil {
			return nil, err
		}
		_ = e.cache.WriteJSON(cacheKey, cacheFile, extracted)
		return extracted, nil
	})
	if err != nil {
		return nil, "", err
	}
	return textLayer, etag, nil
}

// SearchContent scans every chapter (or PDF page text layer) and emits progress and match events.
func (e *Engine) SearchContent(
	ctx context.Context,
	book *models.Book,
	file *os.File,
	query string,
	emit func(ContentSearchEvent) error,
) error {
	trimmed := strings.TrimSpace(query)
	if trimmed == "" {
		total := 0
		truncated := false
		return emit(ContentSearchEvent{Type: "done", Total: &total, Truncated: &truncated})
	}

	manifest, err := e.GetManifest(book, file)
	if err != nil {
		return err
	}
	totalSections := len(manifest.Sections)
	if totalSections == 0 {
		total := 0
		truncated := false
		return emit(ContentSearchEvent{Type: "done", Total: &total, Truncated: &truncated})
	}

	totalMatches := 0
	truncated := false

	for i, secMeta := range manifest.Sections {
		if ctx != nil && ctx.Err() != nil {
			return ctx.Err()
		}

		var items []SearchMatchItem
		if manifest.Mode == ModePaged {
			textLayer, _, pageErr := e.GetPDFPageText(book, file, i)
			if pageErr == nil && textLayer != nil {
				for _, span := range textLayer.Spans {
					for _, m := range FindCaseInsensitiveMatches(span.Text, trimmed) {
						items = append(items, SearchMatchItem{
							CFI:     fmt.Sprintf("zr:v1:page=%d&blk=%d&off=%d&eoff=%d", i, span.Index, m.StartUTF16, m.EndUTF16),
							Excerpt: buildSearchExcerpt(span.Text, m.StartByte, m.EndByte),
						})
						if totalMatches+len(items) >= MaxSearchResults {
							truncated = true
							break
						}
					}
					if truncated {
						break
					}
				}
			}
		} else {
			payload, secErr := e.getSectionPayload(book, file, i)
			if secErr == nil && payload != nil {
				for _, blk := range payload.Blocks {
					for _, m := range FindCaseInsensitiveMatches(blk.Text, trimmed) {
						items = append(items, SearchMatchItem{
							CFI:     fmt.Sprintf("zr:v1:sec=%d&blk=%d&off=%d&eblk=%d&eoff=%d", i, blk.Index, m.StartUTF16, blk.Index, m.EndUTF16),
							Excerpt: buildSearchExcerpt(blk.Text, m.StartByte, m.EndByte),
						})
						if totalMatches+len(items) >= MaxSearchResults {
							truncated = true
							break
						}
					}
					if truncated {
						break
					}
				}
			}
		}

		progress := float64(i+1) / float64(totalSections)
		if err := emit(ContentSearchEvent{
			Type:     "progress",
			Progress: &progress,
		}); err != nil {
			return err
		}

		if len(items) > 0 {
			totalMatches += len(items)
			secIdx := i
			if err := emit(ContentSearchEvent{
				Type:         "results",
				Section:      &secIdx,
				SectionLabel: secMeta.Label,
				Items:        items,
			}); err != nil {
				return err
			}
		}

		if truncated {
			break
		}
	}

	return emit(ContentSearchEvent{
		Type:      "done",
		Total:     &totalMatches,
		Truncated: &truncated,
	})
}
