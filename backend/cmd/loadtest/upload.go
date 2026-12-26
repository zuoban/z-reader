package main

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"sync"
)

const maxUploadFixtureBytes = 1 << 20

const maxLoadtestResponseBytes = 1 << 20

const maxUploadFixtureTitleBytes = 512

type uploadRun struct {
	baseURL string
	cookie  string
	marker  string

	mu          sync.Mutex
	startingIDs map[string]struct{}
	createdIDs  map[string]struct{}
}

type libraryBook struct {
	ID    string `json:"id"`
	Title string `json:"title"`
}

type libraryPage struct {
	Books      []libraryBook `json:"books"`
	NextCursor string        `json:"next_cursor"`
}

type librarySummary struct {
	Total int `json:"total"`
}

func newUploadRun(baseURL, cookie string) (*uploadRun, error) {
	runBytes := make([]byte, 12)
	if _, err := rand.Read(runBytes); err != nil {
		return nil, fmt.Errorf("create upload run ID: %w", err)
	}
	return &uploadRun{
		baseURL:     baseURL,
		cookie:      cookie,
		marker:      "z-reader-loadtest-" + hex.EncodeToString(runBytes),
		createdIDs:  make(map[string]struct{}),
		startingIDs: make(map[string]struct{}),
	}, nil
}

func (u *uploadRun) scenario() scenario {
	return scenario{
		name:                  "upload",
		recordErrorsAfterStop: true,
		setup:                 u.prepare,
		cleanup:               u.cleanup,
		request: func(ctx context.Context, sequence uint64) (*http.Request, error) {
			filename := fmt.Sprintf("%s-%d.epub", u.marker, sequence)
			fixture, err := makeEPUBFixture(strings.TrimSuffix(filename, ".epub"))
			if err != nil {
				return nil, err
			}
			if len(fixture) > maxUploadFixtureBytes {
				return nil, fmt.Errorf("generated EPUB fixture exceeds %d bytes", maxUploadFixtureBytes)
			}

			var body bytes.Buffer
			form := multipart.NewWriter(&body)
			part, err := form.CreateFormFile("file", filename)
			if err != nil {
				return nil, fmt.Errorf("create upload form: %w", err)
			}
			if _, err := part.Write(fixture); err != nil {
				return nil, fmt.Errorf("write upload form: %w", err)
			}
			if err := form.Close(); err != nil {
				return nil, fmt.Errorf("finish upload form: %w", err)
			}
			if body.Len() > maxUploadFixtureBytes+64*1024 {
				return nil, fmt.Errorf("generated multipart upload exceeds %d bytes", maxUploadFixtureBytes+64*1024)
			}

			// Let an in-flight write finish after the load duration or SIGINT so its
			// returned ID can be recorded before cleanup. The HTTP client timeout
			// still bounds each request.
			requestCtx := context.WithoutCancel(ctx)
			request, err := http.NewRequestWithContext(
				requestCtx,
				http.MethodPost,
				u.baseURL+"/api/books",
				bytes.NewReader(body.Bytes()),
			)
			if err != nil {
				return nil, err
			}
			request.Header.Set("Cookie", u.cookie)
			request.Header.Set("Content-Type", form.FormDataContentType())
			return request, nil
		},
		handleResponse: u.handleUploadResponse,
	}
}

func makeEPUBFixture(title string) ([]byte, error) {
	if len(title) == 0 || len(title) > maxUploadFixtureTitleBytes {
		return nil, fmt.Errorf("EPUB fixture title must be 1..%d bytes", maxUploadFixtureTitleBytes)
	}
	var output bytes.Buffer
	archive := zip.NewWriter(&output)
	writeEntry := func(name, content string, method uint16) error {
		header := &zip.FileHeader{Name: name, Method: method}
		entry, err := archive.CreateHeader(header)
		if err != nil {
			return err
		}
		_, err = io.WriteString(entry, content)
		return err
	}
	entries := []struct {
		name    string
		content string
		method  uint16
	}{
		{
			name:    "mimetype",
			content: "application/epub+zip",
			method:  zip.Store,
		},
		{
			name: "META-INF/container.xml",
			content: `<?xml version="1.0"?>` +
				`<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">` +
				`<rootfiles><rootfile full-path="OEBPS/package.opf"` +
				` media-type="application/oebps-package+xml"/></rootfiles></container>`,
			method: zip.Deflate,
		},
		{
			name: "OEBPS/package.opf",
			content: `<?xml version="1.0" encoding="UTF-8"?>` +
				`<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">` +
				`<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">` +
				`<dc:identifier id="id">` + title + `</dc:identifier><dc:title>` + title +
				`</dc:title><dc:language>en</dc:language></metadata>` +
				`<manifest><item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/>` +
				`</manifest><spine><itemref idref="chapter"/></spine></package>`,
			method: zip.Deflate,
		},
		{
			name:    "OEBPS/chapter.xhtml",
			content: `<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><body><p>load test</p></body></html>`,
			method:  zip.Deflate,
		},
	}
	for _, entry := range entries {
		if err := writeEntry(entry.name, entry.content, entry.method); err != nil {
			_ = archive.Close()
			return nil, fmt.Errorf("write EPUB fixture entry %q: %w", entry.name, err)
		}
	}
	if err := archive.Close(); err != nil {
		return nil, fmt.Errorf("finish EPUB fixture: %w", err)
	}
	if output.Len() == 0 || output.Len() > maxUploadFixtureBytes {
		return nil, fmt.Errorf("EPUB fixture size %d is outside the allowed range", output.Len())
	}
	return output.Bytes(), nil
}

func (u *uploadRun) handleUploadResponse(response *http.Response) error {
	defer func() { _, _ = io.Copy(io.Discard, response.Body) }()
	if response.StatusCode != http.StatusOK {
		return fmt.Errorf("upload returned HTTP %d", response.StatusCode)
	}
	var created struct {
		ID string `json:"id"`
	}
	if err := json.NewDecoder(io.LimitReader(response.Body, maxLoadtestResponseBytes)).Decode(&created); err != nil {
		return fmt.Errorf("decode upload response: %w", err)
	}
	if strings.TrimSpace(created.ID) == "" {
		return errors.New("upload response did not include a book ID")
	}
	u.mu.Lock()
	u.createdIDs[created.ID] = struct{}{}
	u.mu.Unlock()
	return nil
}

func (u *uploadRun) prepare(client *http.Client) error {
	summary, err := u.getLibrarySummary(client)
	if err != nil {
		return err
	}
	books, err := u.listBooks(client)
	if err != nil {
		return err
	}
	if summary.Total != len(books) {
		return fmt.Errorf("library summary reported %d books but listing returned %d", summary.Total, len(books))
	}
	u.mu.Lock()
	defer u.mu.Unlock()
	for _, book := range books {
		if book.ID == "" {
			return errors.New("library listing included a book without an ID")
		}
		if _, exists := u.startingIDs[book.ID]; exists {
			return fmt.Errorf("library listing repeated book ID %q", book.ID)
		}
		u.startingIDs[book.ID] = struct{}{}
	}
	return nil
}

func (u *uploadRun) cleanup(client *http.Client) error {
	books, listErr := u.listBooks(client)
	ids := make(map[string]struct{})
	u.mu.Lock()
	for id := range u.createdIDs {
		if _, existedBefore := u.startingIDs[id]; !existedBefore {
			ids[id] = struct{}{}
		}
	}
	startingIDs := make(map[string]struct{}, len(u.startingIDs))
	for id := range u.startingIDs {
		startingIDs[id] = struct{}{}
	}
	u.mu.Unlock()
	if listErr == nil {
		for _, book := range books {
			if _, existedBefore := startingIDs[book.ID]; existedBefore {
				continue
			}
			if strings.HasPrefix(book.Title, u.marker+"-") {
				ids[book.ID] = struct{}{}
			}
		}
	}

	orderedIDs := make([]string, 0, len(ids))
	for id := range ids {
		orderedIDs = append(orderedIDs, id)
	}
	slices.Sort(orderedIDs)
	var cleanupErr error
	if listErr != nil {
		cleanupErr = errors.Join(cleanupErr, fmt.Errorf("list books before cleanup: %w", listErr))
	}
	for _, id := range orderedIDs {
		if err := u.deleteBook(client, id); err != nil {
			cleanupErr = errors.Join(cleanupErr, fmt.Errorf("delete load-test book %q: %w", id, err))
		}
	}

	remaining, err := u.listBooks(client)
	if err != nil {
		cleanupErr = errors.Join(cleanupErr, fmt.Errorf("verify library after cleanup: %w", err))
		return cleanupErr
	}
	remainingIDs := make(map[string]struct{}, len(remaining))
	for _, book := range remaining {
		remainingIDs[book.ID] = struct{}{}
	}
	if !sameIDs(startingIDs, remainingIDs) {
		cleanupErr = errors.Join(cleanupErr, fmt.Errorf(
			"library contents did not return to their starting state: started with %d books, now has %d",
			len(startingIDs), len(remainingIDs),
		))
	}
	return cleanupErr
}

func (u *uploadRun) getLibrarySummary(client *http.Client) (librarySummary, error) {
	request, err := u.newRequest(http.MethodGet, u.baseURL+"/api/books/summary", nil)
	if err != nil {
		return librarySummary{}, err
	}
	response, err := client.Do(request)
	if err != nil {
		return librarySummary{}, fmt.Errorf("read library summary: %w", err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		_, _ = io.Copy(io.Discard, response.Body)
		return librarySummary{}, fmt.Errorf("library summary returned HTTP %d", response.StatusCode)
	}
	var summary librarySummary
	if err := json.NewDecoder(io.LimitReader(response.Body, maxLoadtestResponseBytes)).Decode(&summary); err != nil {
		return librarySummary{}, fmt.Errorf("decode library summary: %w", err)
	}
	return summary, nil
}

func (u *uploadRun) listBooks(client *http.Client) ([]libraryBook, error) {
	books := make([]libraryBook, 0)
	cursor := ""
	seenCursors := make(map[string]struct{})
	for pageNumber := 0; pageNumber < 100; pageNumber++ {
		endpoint := u.baseURL + "/api/books?limit=100&sort=recent_added"
		if cursor != "" {
			endpoint += "&cursor=" + url.QueryEscape(cursor)
		}
		request, err := u.newRequest(http.MethodGet, endpoint, nil)
		if err != nil {
			return nil, err
		}
		response, err := client.Do(request)
		if err != nil {
			return nil, fmt.Errorf("list library books: %w", err)
		}
		if response.StatusCode != http.StatusOK {
			_, _ = io.Copy(io.Discard, response.Body)
			_ = response.Body.Close()
			return nil, fmt.Errorf("library listing returned HTTP %d", response.StatusCode)
		}
		var page libraryPage
		decodeErr := json.NewDecoder(io.LimitReader(response.Body, maxLoadtestResponseBytes)).Decode(&page)
		_ = response.Body.Close()
		if decodeErr != nil {
			return nil, fmt.Errorf("decode library listing: %w", decodeErr)
		}
		books = append(books, page.Books...)
		if page.NextCursor == "" {
			return books, nil
		}
		if _, repeated := seenCursors[page.NextCursor]; repeated {
			return nil, errors.New("library listing repeated a pagination cursor")
		}
		seenCursors[page.NextCursor] = struct{}{}
		cursor = page.NextCursor
	}
	return nil, errors.New("library listing exceeded the 100-page safety limit")
}

func (u *uploadRun) deleteBook(client *http.Client, id string) error {
	request, err := u.newRequest(
		http.MethodDelete,
		u.baseURL+"/api/books/"+url.PathEscape(id),
		nil,
	)
	if err != nil {
		return err
	}
	response, err := client.Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	_, _ = io.Copy(io.Discard, response.Body)
	if response.StatusCode != http.StatusOK && response.StatusCode != http.StatusNotFound {
		return fmt.Errorf("delete returned HTTP %d", response.StatusCode)
	}
	return nil
}

func (u *uploadRun) newRequest(method, endpoint string, body io.Reader) (*http.Request, error) {
	request, err := http.NewRequest(method, endpoint, body)
	if err != nil {
		return nil, err
	}
	request.Header.Set("Cookie", u.cookie)
	return request, nil
}

func sameIDs(left, right map[string]struct{}) bool {
	if len(left) != len(right) {
		return false
	}
	for id := range left {
		if _, ok := right[id]; !ok {
			return false
		}
	}
	return true
}
