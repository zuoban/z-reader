package storage

import (
	"encoding/json"
	"fmt"
	"strconv"
	"strings"

	"go.etcd.io/bbolt"

	"z-reader/backend/models"
)

func (db *DB) runMigrations() error {
	migrations := []struct {
		version int
		name    string
		run     func(tx *bbolt.Tx) error
	}{
		{
			version: 1,
			name:    "InitializeBuckets",
			run: func(tx *bbolt.Tx) error {
				for _, bucket := range [][]byte{
					BooksBucket,
					ProgressBucket,
					BookmarksBucket,
					UserBooksIndex,
					BookSortIndex,
				} {
					if _, err := tx.CreateBucketIfNotExists(bucket); err != nil {
						return err
					}
				}
				return nil
			},
		},
		{
			version: 2,
			name:    "MigrateIndexes",
			run: func(tx *bbolt.Tx) error {
				return migrateUserBooksIndex(tx)
			},
		},
		{
			version: 3,
			name:    "NormalizeBookCategories",
			run: func(tx *bbolt.Tx) error {
				return migrateBookCategories(tx)
			},
		},
		{
			version: 4,
			name:    "FlattenUserBooksIndex",
			run: func(tx *bbolt.Tx) error {
				idxB := tx.Bucket(UserBooksIndex)
				if idxB == nil {
					return nil
				}

				type oldIndexEntry struct {
					userID  string
					bookIDs []string
				}

				var entries []oldIndexEntry

				// Read all old JSON entries first to avoid mutating during iteration
				err := idxB.ForEach(func(k, v []byte) error {
					if strings.Contains(string(k), ":") {
						return nil
					}
					var ids []string
					if err := json.Unmarshal(v, &ids); err == nil {
						entries = append(entries, oldIndexEntry{
							userID:  string(k),
							bookIDs: ids,
						})
					}
					return nil
				})
				if err != nil {
					return err
				}

				// Re-insert as flat keys and delete old ones
				for _, entry := range entries {
					for _, bookID := range entry.bookIDs {
						newKey := entry.userID + ":" + bookID
						if err := idxB.Put([]byte(newKey), []byte{}); err != nil {
							return err
						}
					}
					if err := idxB.Delete([]byte(entry.userID)); err != nil {
						return err
					}
				}

				return nil
			},
		},
		{
			version: 5,
			name:    "BuildBookSortIndex",
			run:     rebuildBookSortIndex,
		},
		{
			version: 6,
			name:    "BuildBookSearchIndex",
			run:     rebuildBookSearchIndex,
		},
		{
			version: 7,
			name:    "BuildProgressTimeIndex",
			run:     rebuildProgressTimeIndex,
		},
		{
			version: 8,
			name:    "BuildBookContentAndLibrarySummaryIndexes",
			run: func(tx *bbolt.Tx) error {
				if err := rebuildBookContentIndex(tx); err != nil {
					return err
				}
				return rebuildLibrarySummaryIndex(tx)
			},
		},
		{
			version: 9,
			name:    "BuildBookSearchGramIndex",
			run:     rebuildBookSearchGramIndex,
		},
		{version: 10, name: "BuildCategoryHashBacklogAndSearchCounts", run: rebuildLibraryQueryIndexes},
		{version: 11, name: "MergePersonalLibrary", run: mergePersonalLibrary},
		{version: 12, name: "AddSeriesSortIndex", run: addSeriesSortIndex},
		{version: 13, name: "BuildBookStatusSortIndex", run: rebuildBookStatusSortIndex},
		{version: 14, name: "CreateImportDedupBucket", run: initImportDedupBucket},
	}

	latestVersion := migrations[len(migrations)-1].version

	// Fast read-only check so normal startups skip an unnecessary write transaction and fsync.
	upToDate := false
	if viewErr := db.View(func(tx *bbolt.Tx) error {
		metaB := tx.Bucket(SystemMetaBucket)
		if metaB == nil {
			return nil
		}
		vBytes := metaB.Get([]byte("schema_version"))
		if vBytes == nil {
			return nil
		}
		parsedVersion, err := strconv.Atoi(string(vBytes))
		if err != nil {
			return fmt.Errorf("invalid schema_version %q: %w", string(vBytes), err)
		}
		if parsedVersion < 0 {
			return fmt.Errorf("invalid negative schema_version %d", parsedVersion)
		}
		if parsedVersion > latestVersion {
			return fmt.Errorf("database schema_version %d is newer than supported version %d", parsedVersion, latestVersion)
		}
		upToDate = parsedVersion == latestVersion
		return nil
	}); viewErr != nil {
		return viewErr
	}
	if upToDate {
		return nil
	}

	return db.Update(func(tx *bbolt.Tx) error {
		metaB, err := tx.CreateBucketIfNotExists(SystemMetaBucket)
		if err != nil {
			return err
		}

		currentVersion := 0
		if vBytes := metaB.Get([]byte("schema_version")); vBytes != nil {
			parsedVersion, err := strconv.Atoi(string(vBytes))
			if err != nil {
				return fmt.Errorf("invalid schema_version %q: %w", string(vBytes), err)
			}
			if parsedVersion < 0 {
				return fmt.Errorf("invalid negative schema_version %d", parsedVersion)
			}
			if parsedVersion > latestVersion {
				return fmt.Errorf("database schema_version %d is newer than supported version %d", parsedVersion, latestVersion)
			}
			currentVersion = parsedVersion
		}

		for _, m := range migrations {
			if m.version > currentVersion {
				if err := m.run(tx); err != nil {
					return err
				}
				if err := metaB.Put([]byte("schema_version"), []byte(strconv.Itoa(m.version))); err != nil {
					return err
				}
				currentVersion = m.version
			}
		}
		return nil
	})
}

func migrateUserBooksIndex(tx *bbolt.Tx) error {
	idxB := tx.Bucket(UserBooksIndex)
	booksB := tx.Bucket(BooksBucket)

	return booksB.ForEach(func(k, v []byte) error {
		var book models.Book
		if err := book.UnmarshalDB(v); err != nil {
			return err
		}
		if book.UserID != "" {
			key := []byte(book.UserID + ":" + book.ID)
			if idxB.Get(key) == nil {
				if err := idxB.Put(key, []byte{}); err != nil {
					return err
				}
			}
		}
		return nil
	})
}

func migrateBookCategories(tx *bbolt.Tx) error {
	booksB := tx.Bucket(BooksBucket)
	if booksB == nil {
		return nil
	}
	type categoryUpdate struct {
		key   []byte
		value []byte
	}
	var updates []categoryUpdate

	if err := booksB.ForEach(func(k, v []byte) error {
		var book models.Book
		if err := book.UnmarshalDB(v); err != nil {
			return err
		}

		nextCategory := normalizeCategoryName(book.Category)
		changed := false
		if (book.Category == nil) != (nextCategory == nil) {
			changed = true
		} else if book.Category != nil && nextCategory != nil && *book.Category != *nextCategory {
			changed = true
		}
		if !changed {
			return nil
		}

		book.Category = nextCategory
		data, err := book.MarshalDB()
		if err != nil {
			return err
		}
		updates = append(updates, categoryUpdate{
			key:   append([]byte(nil), k...),
			value: data,
		})
		return nil
	}); err != nil {
		return err
	}

	for _, u := range updates {
		if err := booksB.Put(u.key, u.value); err != nil {
			return err
		}
	}
	return nil
}
