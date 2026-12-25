package handlers

import (
	"encoding/xml"
	"mime"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"

	"z-reader/backend/models"
	"z-reader/backend/storage"
)

func opdsRequest(t *testing.T, r *gin.Engine, path, user, pass string, status int) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, path, nil)
	if user != "" {
		req.SetBasicAuth(user, pass)
	}
	w := httptest.NewRecorder()
	r.ServeHTTP(w, req)
	if w.Code != status || !strings.Contains(w.Header().Get("Cache-Control"), "private") {
		t.Fatalf("%s: %d %v %s", path, w.Code, w.Header(), w.Body.String())
	}
	return w
}

func TestOPDSAuth(t *testing.T) {
	r, h, _, _, _ := newRenderTestRouter(t)
	h.cfg.AccessPassword = "密:码"
	RegisterOPDS(r, h, func(*http.Request) bool { return false })
	for _, path := range []string{
		"/opds", "/opds?q=query", "/opds/opensearch.xml", "/opds/books/x/file", "/opds/books/x/cover",
	} {
		w := opdsRequest(t, r, path, "", "", 401)
		if !strings.HasPrefix(w.Header().Get("WWW-Authenticate"), "Basic ") {
			t.Fatalf("missing Basic challenge on %s", path)
		}
	}
	for range 8 {
		opdsRequest(t, r, "/opds", "reader", "密:码", 200)
	}
	opdsRequest(t, r, "/opds", "wrong", "密:码", 401)
	for range 4 {
		opdsRequest(t, r, "/opds/books/x/file", "reader", "wrong", 401)
	}
	for _, pass := range []string{"wrong", "密:码"} {
		w := opdsRequest(t, r, "/opds/opensearch.xml", "reader", pass, 429)
		if w.Header().Get("Retry-After") == "" {
			t.Fatal("missing Retry-After")
		}
	}
}

func opdsFindLink(t *testing.T, links []opdsLink, rel string) opdsLink {
	t.Helper()
	for _, link := range links {
		if link.Rel == rel {
			return link
		}
	}
	t.Fatalf("missing %s link in %v", rel, links)
	return opdsLink{}
}

func TestOPDSCatalog(t *testing.T) {
	r, h, db, _, _ := newRenderTestRouter(t)
	RegisterOPDS(r, h, func(*http.Request) bool { return true })
	const author = "A & <B>"
	for _, id := range []string{"one", "two", "other"} {
		book := &models.Book{ID: id, UserID: storage.PersonalLibrary, Filename: id + ".epub",
			Title: "藏书 <" + id + ">", Author: author}
		if id == "other" {
			book.Author = "unrelated"
		}
		if err := db.CreateBook(book); err != nil {
			t.Fatal(err)
		}
	}
	page := func(path string) opdsFeed {
		t.Helper()
		w := opdsRequest(t, r, path, "", "", 200)
		var feed opdsFeed
		if err := xml.Unmarshal(w.Body.Bytes(), &feed); err != nil ||
			w.Header().Get("Content-Type") != "application/atom+xml;profile=opds-catalog;kind=acquisition" {
			t.Fatalf("invalid acquisition feed: %v %v %s", err, w.Header(), w.Body.String())
		}
		return feed
	}
	first := page("/opds?limit=2")
	last := page(opdsFindLink(t, first.Links, "next").Href)
	if len(first.Entries) != 2 || len(last.Entries) != 1 ||
		opdsFindLink(t, last.Links, "start").Href != "/opds" {
		t.Fatalf("unexpected pages: %+v %+v", first, last)
	}
	w := opdsRequest(t, r, opdsFindLink(t, first.Links, "search").Href, "", "", 200)
	var desc opdsSearch
	if err := xml.Unmarshal(w.Body.Bytes(), &desc); err != nil ||
		w.Header().Get("Content-Type") != "application/opensearchdescription+xml" ||
		desc.URL.Template != "https://example.com/opds?q={searchTerms}" {
		t.Fatalf("invalid OpenSearch: %v %s", err, w.Body.String())
	}
	path := strings.Replace(desc.URL.Template, "{searchTerms}", url.QueryEscape(author), 1)
	first = page(path + "&limit=1")
	last = page(opdsFindLink(t, first.Links, "next").Href)
	if len(first.Entries) != 1 || len(last.Entries) != 1 || first.Entries[0].ID == last.Entries[0].ID ||
		first.Entries[0].Author != author || last.Entries[0].Author != author ||
		!strings.HasPrefix(last.Entries[0].Title, "藏书 <") {
		t.Fatalf("unexpected search results: %+v %+v", first, last)
	}
	for _, path := range []string{"/opds?q=%00", "/opds?cursor=invalid", "/opds?limit=0"} {
		opdsRequest(t, r, path, "", "", 400)
	}
}

func TestOPDSDownloadAndCover(t *testing.T) {
	r, h, db, dir, _ := newRenderTestRouter(t)
	h.cfg.AccessPassword = "secret"
	RegisterOPDS(r, h, func(*http.Request) bool { return false })
	book := &models.Book{ID: "comic", UserID: storage.PersonalLibrary, Filename: "internal.cbz",
		Title: "../漫画\r\n\";\\book", CoverPath: "cover.png", Size: 4}
	if err := db.CreateBook(book); err != nil {
		t.Fatal(err)
	}
	for name, data := range map[string]string{book.Filename: "book", book.CoverPath: "image"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
	}
	get := func(path string) *httptest.ResponseRecorder {
		return opdsRequest(t, r, path, "reader", "secret", 200)
	}
	var feed opdsFeed
	if err := xml.Unmarshal(get("/opds").Body.Bytes(), &feed); err != nil || len(feed.Entries) != 1 {
		t.Fatalf("feed: %+v %v", feed, err)
	}
	links := feed.Entries[0].Links
	file := opdsFindLink(t, links, "http://opds-spec.org/acquisition")
	w := get(file.Href + "?download=0")
	kind, params, err := mime.ParseMediaType(w.Header().Get("Content-Disposition"))
	name := params["filename"]
	if err != nil || kind != "attachment" || !strings.HasSuffix(name, ".cbz") ||
		strings.ContainsAny(name, "/\\\r\n\"") || !strings.Contains(name, "漫画") ||
		file.Type != "application/vnd.comicbook+zip" || file.Length != 4 ||
		w.Header().Get("Content-Type") != file.Type || w.Body.String() != "book" {
		t.Fatalf("bad acquisition: %+v %v %v", file, w.Header(), err)
	}
	cover := opdsFindLink(t, links, "http://opds-spec.org/image")
	w = get(cover.Href)
	if cover.Type != "image/png" || w.Header().Get("Content-Type") != cover.Type || w.Body.String() != "image" {
		t.Fatalf("bad cover: %+v %v", cover, w.Header())
	}
}
