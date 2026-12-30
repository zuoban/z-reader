package storage

import (
	"encoding/json"
	"slices"

	"go.etcd.io/bbolt"

	"z-reader/backend/models"
)

func hasOwnedBookInTx(tx *bbolt.Tx, id, userID string) bool {
	if id == "" || userID == "" {
		return false
	}
	if tx.Bucket(UserBooksIndex).Get([]byte(userID+":"+id)) == nil {
		return false
	}
	return tx.Bucket(BooksBucket).Get([]byte(id)) != nil
}

func getOwnedBookInTx(tx *bbolt.Tx, id, userID string) (*models.Book, error) {
	data := tx.Bucket(BooksBucket).Get([]byte(id))
	if data == nil {
		return nil, ErrNotFound
	}
	var book models.Book
	if err := book.UnmarshalDB(data); err != nil {
		return nil, err
	}
	if book.UserID != userID {
		return nil, ErrNotFound
	}
	return &book, nil
}

// UpdateBook merges changes into an existing owned book in a write transaction.
// The callback may edit the supplied book fields, except its ID and owner.
// It must do no I/O.
// Returning false leaves the record unchanged and returns the current book.
func (db *DB) UpdateBook(id, userID string, merge func(*models.Book) bool) (*models.Book, error) {
	var book models.Book
	changed := false
	err := updateOrNoop(db.DB, func(tx *bbolt.Tx) error {
		previous, err := getOwnedBookInTx(tx, id, userID)
		if err != nil {
			return err
		}
		book = *previous
		// Preserve the old values for index removal and for a rejected merge.
		book.Tags = slices.Clone(previous.Tags)
		if previous.Category != nil {
			category := *previous.Category
			book.Category = &category
		}
		if previous.LastReadAt != nil {
			lastReadAt := *previous.LastReadAt
			book.LastReadAt = &lastReadAt
		}
		if !merge(&book) {
			book = *previous
			return errNoChange
		}
		changed = true
		return saveBookInTx(tx, &book, previous)
	})
	if err != nil {
		return nil, err
	}
	if changed {
		db.bumpSummaryRev()
		db.bumpStatsRev()
	}
	return &book, nil
}

func saveBookInTx(tx *bbolt.Tx, book, oldBook *models.Book) error {
	b := tx.Bucket(BooksBucket)
	idxB := tx.Bucket(UserBooksIndex)
	var oldUserID, oldSearchText string
	if oldBook != nil {
		oldUserID = oldBook.UserID
		oldSearchText = bookSearchText(oldBook)
	}

	book.Category = normalizeCategoryName(book.Category)
	searchText := bookSearchText(book)
	sameBookKey := oldBook != nil && oldUserID == book.UserID && oldBook.ID == book.ID
	sameSortInputs := sameBookKey && sameBookSortInputs(oldBook, book)
	sameContentHash := sameBookKey && oldBook.ContentHash == book.ContentHash
	// Cover and processing-state updates can leave both search indexes intact.
	searchUnchanged := false
	if sameBookKey && oldSearchText == searchText {
		indexedText := tx.Bucket(BookSearchIndex).Get(bookSearchIndexKey(book.UserID, book.ID))
		searchUnchanged = indexedText != nil && string(indexedText) == searchText
	}
	data, err := book.MarshalDB()
	if err != nil {
		return err
	}
	if err := b.Put([]byte(book.ID), data); err != nil {
		return err
	}

	// Update user_books index
	if oldUserID != book.UserID {
		if oldUserID != "" {
			if err := removeBookFromUserIndex(idxB, book.ID, oldUserID); err != nil {
				return err
			}
		}
		if err := addBookToUserIndex(idxB, book.ID, book.UserID); err != nil {
			return err
		}
	}
	if oldBook != nil {
		if !sameContentHash {
			if err := removeBookFromContentIndex(tx, oldBook); err != nil {
				return err
			}
		}
		if !sameSortInputs {
			if err := removeBookFromSortIndex(tx, oldBook); err != nil {
				return err
			}
		}
	}
	if oldBook != nil && !sameBookKey {
		if err := removeBookFromSearchIndex(tx, oldBook); err != nil {
			return err
		}
		if err := removeBookFromSearchGramIndex(tx, oldBook, oldSearchText); err != nil {
			return err
		}
	}
	if sameSortInputs {
		if err := updateBookCategorySortKeys(tx, book, categoryForBook(oldBook), categoryForBook(book)); err != nil {
			return err
		}
	} else if err := addBookToSortIndex(tx, book); err != nil {
		return err
	}
	if err := updateBookStatusSortIndexInTx(tx, book, oldBook); err != nil {
		return err
	}
	if !searchUnchanged {
		if err := addBookToSearchIndex(tx, book, searchText); err != nil {
			return err
		}
		if sameBookKey {
			if err := replaceBookSearchGrams(tx, book, oldSearchText, searchText); err != nil {
				return err
			}
		} else if err := addBookToSearchGramIndex(tx, book, bookSearchGrams(searchText)); err != nil {
			return err
		}
	}
	if sameContentHash {
		if err := ensureBookContentIndex(tx, book); err != nil {
			return err
		}
	} else if err := addBookToContentIndex(tx, book); err != nil {
		return err
	}
	return updateBookLibrarySummary(tx, book, oldBook)
}

func (db *DB) CreateBook(book *models.Book) error {
	err := db.Update(func(tx *bbolt.Tx) error {
		if book.ContentHash != "" {
			contentIndex := tx.Bucket(BookContentIndex)
			if existingID := contentIndex.Get(bookContentIndexKey(book.UserID, book.ContentHash)); existingID != nil && string(existingID) != book.ID {
				return ErrDuplicateBookContent
			}
		}

		return saveBookInTx(tx, book, nil)
	})
	if err == nil {
		db.bumpSummaryRev()
		db.bumpStatsRev()
	}
	return err
}

func (db *DB) FindBookByContentHash(userID string, contentHash string) (*models.Book, error) {
	if contentHash == "" {
		return nil, nil
	}

	var book *models.Book
	err := db.View(func(tx *bbolt.Tx) error {
		bookID := tx.Bucket(BookContentIndex).Get(bookContentIndexKey(userID, contentHash))
		if bookID == nil {
			return nil
		}
		data := tx.Bucket(BooksBucket).Get(bookID)
		if data == nil {
			return nil
		}
		var candidate models.Book
		if err := candidate.UnmarshalDB(data); err != nil {
			return err
		}
		if candidate.UserID == userID && candidate.ContentHash == contentHash {
			book = &candidate
		}
		return nil
	})
	return book, err
}

// readIndexedOwnedBook checks membership before decoding and verifying the row's owner.
func readIndexedOwnedBook(books, index *bbolt.Bucket, id, userID string, book *models.Book) error {
	if index.Get([]byte(userID+":"+id)) == nil {
		return ErrNotFound
	}
	data := books.Get([]byte(id))
	if data == nil {
		return ErrNotFound
	}
	if err := book.UnmarshalDB(data); err != nil {
		return err
	}
	if book.UserID != userID {
		return ErrNotFound
	}
	return nil
}

func (db *DB) GetBookForUser(id string, userID string) (*models.Book, error) {
	var book models.Book
	err := db.View(func(tx *bbolt.Tx) error {
		return readIndexedOwnedBook(tx.Bucket(BooksBucket), tx.Bucket(UserBooksIndex), id, userID, &book)
	})
	if err == ErrNotFound {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &book, nil
}

func deleteBookDataInTx(tx *bbolt.Tx, id string, book *models.Book) error {
	userID := book.UserID
	if err := removeBookFromContentIndex(tx, book); err != nil {
		return err
	}
	if err := removeBookFromSortIndex(tx, book); err != nil {
		return err
	}
	if tx.Bucket(BookStatusSortIndex) != nil {
		status, err := effectiveReadingStatusInTx(tx, book)
		if err != nil {
			return err
		}
		if err := removeBookFromStatusSortIndex(tx, book, status); err != nil {
			return err
		}
	}
	if err := tx.Bucket(BooksBucket).Delete([]byte(id)); err != nil {
		return err
	}

	idxB := tx.Bucket(UserBooksIndex)
	if err := removeBookFromUserIndex(idxB, id, userID); err != nil {
		return err
	}

	progressBucket := tx.Bucket(ProgressBucket)
	if progressData := progressBucket.Get(progressKey(userID, id)); progressData != nil {
		var progress models.Progress
		if err := json.Unmarshal(progressData, &progress); err != nil {
			return err
		}
		if err := removeProgressFromTimeIndex(tx, &progress); err != nil {
			return err
		}
	}
	if err := progressBucket.Delete(progressKey(userID, id)); err != nil {
		return err
	}

	if err := deleteBookBookmarks(tx, userID, id); err != nil {
		return err
	}
	if err := removeBookFromSearchIndex(tx, book); err != nil {
		return err
	}
	return removeBookFromSearchGramIndex(tx, book, bookSearchText(book))
}

// DeleteBook returns the committed deletion's row for file cleanup.
func (db *DB) DeleteBook(id, userID string) (*models.Book, error) {
	books, err := db.deleteBooksData([]string{id}, userID)
	if err != nil {
		return nil, err
	}
	return &books[0], nil
}

func (db *DB) DeleteBooksData(ids []string, userID string) ([]models.Book, error) {
	return db.deleteBooksData(uniqueNonEmptyStrings(ids), userID)
}

func (db *DB) deleteBooksData(ids []string, userID string) ([]models.Book, error) {
	deletedBooks := make([]models.Book, 0, len(ids))
	err := db.Update(func(tx *bbolt.Tx) error {
		var summary BookLibrarySummary
		for _, id := range ids {
			book, err := getOwnedBookInTx(tx, id, userID)
			if err != nil {
				return err
			}
			if userID != "" {
				if summary.Categories == nil {
					summary, err = loadLibrarySummary(tx, userID)
					if err != nil {
						return err
					}
				}
				summary.adjustBook(book, -1)
			}
			if err := deleteBookDataInTx(tx, id, book); err != nil {
				return err
			}
			deletedBooks = append(deletedBooks, *book)
		}
		if summary.Categories != nil {
			return saveLibrarySummary(tx, userID, summary)
		}
		return nil
	})
	if err == nil && len(deletedBooks) > 0 {
		db.bumpSummaryRev()
		db.bumpStatsRev()
	}
	return deletedBooks, err
}

func addBookToUserIndex(idxB *bbolt.Bucket, bookID string, userID string) error {
	if userID == "" || bookID == "" {
		return nil
	}
	key := []byte(userID + ":" + bookID)
	return idxB.Put(key, []byte{})
}

func removeBookFromUserIndex(idxB *bbolt.Bucket, bookID string, userID string) error {
	if userID == "" || bookID == "" {
		return nil
	}
	key := []byte(userID + ":" + bookID)
	return idxB.Delete(key)
}
