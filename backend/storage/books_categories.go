package storage

import (
	"bytes"
	"encoding/json"
	"slices"
	"strings"

	"go.etcd.io/bbolt"

	"z-reader/backend/models"
)

// BookLibrarySummary contains the small amount of aggregate data needed to
// render filters without transferring every book in a large library.
type BookLibrarySummary struct {
	Total         int            `json:"total"`
	Uncategorized int            `json:"uncategorized"`
	Categories    map[string]int `json:"categories"`
	Series        map[string]int `json:"series,omitempty"`
	Tags          map[string]int `json:"tags,omitempty"`
}

type ResumeBook struct {
	ID             string  `json:"id"`
	Title          string  `json:"title"`
	Author         string  `json:"author"`
	Format         string  `json:"format,omitempty"`
	CoverPath      string  `json:"cover_path,omitempty"`
	CoverThumbPath string  `json:"cover_thumb_path,omitempty"`
	CoverMissing   bool    `json:"cover_missing,omitempty"`
	Percentage     float64 `json:"percentage"`
}

func (db *DB) GetBookLibrarySummary(userID string) (BookLibrarySummary, error) {
	summary := BookLibrarySummary{Categories: make(map[string]int)}
	err := db.View(func(tx *bbolt.Tx) error {
		var err error
		summary, err = loadLibrarySummary(tx, userID)
		return err
	})
	return summary, err
}

// GetBookLibrarySummaryAndResume fetches shelf counts and the latest unfinished book in one read txn.
func (db *DB) GetBookLibrarySummaryAndResume(userID string) (BookLibrarySummary, *ResumeBook, error) {
	summary := BookLibrarySummary{Categories: make(map[string]int)}
	var resume *ResumeBook
	err := db.View(func(tx *bbolt.Tx) error {
		var err error
		summary, err = loadLibrarySummary(tx, userID)
		if err != nil {
			return err
		}
		resume, err = loadResumeBookInTx(tx, userID)
		return err
	})
	return summary, resume, err
}

// GetResumeBook walks saved positions from newest to oldest and stops at the
// first unfinished book. The result is independent of the current shelf page.
func (db *DB) GetResumeBook(userID string) (*ResumeBook, error) {
	var result *ResumeBook
	err := db.View(func(tx *bbolt.Tx) error {
		var err error
		result, err = loadResumeBookInTx(tx, userID)
		return err
	})
	return result, err
}

func loadResumeBookInTx(tx *bbolt.Tx, userID string) (*ResumeBook, error) {
	prefix := progressTimeIndexPrefix(userID)
	end := append([]byte(nil), prefix...)
	end[len(end)-1]++
	cursor := tx.Bucket(ProgressTimeIndex).Cursor()
	key, bookID := cursor.Seek(end)
	if key == nil {
		key, bookID = cursor.Last()
	} else {
		key, bookID = cursor.Prev()
	}
	progressBucket := tx.Bucket(ProgressBucket)
	for ; bytes.HasPrefix(key, prefix); key, bookID = cursor.Prev() {
		id := string(bookID)
		data := progressBucket.Get(progressKey(userID, id))
		if data == nil {
			continue
		}
		var progress models.Progress
		if err := json.Unmarshal(data, &progress); err != nil {
			return nil, err
		}
		if progress.CFI == "" || progress.Percentage <= 0 || progress.Percentage >= 100 {
			continue
		}
		book, err := getOwnedBookInTx(tx, id, userID)
		if err == ErrNotFound {
			continue
		}
		if err != nil {
			return nil, err
		}
		if book.ReadingStatus != "" && book.ReadingStatus != "reading" {
			continue
		}
		title := strings.TrimSpace(book.Title)
		if title == "" {
			title = book.Filename
		}
		return &ResumeBook{
			ID:             id,
			Title:          title,
			Author:         book.Author,
			Format:         book.Format,
			CoverPath:      book.CoverPath,
			CoverThumbPath: book.CoverThumbPath,
			CoverMissing:   book.CoverMissing,
			Percentage:     progress.Percentage,
		}, nil
	}
	return nil, nil
}

func (db *DB) UpdateBooksCategory(ids []string, userID string, category *string) ([]models.Book, error) {
	var books []models.Book
	err := db.Update(func(tx *bbolt.Tx) error {
		var err error
		books, err = updateBooksCategoryInTx(tx, ids, userID, category, true)
		return err
	})
	if err == nil && len(books) > 0 {
		db.bumpSummaryRev()
	}
	return books, err
}

func categoryForBook(book *models.Book) string {
	if book == nil || book.Category == nil {
		return ""
	}
	return strings.TrimSpace(*book.Category)
}

func loadLibrarySummary(tx *bbolt.Tx, userID string) (BookLibrarySummary, error) {
	summary := BookLibrarySummary{Categories: make(map[string]int)}
	if userID == "" {
		return summary, nil
	}
	data := tx.Bucket(LibrarySummaryIndex).Get([]byte(userID))
	if data == nil {
		return summary, nil
	}
	if err := json.Unmarshal(data, &summary); err != nil {
		return BookLibrarySummary{}, err
	}
	if summary.Categories == nil {
		summary.Categories = make(map[string]int)
	}
	return summary, nil
}

func saveLibrarySummary(tx *bbolt.Tx, userID string, summary BookLibrarySummary) error {
	if userID == "" {
		return nil
	}
	data, err := json.Marshal(summary)
	if err != nil {
		return err
	}
	return tx.Bucket(LibrarySummaryIndex).Put([]byte(userID), data)
}

func adjustLibrarySummary(tx *bbolt.Tx, book *models.Book, delta int) error {
	if book == nil || book.UserID == "" || delta == 0 {
		return nil
	}
	summary, err := loadLibrarySummary(tx, book.UserID)
	if err != nil {
		return err
	}
	summary.adjustBook(book, delta)
	return saveLibrarySummary(tx, book.UserID, summary)
}

func updateBookLibrarySummary(tx *bbolt.Tx, book, oldBook *models.Book) error {
	if oldBook == nil || oldBook.UserID != book.UserID {
		if err := adjustLibrarySummary(tx, oldBook, -1); err != nil {
			return err
		}
		return adjustLibrarySummary(tx, book, 1)
	}
	if book.UserID == "" {
		return nil
	}
	if categoryForBook(oldBook) == categoryForBook(book) &&
		oldBook.Series == book.Series && slices.Equal(oldBook.Tags, book.Tags) &&
		tx.Bucket(LibrarySummaryIndex).Get([]byte(book.UserID)) != nil {
		return nil
	}
	summary, err := loadLibrarySummary(tx, book.UserID)
	if err != nil {
		return err
	}
	summary.adjustBook(oldBook, -1)
	summary.adjustBook(book, 1)
	return saveLibrarySummary(tx, book.UserID, summary)
}

func (summary *BookLibrarySummary) adjustBook(book *models.Book, delta int) {
	summary.adjustCount(categoryForBook(book), delta)
	if book.Series != "" {
		adjustNameCount(&summary.Series, book.Series, delta)
	}
	for _, tag := range book.Tags {
		adjustNameCount(&summary.Tags, tag, delta)
	}
}

func (summary *BookLibrarySummary) adjustCount(category string, delta int) {
	summary.Total = max(0, summary.Total+delta)
	if category == "" {
		summary.Uncategorized = max(0, summary.Uncategorized+delta)
		return
	}
	adjustNameCount(&summary.Categories, category, delta)
}

func adjustNameCount(counts *map[string]int, name string, delta int) {
	if *counts == nil {
		*counts = make(map[string]int)
	}
	(*counts)[name] += delta
	if (*counts)[name] <= 0 {
		delete(*counts, name)
	}
}

func rebuildLibrarySummaryIndex(tx *bbolt.Tx) error {
	if _, err := recreateBucket(tx, LibrarySummaryIndex); err != nil {
		return err
	}
	summaries := make(map[string]*BookLibrarySummary)
	if err := forEachBook(tx, func(book *models.Book) error {
		if book.UserID == "" {
			return nil
		}
		summary := summaries[book.UserID]
		if summary == nil {
			summary = &BookLibrarySummary{Categories: make(map[string]int)}
			summaries[book.UserID] = summary
		}
		summary.adjustBook(book, 1)
		return nil
	}); err != nil {
		return err
	}
	for userID, summary := range summaries {
		if err := saveLibrarySummary(tx, userID, *summary); err != nil {
			return err
		}
	}
	return nil
}
