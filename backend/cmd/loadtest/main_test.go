package main

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestRunMeasuresAuthenticatedCoreScenarios(t *testing.T) {
	var requestCount atomic.Int64
	server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		switch request.URL.Path {
		case "/api/login":
			if request.Method != http.MethodPost {
				t.Errorf("login method = %s", request.Method)
			}
			http.SetCookie(response, &http.Cookie{Name: sessionCookieName, Value: "session-token"})
			response.WriteHeader(http.StatusOK)
		case "/api/books", "/api/books/search", "/api/progress/book-1":
			if request.Header.Get("Cookie") != sessionCookieName+"=session-token" {
				t.Errorf("cookie = %q", request.Header.Get("Cookie"))
			}
			requestCount.Add(1)
			response.WriteHeader(http.StatusOK)
		default:
			t.Errorf("unexpected path %s", request.URL.Path)
			response.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()

	var output bytes.Buffer
	err := run([]string{
		"--base-url", server.URL,
		"--password", "password-123",
		"--book-id", "book-1",
		"--duration", "15ms",
		"--concurrency", "1",
	}, &output)
	if err != nil {
		t.Fatalf("run() error = %v", err)
	}
	for _, scenario := range []string{"login", "shelf", "search", "progress"} {
		if !strings.Contains(output.String(), scenario+"\t") {
			t.Fatalf("output missing %s report: %s", scenario, output.String())
		}
	}
	if requestCount.Load() == 0 {
		t.Fatal("expected authenticated scenario requests")
	}
}

func TestRunFailsWhenScenarioReturnsError(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		if request.URL.Path == "/api/login" {
			http.SetCookie(response, &http.Cookie{Name: sessionCookieName, Value: "session-token"})
			response.WriteHeader(http.StatusOK)
			return
		}
		response.WriteHeader(http.StatusInternalServerError)
	}))
	defer server.Close()

	var output bytes.Buffer
	err := run([]string{
		"--base-url", server.URL,
		"--password", "password-123",
		"--scenarios", "shelf",
		"--duration", "15ms",
	}, &output)
	if err == nil || !strings.Contains(err.Error(), "shelf had") {
		t.Fatalf("run() error = %v, want failed shelf scenario", err)
	}
}

func TestPercentile(t *testing.T) {
	values := []time.Duration{
		4 * time.Millisecond,
		1 * time.Millisecond,
		3 * time.Millisecond,
		2 * time.Millisecond,
	}
	if got := percentile(values, 0.5); got != 2*time.Millisecond {
		t.Fatalf("p50 = %s, want 2ms", got)
	}
	if got := percentile(values, 0.95); got != 4*time.Millisecond {
		t.Fatalf("p95 = %s, want 4ms", got)
	}
}

func TestParseConfigRejectsNonHTTPBaseURL(t *testing.T) {
	_, err := parseConfig([]string{
		"--base-url", "ftp://reader.example.com",
		"--password", "password-123",
	})
	if err == nil || !strings.Contains(err.Error(), "absolute HTTP") {
		t.Fatalf("parseConfig() error = %v, want HTTP URL error", err)
	}
}

func TestParseConfigReadsPasswordFromEnvironment(t *testing.T) {
	t.Setenv("Z_READER_LOADTEST_PASSWORD", "password-from-environment")
	cfg, err := parseConfig([]string{
		"--base-url", "http://reader.example.com",
	})
	if err != nil {
		t.Fatalf("parseConfig() error = %v", err)
	}
	if cfg.password != "password-from-environment" {
		t.Fatalf("password = %q, want environment value", cfg.password)
	}
}

func TestParseConfigRequiresDisposableUploadConfirmation(t *testing.T) {
	baseArgs := []string{
		"--base-url", "http://reader.example.com",
		"--scenarios", "upload",
	}
	if _, err := parseConfig(baseArgs); err == nil || !strings.Contains(err.Error(), "upload-confirm-disposable") {
		t.Fatalf("parseConfig() error = %v, want disposable-target confirmation error", err)
	}
	confirmedArgs := append(append([]string(nil), baseArgs...), "--upload-confirm-disposable")
	if _, err := parseConfig(confirmedArgs); err != nil {
		t.Fatalf("parseConfig() with explicit disposable confirmation: %v", err)
	}
	if _, err := parseConfig([]string{
		"--base-url", "http://reader.example.com",
		"--upload-confirm-disposable",
	}); err == nil || !strings.Contains(err.Error(), "requires --scenarios upload") {
		t.Fatalf("parseConfig() error = %v, want confirmation-without-upload error", err)
	}
}

func TestMakeEPUBFixtureIsValidAndBounded(t *testing.T) {
	fixture, err := makeEPUBFixture("z-reader-loadtest-fixture-1")
	if err != nil {
		t.Fatalf("makeEPUBFixture() error = %v", err)
	}
	if len(fixture) == 0 || len(fixture) > maxUploadFixtureBytes {
		t.Fatalf("fixture size = %d, want 1..%d bytes", len(fixture), maxUploadFixtureBytes)
	}
	archive, err := zip.NewReader(bytes.NewReader(fixture), int64(len(fixture)))
	if err != nil {
		t.Fatalf("zip.NewReader() error = %v", err)
	}
	if len(archive.File) < 4 || archive.File[0].Name != "mimetype" || archive.File[0].Method != zip.Store {
		t.Fatalf("fixture does not start with an uncompressed EPUB mimetype entry: %+v", archive.File)
	}
	if _, err := makeEPUBFixture(strings.Repeat("x", maxUploadFixtureTitleBytes+1)); err == nil {
		t.Fatal("makeEPUBFixture() accepted an oversized title")
	}
}

func TestRunUploadCleansOnlyNewBooksAfterDurationCancellation(t *testing.T) {
	var mu sync.Mutex
	books := map[string]libraryBook{
		"before": {ID: "before", Title: "existing book"},
	}
	var nextID int
	var deleted []string
	var uploadCount int
	server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		if request.Header.Get("Cookie") != sessionCookieName+"=session-token" && request.URL.Path != "/api/login" {
			t.Errorf("%s %s cookie = %q", request.Method, request.URL.Path, request.Header.Get("Cookie"))
		}
		switch {
		case request.URL.Path == "/api/login":
			http.SetCookie(response, &http.Cookie{Name: sessionCookieName, Value: "session-token"})
			response.WriteHeader(http.StatusOK)
		case request.URL.Path == "/api/books/summary" && request.Method == http.MethodGet:
			mu.Lock()
			total := len(books)
			mu.Unlock()
			_ = json.NewEncoder(response).Encode(librarySummary{Total: total})
		case request.URL.Path == "/api/books" && request.Method == http.MethodGet:
			mu.Lock()
			items := make([]libraryBook, 0, len(books))
			for _, book := range books {
				items = append(items, book)
			}
			mu.Unlock()
			_ = json.NewEncoder(response).Encode(libraryPage{Books: items})
		case request.URL.Path == "/api/books" && request.Method == http.MethodPost:
			file, header, err := request.FormFile("file")
			if err != nil {
				t.Errorf("FormFile() error = %v", err)
				response.WriteHeader(http.StatusBadRequest)
				return
			}
			fixture, readErr := io.ReadAll(io.LimitReader(file, maxUploadFixtureBytes+1))
			_ = file.Close()
			if readErr != nil || len(fixture) == 0 || len(fixture) > maxUploadFixtureBytes {
				t.Errorf("fixture read error=%v size=%d", readErr, len(fixture))
				response.WriteHeader(http.StatusBadRequest)
				return
			}
			if !strings.HasPrefix(header.Filename, "z-reader-loadtest-") || !strings.HasSuffix(header.Filename, ".epub") {
				t.Errorf("unexpected upload filename %q", header.Filename)
			}
			archive, zipErr := zip.NewReader(bytes.NewReader(fixture), int64(len(fixture)))
			if zipErr != nil || len(archive.File) == 0 || archive.File[0].Name != "mimetype" {
				t.Errorf("invalid EPUB fixture: zip error=%v", zipErr)
			}

			// The duration expires during this request. The upload must finish so
			// its ID is known and can be deleted before run() returns.
			time.Sleep(30 * time.Millisecond)
			mu.Lock()
			nextID++
			id := fmt.Sprintf("created-%d", nextID)
			books[id] = libraryBook{ID: id, Title: strings.TrimSuffix(header.Filename, ".epub")}
			uploadCount++
			mu.Unlock()
			_ = json.NewEncoder(response).Encode(struct {
				ID string `json:"id"`
			}{ID: id})
		case strings.HasPrefix(request.URL.Path, "/api/books/") && request.Method == http.MethodDelete:
			id := strings.TrimPrefix(request.URL.Path, "/api/books/")
			mu.Lock()
			delete(books, id)
			deleted = append(deleted, id)
			mu.Unlock()
			_ = json.NewEncoder(response).Encode(map[string]string{"message": "deleted"})
		default:
			t.Errorf("unexpected request %s %s", request.Method, request.URL.Path)
			response.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()

	var output bytes.Buffer
	err := run([]string{
		"--base-url", server.URL,
		"--password", "test-password",
		"--scenarios", "upload",
		"--upload-confirm-disposable",
		"--duration", "10ms",
		"--request-timeout", "1s",
		"--concurrency", "1",
	}, &output)
	if err != nil {
		t.Fatalf("run() error = %v; output=%s", err, output.String())
	}
	if !strings.Contains(output.String(), "upload\trequests=1\tfailures=0") {
		t.Fatalf("output missing successful upload measurement: %s", output.String())
	}
	mu.Lock()
	defer mu.Unlock()
	if uploadCount != 1 {
		t.Fatalf("upload count = %d, want 1 in-flight request to finish after duration", uploadCount)
	}
	if len(deleted) != 1 || deleted[0] != "created-1" {
		t.Fatalf("deleted IDs = %v, want only newly created book", deleted)
	}
	if _, ok := books["before"]; !ok || len(books) != 1 {
		t.Fatalf("library after cleanup = %v, want the original book only", books)
	}
}

func TestRunUploadConflictNeverDeletesExistingBook(t *testing.T) {
	var mu sync.Mutex
	books := map[string]libraryBook{
		"existing": {ID: "existing", Title: "already on shelf"},
	}
	var deleteCount int
	server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		switch {
		case request.URL.Path == "/api/login":
			http.SetCookie(response, &http.Cookie{Name: sessionCookieName, Value: "session-token"})
			response.WriteHeader(http.StatusOK)
		case request.URL.Path == "/api/books/summary":
			mu.Lock()
			total := len(books)
			mu.Unlock()
			_ = json.NewEncoder(response).Encode(librarySummary{Total: total})
		case request.URL.Path == "/api/books" && request.Method == http.MethodGet:
			mu.Lock()
			items := make([]libraryBook, 0, len(books))
			for _, book := range books {
				items = append(items, book)
			}
			mu.Unlock()
			_ = json.NewEncoder(response).Encode(libraryPage{Books: items})
		case request.URL.Path == "/api/books" && request.Method == http.MethodPost:
			response.WriteHeader(http.StatusConflict)
			_ = json.NewEncoder(response).Encode(map[string]any{
				"code": "conflict",
				"book": books["existing"],
			})
		case strings.HasPrefix(request.URL.Path, "/api/books/") && request.Method == http.MethodDelete:
			mu.Lock()
			deleteCount++
			mu.Unlock()
			response.WriteHeader(http.StatusOK)
		default:
			t.Errorf("unexpected request %s %s", request.Method, request.URL.Path)
			response.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()

	var output bytes.Buffer
	err := run([]string{
		"--base-url", server.URL,
		"--password", "test-password",
		"--scenarios", "upload",
		"--upload-confirm-disposable",
		"--duration", "10ms",
		"--request-timeout", "1s",
		"--concurrency", "1",
	}, &output)
	if err == nil || !strings.Contains(err.Error(), "upload had") {
		t.Fatalf("run() error = %v, want upload failure for duplicate content", err)
	}
	mu.Lock()
	defer mu.Unlock()
	if deleteCount != 0 {
		t.Fatalf("delete count = %d, want no deletes for a conflict response", deleteCount)
	}
	if len(books) != 1 || books["existing"].ID != "existing" {
		t.Fatalf("library after conflict = %v, want existing book preserved", books)
	}
}

func TestRunUploadFindsBookAfterWriteResponseOmitsID(t *testing.T) {
	var mu sync.Mutex
	books := map[string]libraryBook{
		"before": {ID: "before", Title: "existing book"},
	}
	var firstUpload atomic.Bool
	var deleted []string
	server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		switch {
		case request.URL.Path == "/api/login":
			http.SetCookie(response, &http.Cookie{Name: sessionCookieName, Value: "session-token"})
			response.WriteHeader(http.StatusOK)
		case request.URL.Path == "/api/books/summary":
			mu.Lock()
			total := len(books)
			mu.Unlock()
			_ = json.NewEncoder(response).Encode(librarySummary{Total: total})
		case request.URL.Path == "/api/books" && request.Method == http.MethodGet:
			mu.Lock()
			items := make([]libraryBook, 0, len(books))
			for _, book := range books {
				items = append(items, book)
			}
			mu.Unlock()
			_ = json.NewEncoder(response).Encode(libraryPage{Books: items})
		case request.URL.Path == "/api/books" && request.Method == http.MethodPost:
			file, header, err := request.FormFile("file")
			if err != nil {
				t.Errorf("FormFile() error = %v", err)
				response.WriteHeader(http.StatusBadRequest)
				return
			}
			_ = file.Close()
			if firstUpload.CompareAndSwap(false, true) {
				mu.Lock()
				books["created-with-lost-response"] = libraryBook{
					ID:    "created-with-lost-response",
					Title: strings.TrimSuffix(header.Filename, ".epub"),
				}
				mu.Unlock()
			}
			// Simulate a server-side write followed by an error response. Cleanup
			// must discover this run's ID without treating conflicts as new books.
			response.WriteHeader(http.StatusInternalServerError)
		case strings.HasPrefix(request.URL.Path, "/api/books/") && request.Method == http.MethodDelete:
			id := strings.TrimPrefix(request.URL.Path, "/api/books/")
			mu.Lock()
			delete(books, id)
			deleted = append(deleted, id)
			mu.Unlock()
			response.WriteHeader(http.StatusOK)
		default:
			t.Errorf("unexpected request %s %s", request.Method, request.URL.Path)
			response.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()

	var output bytes.Buffer
	err := run([]string{
		"--base-url", server.URL,
		"--password", "test-password",
		"--scenarios", "upload",
		"--upload-confirm-disposable",
		"--duration", "10ms",
		"--request-timeout", "1s",
		"--concurrency", "1",
	}, &output)
	if err == nil || !strings.Contains(err.Error(), "upload had") {
		t.Fatalf("run() error = %v, want failed upload response", err)
	}
	mu.Lock()
	defer mu.Unlock()
	if len(deleted) != 1 || deleted[0] != "created-with-lost-response" {
		t.Fatalf("deleted IDs = %v, want only the newly created book", deleted)
	}
	if len(books) != 1 || books["before"].ID != "before" {
		t.Fatalf("library after cleanup = %v, want original book only", books)
	}
}

func TestRunScenarioRecordsUploadTimeoutAfterDurationEnds(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, _ *http.Request) {
		time.Sleep(40 * time.Millisecond)
		response.WriteHeader(http.StatusOK)
	}))
	defer server.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Millisecond)
	defer cancel()
	current := scenario{
		name:                  "upload",
		recordErrorsAfterStop: true,
		request: func(ctx context.Context, _ uint64) (*http.Request, error) {
			return http.NewRequestWithContext(context.WithoutCancel(ctx), http.MethodPost, server.URL, nil)
		},
	}
	report := runScenario(ctx, &http.Client{Timeout: 15 * time.Millisecond}, current, 1)
	if report.requests != 1 || report.failures != 1 {
		t.Fatalf("upload report = %+v, want one recorded in-flight timeout", report)
	}
}
