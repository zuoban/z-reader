package storage

import (
	"bytes"
	"encoding/base64"
	"errors"
	"math"
	"slices"
	"strings"
	"time"

	"go.etcd.io/bbolt"

	"z-reader/backend/models"
	"z-reader/backend/telemetry"
)

// BookFilter narrows an ordered shelf or search before pagination. A nil
// category includes all books, while an empty category selects unfiled books.
type BookFilter struct {
	Category      *string
	Series        string
	Tag           string
	ReadingStatus string
	Favorite      bool
}

func selectedBookFilter(filters []BookFilter) BookFilter {
	if len(filters) == 0 {
		return BookFilter{}
	}
	filter := filters[0]
	filter.Series = strings.TrimSpace(filter.Series)
	filter.Tag = strings.TrimSpace(filter.Tag)
	if filter.Category != nil {
		category := strings.TrimSpace(*filter.Category)
		filter.Category = &category
	}
	return filter
}

func (filter BookFilter) matches(tx *bbolt.Tx, book *models.Book) (bool, error) {
	if filter.Favorite && !book.Favorite ||
		filter.Series != "" && book.Series != filter.Series ||
		filter.Tag != "" && !slices.Contains(book.Tags, filter.Tag) ||
		filter.Category != nil && categoryForBook(book) != *filter.Category {
		return false, nil
	}
	if filter.ReadingStatus == "" {
		return true, nil
	}
	status, err := effectiveReadingStatusInTx(tx, book)
	if err != nil {
		return false, err
	}
	return status == filter.ReadingStatus, nil
}

// Keep unfiltered cursors stable. A changed filter must start from the first
// matching book, even when the underlying sort index is the same.
func (filter BookFilter) cursorPrefix() string {
	prefix := filter.ReadingStatus
	if filter.Favorite {
		prefix += "-favorite"
	}
	// The index key already binds its own group. Include the other active
	// filters so the cursor cannot silently skip books on a different shelf.
	if filter.Series != "" && filter.Tag != "" {
		prefix += ".t" + base64.RawURLEncoding.EncodeToString([]byte(filter.Tag))
	}
	if (filter.Series != "" || filter.Tag != "") && filter.Category != nil {
		prefix += ".c" + base64.RawURLEncoding.EncodeToString([]byte(*filter.Category))
	}
	if prefix == "" {
		return ""
	}
	return prefix + "."
}

func (filter *BookFilter) indexGroup(sortKey string) (string, *string) {
	if filter.Series != "" {
		return seriesSortPrefix + sortKey, &filter.Series
	}
	if filter.Tag != "" {
		return tagSortPrefix + sortKey, &filter.Tag
	}
	return sortKey, filter.Category
}

func bookCursorKeyPrefix(userID, sortKey string, filter BookFilter) []byte {
	indexKey, group := filter.indexGroup(sortKey)
	if group != nil {
		return bookCategorySortPrefix(userID, *group, indexKey)
	}
	return []byte(sortKey + bookSortSeparator + userID + bookSortSeparator)
}

func selectBookStatusIndex(tx *bbolt.Tx, userID, sortKey string, filter BookFilter) (*bbolt.Bucket, []byte, []byte) {
	if !filter.Favorite && filter.ReadingStatus == "" {
		return nil, nil, nil
	}
	bucket := tx.Bucket(BookStatusSortIndex)
	if bucket == nil {
		return nil, nil, nil
	}
	if filter.Favorite && filter.ReadingStatus != "" {
		return bucket, bookFavStatusSortPrefix(userID, filter.ReadingStatus, sortKey),
			bookFavStatusCountKey(userID, filter.ReadingStatus)
	}
	if filter.Favorite {
		return bucket, bookFavoriteSortPrefix(userID, sortKey), bookFavoriteCountKey(userID)
	}
	return bucket, bookStatusSortPrefix(userID, filter.ReadingStatus, sortKey),
		bookStatusCountKey(userID, filter.ReadingStatus)
}

type indexSatisfaction uint8

const (
	indexSatCategory indexSatisfaction = 1 << iota
	indexSatSeries
	indexSatTag
	indexSatStatus
	indexSatFavorite
)

func selectBookQueryIndex(tx *bbolt.Tx, userID, sortKey string, filter BookFilter) (*bbolt.Bucket, []byte, int, error) {
	bucket, prefix, count, _, err := selectBookQueryIndexWithSatisfaction(tx, userID, sortKey, filter)
	return bucket, prefix, count, err
}

func selectBookQueryIndexWithSatisfaction(tx *bbolt.Tx, userID, sortKey string, filter BookFilter) (*bbolt.Bucket, []byte, int, indexSatisfaction, error) {
	hasSeries := filter.Series != ""
	hasTag := filter.Tag != ""
	hasCategory := filter.Category != nil
	statusBucket, statusPrefix, statusCountKey := selectBookStatusIndex(tx, userID, sortKey, filter)
	hasStatus := statusBucket != nil
	statusSat := indexSatisfaction(0)
	if filter.ReadingStatus != "" {
		statusSat |= indexSatStatus
	}
	if filter.Favorite {
		statusSat |= indexSatFavorite
	}

	activeGroups := 0
	if hasSeries {
		activeGroups++
	}
	if hasTag {
		activeGroups++
	}
	if hasCategory {
		activeGroups++
	}
	if hasStatus {
		activeGroups++
	}

	if activeGroups == 0 {
		return tx.Bucket(BookSortIndex), []byte(sortKey + bookSortSeparator + userID + bookSortSeparator), -1, 0, nil
	}
	if activeGroups == 1 {
		switch {
		case hasSeries:
			return tx.Bucket(BookCategorySortIndex), bookCategorySortPrefix(userID, filter.Series, seriesSortPrefix+sortKey), -1, indexSatSeries, nil
		case hasTag:
			return tx.Bucket(BookCategorySortIndex), bookCategorySortPrefix(userID, filter.Tag, tagSortPrefix+sortKey), -1, indexSatTag, nil
		case hasCategory:
			return tx.Bucket(BookCategorySortIndex), bookCategorySortPrefix(userID, *filter.Category, sortKey), -1, indexSatCategory, nil
		default:
			return statusBucket, statusPrefix, -1, statusSat, nil
		}
	}

	var summary BookLibrarySummary
	if hasSeries || hasTag || hasCategory {
		var err error
		summary, err = loadLibrarySummary(tx, userID)
		if err != nil {
			return nil, nil, -1, 0, err
		}
	}

	var bestBucket *bbolt.Bucket
	var bestPrefix []byte
	var bestSat indexSatisfaction
	bestCount := math.MaxInt
	consider := func(bucket *bbolt.Bucket, prefix []byte, count int, sat indexSatisfaction) {
		if bucket == nil {
			return
		}
		if bestBucket == nil || count < bestCount {
			bestBucket, bestPrefix, bestCount, bestSat = bucket, prefix, count, sat
		}
	}

	if hasSeries {
		consider(
			tx.Bucket(BookCategorySortIndex),
			bookCategorySortPrefix(userID, filter.Series, seriesSortPrefix+sortKey),
			summary.Series[filter.Series],
			indexSatSeries,
		)
	}
	if hasTag {
		consider(
			tx.Bucket(BookCategorySortIndex),
			bookCategorySortPrefix(userID, filter.Tag, tagSortPrefix+sortKey),
			summary.Tags[filter.Tag],
			indexSatTag,
		)
	}
	if hasStatus {
		consider(statusBucket, statusPrefix, getStatusCount(statusBucket, statusCountKey), statusSat)
	}
	if hasCategory {
		catCount := summary.Uncategorized
		if *filter.Category != "" {
			catCount = summary.Categories[*filter.Category]
		}
		consider(
			tx.Bucket(BookCategorySortIndex),
			bookCategorySortPrefix(userID, *filter.Category, sortKey),
			catCount,
			indexSatCategory,
		)
	}
	return bestBucket, bestPrefix, bestCount, bestSat, nil
}

func filterPopulation(tx *bbolt.Tx, userID string, filter BookFilter, known int) (int, error) {
	if known >= 0 {
		return known, nil
	}
	if filter.Favorite || filter.ReadingStatus != "" {
		if bucket, _, countKey := selectBookStatusIndex(tx, userID, "title", filter); bucket != nil {
			return getStatusCount(bucket, countKey), nil
		}
	}
	summary, err := loadLibrarySummary(tx, userID)
	if err != nil {
		return 0, err
	}
	if filter.Series != "" {
		return summary.Series[filter.Series], nil
	}
	if filter.Tag != "" {
		return summary.Tags[filter.Tag], nil
	}
	if category := filter.Category; category != nil {
		if *category != "" {
			return summary.Categories[*category], nil
		}
		return summary.Uncategorized, nil
	}
	return summary.Total, nil
}

var ErrInvalidBookCursor = errors.New("invalid book cursor")

// A cursor is the last index key as it was read, not a pointer to a mutable book.
type bookPageRange struct {
	index             *bbolt.Bucket
	prefix, start, id []byte
	population        int
	satisfied         indexSatisfaction
}

func newBookPageRange(tx *bbolt.Tx, userID, sortKey string, filter BookFilter, cursor string) (bookPageRange, error) {
	index, prefix, population, satisfied, err := selectBookQueryIndexWithSatisfaction(tx, userID, sortKey, filter)
	if err != nil {
		return bookPageRange{}, err
	}
	page := bookPageRange{index: index, prefix: prefix, start: prefix, population: population, satisfied: satisfied}
	if cursor == "" {
		return page, nil
	}
	cursor, ok := strings.CutPrefix(cursor, filter.cursorPrefix())
	if !ok {
		return page, ErrInvalidBookCursor
	}
	canonicalPrefix := bookCursorKeyPrefix(userID, sortKey, filter)
	key, err := base64.RawURLEncoding.DecodeString(cursor)
	if err != nil || !bytes.HasPrefix(key, canonicalPrefix) {
		return page, ErrInvalidBookCursor
	}
	suffix := key[len(canonicalPrefix):]
	_, id, ok := bytes.Cut(suffix, []byte(bookSortSeparator))
	if !ok || len(id) == 0 || bytes.IndexByte(id, 0) >= 0 {
		return page, ErrInvalidBookCursor
	}
	start := make([]byte, len(prefix)+len(suffix))
	copy(start, prefix)
	copy(start[len(prefix):], suffix)
	page.start, page.id = start, id
	return page, nil
}

func encodeBookCursor(book *models.Book, sortKey string, filter BookFilter) string {
	indexKey, group := filter.indexGroup(sortKey)
	var key []byte
	if group != nil {
		key = bookCategorySortIndexKeyWithValue(book, indexKey, *group, bookSortValue(book, sortKey))
	} else {
		key = bookSortIndexKey(book, sortKey)
	}
	return filter.cursorPrefix() + base64.RawURLEncoding.EncodeToString(key)
}

func sortedBookPage(books []models.Book, limit int, sortKey string, filter BookFilter) ([]models.Book, string, error) {
	if len(books) <= limit {
		return books, "", nil
	}
	cursor := encodeBookCursor(&books[limit-1], sortKey, filter)
	return books[:limit], cursor, nil
}

// scanSortedBooks stops after one page plus its lookahead. Search checks small
// indexed text values before decoding a matching book record.
func scanSortedBooks(
	tx *bbolt.Tx, userID, query string, limit int, page bookPageRange,
	filter BookFilter, candidateCount *int,
) ([]models.Book, error) {
	books := []models.Book{}
	booksBucket, searchBucket := tx.Bucket(BooksBucket), tx.Bucket(BookSearchIndex)
	queryBytes := []byte(query)
	var searchKey []byte
	if query != "" {
		searchKey = bookSearchIndexKey(userID, "")
	}
	searchPrefixLen := len(searchKey)
	c := page.index.Cursor()
	for key, id := c.Seek(page.start); key != nil && bytes.HasPrefix(key, page.prefix); key, id = c.Next() {
		if bytes.Equal(id, page.id) {
			continue
		}
		if candidateCount != nil {
			(*candidateCount)++
		}
		if query != "" {
			searchKey = append(searchKey[:searchPrefixLen], id...)
			if !bytes.Contains(searchBucket.Get(searchKey), queryBytes) {
				continue
			}
		}
		data := booksBucket.Get(id)
		if data == nil {
			continue
		}
		var book models.Book
		if err := book.UnmarshalDB(data); err != nil {
			return nil, err
		}
		if book.UserID != userID {
			continue
		}
		residual := filter
		if page.satisfied&indexSatCategory != 0 {
			residual.Category = nil
		}
		if page.satisfied&indexSatSeries != 0 {
			residual.Series = ""
		}
		if page.satisfied&indexSatTag != 0 {
			residual.Tag = ""
		}
		if page.satisfied&indexSatStatus != 0 {
			residual.ReadingStatus = ""
		}
		if page.satisfied&indexSatFavorite != 0 {
			residual.Favorite = false
		}
		if residual != (BookFilter{}) {
			if match, err := residual.matches(tx, &book); err != nil {
				return nil, err
			} else if !match {
				continue
			}
		}
		if len(books) == 0 {
			books = make([]models.Book, 0, limit+1)
		}
		books = append(books, book)
		if len(books) > limit {
			break
		}
	}
	return books, nil
}

// ListBooksBySortedCursor seeks to a page in a persisted user/category sort order.
func (db *DB) ListBooksBySortedCursor(
	userID, cursor string, limit int, sortKey string, filters ...BookFilter,
) ([]models.Book, string, error) {
	if userID == "" || limit <= 0 {
		return []models.Book{}, "", nil
	}
	sortKey = NormalizeBookSort(sortKey)
	filter := selectedBookFilter(filters)
	var books []models.Book
	err := db.View(func(tx *bbolt.Tx) error {
		page, err := newBookPageRange(tx, userID, sortKey, filter, cursor)
		if err != nil {
			return err
		}
		books, err = scanSortedBooks(tx, userID, "", limit, page, filter, nil)
		return err
	})
	if err != nil {
		return nil, "", err
	}
	return sortedBookPage(books, limit, sortKey, filter)
}

// ListBooksByCursor reads only one page of a user's books. The cursor is the
// last returned book ID and follows the stable order of UserBooksIndex keys.
func (db *DB) ListBooksByCursor(userID, cursor string, limit int) ([]models.Book, string, error) {
	if userID == "" || limit <= 0 {
		return []models.Book{}, "", nil
	}

	books := make([]models.Book, 0, limit+1)
	prefix := []byte(userID + ":")
	cursorBytes := []byte(cursor)
	start := prefix
	if cursor != "" {
		start = []byte(userID + ":" + cursor)
	}

	err := db.View(func(tx *bbolt.Tx) error {
		idxB := tx.Bucket(UserBooksIndex)
		booksB := tx.Bucket(BooksBucket)
		indexCursor := idxB.Cursor()

		for k, _ := indexCursor.Seek(start); k != nil && bytes.HasPrefix(k, prefix); k, _ = indexCursor.Next() {
			bookID := bytes.TrimPrefix(k, prefix)
			if bytes.Equal(bookID, cursorBytes) {
				continue
			}

			data := booksB.Get(bookID)
			if data == nil {
				continue
			}
			var book models.Book
			if err := book.UnmarshalDB(data); err != nil {
				return err
			}
			books = append(books, book)
			if len(books) > limit {
				break
			}
		}
		return nil
	})
	if err != nil {
		return nil, "", err
	}

	if len(books) > limit {
		return books[:limit], books[limit-1].ID, nil
	}
	return books, "", nil
}

func (db *DB) ListBooksPaginated(userID string, page int, pageSize int) ([]models.Book, error) {
	books := []models.Book{}
	paginated := page > 0 && pageSize > 0
	skip := 0
	if paginated {
		if page-1 > math.MaxInt/pageSize {
			// The page is beyond the end; still propagate database and decoding errors.
			skip = math.MaxInt
		} else {
			skip = (page - 1) * pageSize
		}
	}
	err := db.View(func(tx *bbolt.Tx) error {
		if userID == "" {
			return nil
		}
		prefix := []byte(userID + ":")
		cursor := tx.Bucket(UserBooksIndex).Cursor()
		booksB := tx.Bucket(BooksBucket)
		for key, _ := cursor.Seek(prefix); bytes.HasPrefix(key, prefix); key, _ = cursor.Next() {
			data := booksB.Get(key[len(prefix):])
			if data == nil {
				continue
			}
			var book models.Book
			if err := book.UnmarshalDB(data); err != nil {
				return err
			}
			if book.UserID != userID {
				continue
			}
			if skip > 0 {
				skip--
				continue
			}
			books = append(books, book)
			if paginated && len(books) == pageSize {
				break
			}
		}
		return nil
	})
	return books, err
}

func mostSelectiveBookSearchGram(gramBucket *bbolt.Bucket, userID string, grams []string) (string, int) {
	selected, count := "", -1
	bucket := gramBucket.Tx().Bucket(BookSearchGramCounts)
	for _, gram := range grams {
		n := bookSearchGramCount(bucket, bookSearchGramIndexPrefix(userID, gram))
		if n == 0 {
			return gram, 0
		}
		if count < 0 || n < count {
			selected, count = gram, n
		}
	}
	return selected, count
}

// SearchBooks preserves exact substring semantics and the selected shelf order.
func (db *DB) SearchBooks(
	userID, query, cursor string, limit int, sortKey string, filters ...BookFilter,
) ([]models.Book, string, error) {
	startedAt, candidateCount := time.Now(), 0
	defer func() { telemetry.Observe("book_search", time.Since(startedAt), candidateCount) }()
	query = normalizeBookSearchText(query)
	if userID == "" || query == "" || limit <= 0 {
		return []models.Book{}, "", nil
	}
	sortKey = NormalizeBookSort(sortKey)
	filter := selectedBookFilter(filters)
	books := []models.Book{}
	err := db.View(func(tx *bbolt.Tx) error {
		page, err := newBookPageRange(tx, userID, sortKey, filter, cursor)
		if err != nil {
			return err
		}
		grams := bookSearchGrams(query)
		gram, count := mostSelectiveBookSearchGram(tx.Bucket(BookSearchGramIndex), userID, grams)
		if len(grams) > 0 && count == 0 {
			return nil
		}
		// Broad postings are faster in shelf order: seek directly to the cursor and
		// stop after the requested matches instead of sorting the entire library.
		broad := len(grams) == 0
		if len(grams) > 0 && count > max(64, limit*4) {
			population, err := filterPopulation(tx, userID, filter, page.population)
			if err != nil {
				return err
			}
			broad = count > population/4
		}
		if broad {
			books, err = scanSortedBooks(tx, userID, query, limit, page, filter, &candidateCount)
			return err
		}
		startSuffix := string(page.start[len(page.prefix):])
		type candidate struct {
			book models.Book
			key  string
		}
		compareCandidates := func(a, b candidate) int { return strings.Compare(a.key, b.key) }
		pageSize := limit + 1
		// The gram count includes substring misses and books outside the page.
		// Keep one page plus its lookahead, with room to batch incoming matches.
		candidates := make([]candidate, 0, min(count, 2*pageSize))
		gramBucket, searchBucket, booksBucket := tx.Bucket(BookSearchGramIndex), tx.Bucket(BookSearchIndex), tx.Bucket(BooksBucket)
		prefix := bookSearchGramIndexPrefix(userID, gram)
		queryBytes := []byte(query)
		searchKey := bookSearchIndexKey(userID, "")
		searchPrefixLen := len(searchKey)
		c := gramBucket.Cursor()
		for key, _ := c.Seek(prefix); key != nil && bytes.HasPrefix(key, prefix); key, _ = c.Next() {
			candidateCount++
			id := key[len(prefix):]
			if bytes.Equal(id, page.id) {
				continue
			}
			// The rarest posting list already bounds this scan. Checking the
			// compact exact text once is cheaper than probing every other gram.
			searchKey = append(searchKey[:searchPrefixLen], id...)
			if !bytes.Contains(searchBucket.Get(searchKey), queryBytes) {
				continue
			}
			data := booksBucket.Get(id)
			if data == nil {
				continue
			}
			var book models.Book
			if err := book.UnmarshalDB(data); err != nil {
				return err
			}
			if book.UserID != userID {
				continue
			}
			orderKey := bookSortValue(&book, sortKey) + bookSortSeparator + book.ID
			if startSuffix != "" && orderKey <= startSuffix {
				continue
			}
			if match, err := filter.matches(tx, &book); err != nil {
				return err
			} else if !match {
				continue
			}
			candidates = append(candidates, candidate{book, orderKey})
			if len(candidates) == 2*pageSize {
				slices.SortFunc(candidates, compareCandidates)
				clear(candidates[pageSize:])
				candidates = candidates[:pageSize]
			}
		}
		slices.SortFunc(candidates, compareCandidates)
		books = make([]models.Book, min(len(candidates), pageSize))
		for i := range books {
			books[i] = candidates[i].book
		}
		return nil
	})
	if err != nil {
		return nil, "", err
	}
	return sortedBookPage(books, limit, sortKey, filter)
}
