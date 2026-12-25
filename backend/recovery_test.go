//go:build linux || darwin || windows

package main

import (
	"archive/zip"
	"bytes"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"image"
	"image/png"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"

	"z-reader/backend/backup"
	"z-reader/backend/models"
	"z-reader/backend/storage"
)

func TestRecoveryDrillWithoutReadingData(t *testing.T) {
	gin.SetMode(gin.TestMode)
	root := t.TempDir()
	cfg := backup.Config{Dir: t.TempDir(), UploadDir: t.TempDir()}
	db, err := storage.Open(filepath.Join(root, "db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var archive bytes.Buffer
	writer := zip.NewWriter(&archive)
	page, err := writer.Create("1.png")
	if err != nil {
		t.Fatal(err)
	}
	if err := png.Encode(page, image.NewGray(image.Rect(0, 0, 20, 30))); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(cfg.UploadDir, "sample.cbz"), archive.Bytes(), 0600); err != nil {
		t.Fatal(err)
	}
	if err := db.CreateBook(&models.Book{ID: "comic", UserID: storage.PersonalLibrary,
		Filename: "sample.cbz", Format: "cbz", ProcessingState: models.BookProcessingReady}); err != nil {
		t.Fatal(err)
	}
	snapshot, err := backup.Create(db, cfg)
	if err != nil {
		t.Fatal(err)
	}
	var output bytes.Buffer
	args := []string{"--from", cfg.Dir}
	err = recoveryCommand("restore-drill", append(args, "--require-reading-data"), &output)
	if err == nil || !strings.Contains(err.Error(), "missing bookmark") || !strings.Contains(output.String(), `"rendered":"cbz"`) {
		t.Fatalf("expected successful comic render and missing data error, got %s %v", output.String(), err)
	}
	_, manifest, err := backup.LatestSnapshot(cfg.Dir)
	if err != nil {
		t.Fatal(err)
	}
	for _, age := range []time.Duration{25 * time.Hour, -time.Hour} {
		manifest.CreatedAt = time.Now().Add(-age)
		data, err := json.Marshal(manifest)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(snapshot, "manifest.json"), data, 0600); err != nil {
			t.Fatal(err)
		}
		if err := recoveryCommand("restore-drill", args, io.Discard); err == nil {
			t.Fatalf("accepted backup age %s", age)
		}
	}
}

func TestRecoveryDrill(t *testing.T) {
	gin.SetMode(gin.TestMode)
	count := 1
	if raw := os.Getenv("Z_READER_DRILL_BOOKS"); raw != "" {
		n, err := strconv.Atoi(raw)
		if err != nil || n < 1 {
			t.Fatal("expected positive Z_READER_DRILL_BOOKS")
		}
		count = n
	}
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	root := t.TempDir()
	cfg := backup.Config{Dir: filepath.Join(root, "local"), UploadDir: filepath.Join(root, "uploads")}
	check(os.Mkdir(cfg.UploadDir, 0700))
	db, err := storage.Open(filepath.Join(root, "source.db"))
	check(err)
	t.Cleanup(func() { _ = db.Close() })
	data, err := os.ReadFile("../frontend/tests/e2e/fixtures/sample.epub")
	check(err)
	var size int64
	for i := range count {
		id := fmt.Sprintf("drill-%06d", i)
		path := filepath.Join(cfg.UploadDir, id+".epub")
		if i == 0 && count > 1 {
			// Store actual, incompressible bytes in a valid ZIP alongside the EPUB resources.
			source, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
			check(err)
			file, err := os.Create(path)
			check(err)
			writer := zip.NewWriter(file)
			for _, entry := range source.File {
				check(writer.Copy(entry))
			}
			resource, err := writer.CreateHeader(&zip.FileHeader{Name: "drill.bin", Method: zip.Store})
			check(err)
			_, err = io.CopyN(resource, rand.Reader, 32<<20)
			check(err)
			check(writer.Close())
			check(file.Close())
		} else {
			check(os.WriteFile(path, data, 0600))
		}
		info, err := os.Stat(path)
		check(err)
		size += info.Size()
		check(db.CreateBook(&models.Book{ID: id, UserID: storage.PersonalLibrary, Title: "Private title",
			Filename: id + ".epub", Format: "epub", Size: info.Size(), CreatedAt: time.Now().UTC(),
			ProcessingState: models.BookProcessingReady}))
	}
	const id = "drill-000000"
	const locator = "zr:v1:section:0:1"
	check(db.CreateProgress(&models.Progress{BookID: id, CFI: locator, Percentage: 0.375}, storage.PersonalLibrary))
	check(db.SaveBookmark(&models.Bookmark{ID: "note", BookID: id, CFI: locator, Note: "Private note",
		CreatedAt: time.Now().UTC()}, storage.PersonalLibrary))
	check(db.SaveSession(&models.Session{Token: "old-session", ExpiresAt: time.Now().Add(time.Hour)}))
	_, err = backup.Create(db, cfg)
	check(err)
	target := t.TempDir()
	check(os.WriteFile(filepath.Join(target, ".z-reader-replica"), nil, 0600))
	start := time.Now()
	var output bytes.Buffer
	check(recoveryCommand("backup-sync", []string{"--from", cfg.Dir, "--to", target}, &output))
	syncTime := time.Since(start)
	replica := filepath.Join(target, strings.TrimSpace(output.String()))
	output.Reset()
	check(recoveryCommand("restore-drill", []string{"--from", target, "--require-reading-data"}, &output))
	var report drillReport
	check(json.Unmarshal(output.Bytes(), &report))
	if report.Books != count || report.Progress != 1 || report.Bookmarks != 1 || report.Rendered != "epub" ||
		strings.Contains(output.String(), "Private") || strings.Contains(output.String(), locator) {
		t.Fatalf("unexpected drill report: %s", output.String())
	}
	t.Logf("uploads=%d bytes=%d sync=%s report=%s", count, size, syncTime, output.String())
	// Compare with values seeded before the snapshot independently of the HTTP checks.
	restored := backup.RestoreConfig{DBPath: filepath.Join(root, "check.db"), UploadDir: filepath.Join(root, "check-files")}
	check(backup.Restore(replica, restored))
	copyDB, err := storage.Open(restored.DBPath)
	check(err)
	defer copyDB.Close()
	p, err := copyDB.GetProgressForBook(id, storage.PersonalLibrary)
	check(err)
	notes, err := copyDB.ListBookmarks(id, storage.PersonalLibrary)
	check(err)
	if p == nil || p.Percentage != 0.375 || p.CFI != locator || len(notes) != 1 || notes[0].Note != "Private note" {
		t.Fatal("seeded reading data not recovered")
	}
}
