package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"image"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"go.etcd.io/bbolt"

	"z-reader/backend/backup"
	"z-reader/backend/bookrender"
	"z-reader/backend/config"
	"z-reader/backend/handlers"
	"z-reader/backend/models"
	"z-reader/backend/storage"
)

func recoveryCommand(command string, args []string, out io.Writer) error {
	flags := flag.NewFlagSet(command, flag.ContinueOnError)
	from := flags.String("from", "", "parent directory of published backup-* snapshots")
	var to string
	var strict bool
	if command == "backup-sync" {
		flags.StringVar(&to, "to", "", "existing directory on the replica volume")
	} else {
		flags.BoolVar(&strict, "require-reading-data", false, "fail if bookmarks or progress are absent")
	}
	if err := flags.Parse(args); err != nil {
		return err
	}
	if flags.NArg() != 0 || *from == "" {
		return errors.New("expected --from <backup parent directory> and no positional arguments")
	}
	if command == "backup-sync" {
		path, err := backup.ReplicateLatest(context.Background(), *from, to)
		if err != nil {
			return err
		}
		_, err = fmt.Fprintln(out, filepath.Base(path))
		return err
	}
	report, err := restoreDrill(*from)
	if err != nil {
		return err
	}
	if err := json.NewEncoder(out).Encode(report); err != nil {
		return err
	}
	if strict && (report.Bookmarks == 0 || report.Progress == 0) {
		return errors.New("missing bookmark or progress sample")
	}
	if report.RPOMillis > (24*time.Hour).Milliseconds() || report.RTOMillis > (30*time.Minute).Milliseconds() {
		return errors.New("recovery exceeds 24h backup age or 30m readiness target")
	}
	return nil
}

type drillReport struct {
	Snapshot  time.Time `json:"created_at"`
	Started   time.Time `json:"started_at"`
	Finished  time.Time `json:"finished_at"`
	RPOMillis int64     `json:"rpo_ms"`
	RTOMillis int64     `json:"rto_ms"`
	Books     int       `json:"books"`
	Bookmarks int       `json:"bookmarks"`
	Progress  int       `json:"progress"`
	Rendered  string    `json:"rendered"`
}

func restoreDrill(from string) (report drillReport, err error) {
	start := time.Now()
	report.Started = start.UTC()
	path, manifest, err := backup.LatestSnapshot(from)
	if err != nil {
		return report, err
	}
	report.Snapshot = manifest.CreatedAt
	if report.Snapshot.After(start) {
		return report, errors.New("backup timestamp is in the future")
	}
	report.RPOMillis = start.Sub(report.Snapshot).Milliseconds()
	dir, err := os.MkdirTemp("", "z-reader-drill-")
	if err != nil {
		return report, err
	}
	defer func() { err = errors.Join(err, os.RemoveAll(dir)) }()
	cfg := &config.Config{
		DBPath: filepath.Join(dir, "data.db"), UploadDir: filepath.Join(dir, "uploads"),
		RenderCacheDir: filepath.Join(dir, "cache"), RenderCacheMaxBytes: 32 << 20,
		AccessPassword: rand.Text(), MaxRequestBodyBytes: 1 << 20,
	}
	if err := backup.Restore(path, backup.RestoreConfig{DBPath: cfg.DBPath, UploadDir: cfg.UploadDir}); err != nil {
		return report, err
	}
	db, err := storage.Open(cfg.DBPath)
	if err != nil {
		return report, err
	}
	defer func() { err = errors.Join(err, db.Close()) }()
	if err := db.SessionDB().View(func(tx *bbolt.Tx) error {
		if key, _ := tx.Bucket(storage.SessionsBucket).Cursor().First(); key != nil {
			return errors.New("restored database retained a login session")
		}
		return nil
	}); err != nil {
		return report, err
	}
	books := handlers.NewBooksHandler(cfg, db)
	tts := handlers.NewTTSHandler()
	defer func() {
		err = errors.Join(err, books.Close(context.Background()), tts.Close(context.Background()))
	}()
	router, err := newRouter(cfg, db, books, tts)
	if err != nil {
		return report, err
	}
	// Use a loopback-only random port and fresh credentials. No production
	// settings, listeners, sessions, backup workers or frontend are needed.
	server := httptest.NewTLSServer(router)
	defer server.Close()
	client := server.Client()
	client.Timeout = 2 * time.Minute
	client.Jar, err = cookiejar.New(nil)
	if err != nil {
		return report, err
	}
	get := func(path string, value any) error {
		resp, err := client.Get(server.URL + path)
		if err != nil {
			return err
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			return fmt.Errorf("drill GET %s: %s", path, resp.Status)
		}
		if value == nil {
			_, _, err := image.DecodeConfig(resp.Body)
			return err
		}
		return json.NewDecoder(resp.Body).Decode(value)
	}
	var ready struct{ Status string }
	if err := get("/readyz", &ready); err != nil {
		return report, err
	}
	if ready.Status != "ready" {
		return report, errors.New("restored service is not ready")
	}
	report.RTOMillis = time.Since(start).Milliseconds()
	anonymous, err := client.Get(server.URL + "/api/auth/verify")
	if err != nil {
		return report, err
	}
	anonymous.Body.Close()
	if anonymous.StatusCode != http.StatusUnauthorized {
		return report, errors.New("anonymous access was not rejected")
	}
	payload, err := json.Marshal(map[string]string{"password": cfg.AccessPassword})
	if err != nil {
		return report, err
	}
	login, err := client.Post(server.URL+"/api/login", "application/json", bytes.NewReader(payload))
	if err != nil {
		return report, err
	}
	login.Body.Close()
	if login.StatusCode != http.StatusOK || len(login.Cookies()) == 0 {
		return report, fmt.Errorf("drill login failed: %s", login.Status)
	}
	if err := report.checkReading(db, get); err != nil {
		return report, err
	}
	report.Finished = time.Now().UTC()
	return report, nil
}

// Read one persisted sample of each kind independently: the book with a bookmark
// need not have progress. Avoid loading all notes or all books into memory.
func (r *drillReport) checkReading(db *storage.DB, get func(string, any) error) error {
	var progress models.Progress
	var bookmark models.Bookmark
	err := db.View(func(tx *bbolt.Tx) error {
		prefix := []byte(storage.PersonalLibrary + ":")
		for _, sample := range []struct {
			bucket []byte
			count  *int
			value  any
		}{
			{storage.BookmarksBucket, &r.Bookmarks, &bookmark},
			{storage.ProgressBucket, &r.Progress, &progress},
		} {
			cursor := tx.Bucket(sample.bucket).Cursor()
			for key, data := cursor.Seek(prefix); bytes.HasPrefix(key, prefix); key, data = cursor.Next() {
				if *sample.count == 0 {
					if err := json.Unmarshal(data, sample.value); err != nil {
						return err
					}
				}
				(*sample.count)++
			}
		}
		return nil
	})
	if err != nil {
		return err
	}
	if r.Bookmarks > 0 {
		var notes []models.Bookmark
		if err := get("/api/books/"+url.PathEscape(bookmark.BookID)+"/bookmarks", &notes); err != nil {
			return err
		}
		if !slices.ContainsFunc(notes, func(note models.Bookmark) bool {
			if !note.CreatedAt.Equal(bookmark.CreatedAt) {
				return false
			}
			note.CreatedAt = bookmark.CreatedAt
			return note == bookmark
		}) {
			return errors.New("restored bookmark differs from persisted sample")
		}
	}
	if r.Progress > 0 {
		var got models.Progress
		if err := get("/api/progress/"+url.PathEscape(progress.BookID), &got); err != nil {
			return err
		}
		if !got.UpdatedAt.Equal(progress.UpdatedAt) {
			return errors.New("restored progress timestamp mismatch")
		}
		got.UpdatedAt = progress.UpdatedAt
		if got != progress {
			return errors.New("restored progress differs from persisted sample")
		}
	}
	var summary storage.BookLibrarySummary
	if err := get("/api/books/summary", &summary); err != nil {
		return err
	}
	var sample models.Book
	cursor := ""
	for {
		books, next, err := db.ListBooksByCursor(storage.PersonalLibrary, cursor, 256)
		if err != nil {
			return err
		}
		r.Books += len(books)
		for _, book := range books {
			if sample.ID == "" || (sample.Format != "epub" && book.Format == "epub") {
				sample = book
			}
		}
		if next == "" {
			break
		}
		cursor = next
	}
	if r.Books == 0 || summary.Total != r.Books {
		return errors.New("empty library or inconsistent book count")
	}
	base := "/api/books/" + url.PathEscape(sample.ID)
	var metadata models.Book
	if err := get(base, &metadata); err != nil {
		return err
	}
	if metadata.ID != sample.ID || metadata.Title != sample.Title || metadata.Author != sample.Author {
		return errors.New("restored book metadata mismatch")
	}
	var manifest bookrender.BookManifest
	if err := get(base+"/manifest", &manifest); err != nil {
		return err
	}
	if manifest.BookID != sample.ID || len(manifest.Sections) == 0 {
		return errors.New("invalid restored book manifest")
	}
	r.Rendered = manifest.Format
	if manifest.Mode == bookrender.ModePaged {
		return get(base+"/pages/0/image", nil)
	}
	var chapter bookrender.RenderedSection
	if err := get(base+"/sections/0", &chapter); err != nil {
		return err
	}
	if strings.TrimSpace(chapter.HTML) == "" {
		return errors.New("restored chapter is empty")
	}
	return nil
}
