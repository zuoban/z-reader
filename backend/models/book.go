package models

import (
	"encoding/json"
	"time"
)

type Book struct {
	ID              string     `json:"id"`
	UserID          string     `json:"user_id"`
	Title           string     `json:"title"`
	Author          string     `json:"author"`
	Filename        string     `json:"filename"`
	Format          string     `json:"format"`
	Size            int64      `json:"size"`
	ContentHash     string     `json:"content_hash,omitempty"`
	CoverPath       string     `json:"cover_path,omitempty"`
	CoverThumbPath  string     `json:"cover_thumb_path,omitempty"`
	CoverMissing    bool       `json:"cover_missing,omitempty"`
	ProcessingState string     `json:"processing_state,omitempty"`
	Category        *string    `json:"category,omitempty"`
	Series          string     `json:"series,omitempty"`
	SeriesIndex     int        `json:"series_index,omitempty"`
	Tags            []string   `json:"tags,omitempty"`
	CreatedAt       time.Time  `json:"created_at"`
	LastReadAt      *time.Time `json:"last_read_at,omitempty"`
	ReadingStatus   string     `json:"reading_status,omitempty"`
	Favorite        bool       `json:"favorite"`

	// Keep explicit edits distinguishable from fallback metadata after a restart.
	PendingTitleEdited  bool           `json:"-"`
	PendingAuthorEdited bool           `json:"-"`
	CoverThumbChecked   bool           `json:"-"`
	TitleOrigin         MetadataOrigin `json:"-"`
	AuthorOrigin        MetadataOrigin `json:"-"`
	CoverOrigin         MetadataOrigin `json:"-"`
}

// A zero origin is unknown (legacy data). The edit count survives automatic
// replacements so a queued refresh can detect a later edit, even to the same value.
type MetadataOrigin struct {
	Automatic bool   `json:"automatic,omitempty"`
	Edits     uint64 `json:"edits,omitempty"`
}

func (o *MetadataOrigin) MarkEdited() {
	o.Automatic = false
	o.Edits++
}

func (o MetadataOrigin) Manual() bool {
	return !o.Automatic && o.Edits != 0
}

type MetadataEdits struct {
	Title  uint64 `json:"title,omitempty"`
	Author uint64 `json:"author,omitempty"`
	Cover  uint64 `json:"cover,omitempty"`
}

func (b *Book) MetadataEdits() MetadataEdits {
	return MetadataEdits{b.TitleOrigin.Edits, b.AuthorOrigin.Edits, b.CoverOrigin.Edits}
}

type bookAlias Book

type dbBook struct {
	*bookAlias
	PendingTitleEdited  bool           `json:"pending_title_edited,omitempty"`
	PendingAuthorEdited bool           `json:"pending_author_edited,omitempty"`
	CoverThumbChecked   bool           `json:"cover_thumb_checked,omitempty"`
	TitleOrigin         MetadataOrigin `json:"title_origin,omitzero"`
	AuthorOrigin        MetadataOrigin `json:"author_origin,omitzero"`
	CoverOrigin         MetadataOrigin `json:"cover_origin,omitzero"`
}

// MarshalDB serializes Book for database storage (includes all fields).
func (b Book) MarshalDB() ([]byte, error) {
	alias := bookAlias(b)
	return json.Marshal(dbBook{
		bookAlias:           &alias,
		PendingTitleEdited:  b.PendingTitleEdited,
		PendingAuthorEdited: b.PendingAuthorEdited,
		CoverThumbChecked:   b.CoverThumbChecked,
		TitleOrigin:         b.TitleOrigin,
		AuthorOrigin:        b.AuthorOrigin,
		CoverOrigin:         b.CoverOrigin,
	})
}

// UnmarshalDB deserializes Book from database storage.
func (b *Book) UnmarshalDB(data []byte) error {
	var raw bookAlias
	db := dbBook{bookAlias: &raw}
	if err := json.Unmarshal(data, &db); err != nil {
		return err
	}
	*b = Book(raw)
	b.PendingTitleEdited = db.PendingTitleEdited
	b.PendingAuthorEdited = db.PendingAuthorEdited
	b.CoverThumbChecked = db.CoverThumbChecked
	b.TitleOrigin = db.TitleOrigin
	b.AuthorOrigin = db.AuthorOrigin
	b.CoverOrigin = db.CoverOrigin
	// Older pending uploads only recorded these flags. Preserve their edits
	// when initial processing clears the flags, including explicitly empty text.
	if b.PendingTitleEdited && !b.TitleOrigin.Manual() {
		b.TitleOrigin.MarkEdited()
	}
	if b.PendingAuthorEdited && !b.AuthorOrigin.Manual() {
		b.AuthorOrigin.MarkEdited()
	}
	return nil
}

const (
	BookProcessingPending = "pending"
	BookProcessingReady   = "ready"
	BookProcessingFailed  = "failed"
)

type Progress struct {
	BookID     string    `json:"book_id"`
	UserID     string    `json:"user_id"`
	CFI        string    `json:"cfi"`
	Percentage float64   `json:"percentage"`
	DeviceID   string    `json:"device_id,omitempty"`
	UpdatedAt  time.Time `json:"updated_at"`
}

type Bookmark struct {
	ID         string    `json:"id"`
	BookID     string    `json:"book_id"`
	UserID     string    `json:"user_id"`
	CFI        string    `json:"cfi"`
	Percentage float64   `json:"percentage"`
	Chapter    string    `json:"chapter,omitempty"`
	Quote      string    `json:"quote,omitempty"`
	Mark       string    `json:"mark,omitempty"`
	Note       string    `json:"note,omitempty"`
	CreatedAt  time.Time `json:"created_at"`
}

type Session struct {
	Token     string    `json:"token"`
	CreatedAt time.Time `json:"created_at"`
	ExpiresAt time.Time `json:"expires_at"`
}
