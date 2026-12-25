package bookrender

import "errors"

const (
	ModeReflow = "reflow"
	ModePaged  = "paged"
)

var (
	ErrUnsupportedFormat = errors.New("unsupported book format")
	ErrSectionNotFound   = errors.New("section not found")
	ErrPageNotFound      = errors.New("page not found")
	ErrResourceNotFound  = errors.New("resource not found")
)

type BookManifest struct {
	BookID      string            `json:"book_id"`
	ContentHash string            `json:"content_hash,omitempty"`
	Format      string            `json:"format"`
	Mode        string            `json:"mode"`
	Title       string            `json:"title"`
	Author      string            `json:"author"`
	Dir         string            `json:"dir,omitempty"`
	Language    string            `json:"language,omitempty"`
	TotalWeight int64             `json:"total_weight"`
	TOC         []ManifestTOCItem `json:"toc"`
	Sections    []ManifestSection `json:"sections"`
}

type ManifestTOCItem struct {
	Label    string            `json:"label"`
	Href     string            `json:"href"`
	Section  int               `json:"section"`
	Anchor   string            `json:"anchor,omitempty"`
	Subitems []ManifestTOCItem `json:"subitems,omitempty"`
}

type ManifestSection struct {
	Index     int     `json:"index"`
	ID        string  `json:"id"`
	Label     string  `json:"label,omitempty"`
	Weight    int64   `json:"weight"`
	StartFrac float64 `json:"start_frac"`
	EndFrac   float64 `json:"end_frac"`
	Linear    bool    `json:"linear"`
	Width     float64 `json:"width,omitempty"`
	Height    float64 `json:"height,omitempty"`
}

type RenderedSection struct {
	Index      int            `json:"index"`
	HTML       string         `json:"html"`
	CSS        string         `json:"css"`
	BlockCount int            `json:"block_count"`
	CharCount  int            `json:"char_count"`
	Anchors    map[string]int `json:"anchors,omitempty"`
}

type PlainBlock struct {
	Index int    `json:"index"`
	Text  string `json:"text"`
}

type SectionCachePayload struct {
	Section RenderedSection `json:"section"`
	Blocks  []PlainBlock    `json:"blocks"`
}

type PDFTextSpan struct {
	Index  int     `json:"index"`
	Text   string  `json:"text"`
	Left   float64 `json:"left"`
	Top    float64 `json:"top"`
	Width  float64 `json:"width"`
	Height float64 `json:"height"`
}

type RenderedPDFPageText struct {
	Page   int           `json:"page"`
	Width  float64       `json:"width"`
	Height float64       `json:"height"`
	Spans  []PDFTextSpan `json:"spans"`
}

type ResourceData struct {
	Data        []byte
	ContentType string
	ETag        string
}

type SearchExcerpt struct {
	Pre   string `json:"pre"`
	Match string `json:"match"`
	Post  string `json:"post"`
}

type SearchMatchItem struct {
	CFI     string        `json:"cfi"`
	Excerpt SearchExcerpt `json:"excerpt"`
	// Approximate position for library previews, separate from scan progress.
	Position float64 `json:"-"`
}

type ContentSearchEvent struct {
	Type         string            `json:"type"`
	Progress     *float64          `json:"progress,omitempty"`
	Section      *int              `json:"section,omitempty"`
	SectionLabel string            `json:"section_label,omitempty"`
	Items        []SearchMatchItem `json:"items,omitempty"`
	Total        *int              `json:"total,omitempty"`
	Truncated    *bool             `json:"truncated,omitempty"`
	Skipped      int               `json:"skipped_sections,omitempty"`
	HasText      bool              `json:"-"`
}
