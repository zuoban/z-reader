package handlers

import (
	"encoding/xml"
	"errors"
	"net/http"
	"net/url"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/gin-gonic/gin"

	"z-reader/backend/models"
	"z-reader/backend/response"
	"z-reader/backend/storage"
)

const (
	opdsFeedType   = "application/atom+xml;profile=opds-catalog;kind=acquisition"
	opdsSearchType = "application/opensearchdescription+xml"
	opdsSearchPath = "/opds/opensearch.xml"
)

// RegisterOPDS keeps catalog credentials separate from browser sessions.
func RegisterOPDS(r *gin.Engine, h *BooksHandler, https func(*http.Request) bool) {
	group := r.Group("/opds", opdsAuth(h.cfg.AccessPassword))
	group.GET("", h.opdsCatalog)
	group.GET("/opensearch.xml", func(c *gin.Context) {
		scheme := "http"
		if https(c.Request) {
			scheme = "https"
		}
		base := url.URL{Scheme: scheme, Host: c.Request.Host, Path: "/opds"}
		description := opdsSearch{
			ShortName:   "Z Reader",
			Description: "Search the Z Reader library",
			URL:         opdsTemplate{Type: opdsFeedType, Template: base.String() + "?q={searchTerms}"},
		}
		writeOPDS(c, opdsSearchType, description)
	})
	group.GET("/books/:id/cover", h.GetCover)
	group.GET("/books/:id/file", func(c *gin.Context) {
		// Use the shelf's attachment filename, range and conditional request handling.
		c.Request.URL.RawQuery = "download=1"
		h.GetFile(c)
	})
}

type opdsSearch struct {
	XMLName     xml.Name     `xml:"http://a9.com/-/spec/opensearch/1.1/ OpenSearchDescription"`
	ShortName   string       `xml:"ShortName"`
	Description string       `xml:"Description"`
	URL         opdsTemplate `xml:"Url"`
}

type opdsTemplate struct {
	Type     string `xml:"type,attr"`
	Template string `xml:"template,attr"`
}

type opdsLink struct {
	Rel    string `xml:"rel,attr"`
	Href   string `xml:"href,attr"`
	Type   string `xml:"type,attr,omitempty"`
	Length int64  `xml:"length,attr,omitempty"`
}

type opdsFeed struct {
	XMLName xml.Name    `xml:"http://www.w3.org/2005/Atom feed"`
	ID      string      `xml:"id"`
	Title   string      `xml:"title"`
	Author  string      `xml:"author>name"`
	Updated time.Time   `xml:"updated"`
	Links   []opdsLink  `xml:"link"`
	Entries []opdsEntry `xml:"entry"`
}

type opdsEntry struct {
	ID      string     `xml:"id"`
	Title   string     `xml:"title"`
	Author  string     `xml:"author>name"`
	Updated time.Time  `xml:"updated"`
	Summary string     `xml:"summary"`
	Links   []opdsLink `xml:"link"`
}

func writeOPDS(c *gin.Context, contentType string, document any) {
	data, err := xml.Marshal(document)
	if err != nil {
		response.InternalError(c, "生成书目失败")
		return
	}
	c.Data(http.StatusOK, contentType, data)
}

func (h *BooksHandler) opdsCatalog(c *gin.Context) {
	limit, ok := parseBookPageLimit(c)
	if !ok {
		return
	}
	cursor := c.Query("cursor")
	params := url.Values{"limit": {strconv.Itoa(limit)}}
	var books []models.Book
	var next string
	var err error
	if _, search := c.GetQuery("q"); search {
		query, valid := bookSearchQuery(c)
		if !valid {
			return
		}
		params.Set("q", query)
		books, next, err = h.db.SearchBooks(storage.PersonalLibrary, query, cursor, limit, "")
	} else {
		books, next, err = h.db.ListBooksBySortedCursor(storage.PersonalLibrary, cursor, limit, "")
	}
	if errors.Is(err, storage.ErrInvalidBookCursor) {
		response.BadRequest(c, "分页游标无效，请刷新书架")
		return
	}
	if err != nil {
		response.InternalError(c, "获取书籍列表失败")
		return
	}

	feed := opdsFeed{
		ID:      "urn:z-reader:catalog",
		Title:   "Z Reader",
		Author:  "Z Reader",
		Updated: time.Now().UTC(),
		Links: []opdsLink{
			{Rel: "start", Type: opdsFeedType, Href: "/opds"},
			{Rel: "search", Type: opdsSearchType, Href: opdsSearchPath},
		},
		Entries: make([]opdsEntry, len(books)),
	}
	if query := params.Get("q"); query != "" {
		feed.ID += ":search:" + url.QueryEscape(query)
		feed.Title += " — " + query
	}
	if cursor != "" {
		params.Set("cursor", cursor)
	}
	feed.Links = append(feed.Links, opdsLink{Rel: "self", Type: opdsFeedType, Href: "/opds?" + params.Encode()})
	if next != "" {
		params.Set("cursor", next)
		feed.Links = append(feed.Links, opdsLink{Rel: "next", Type: opdsFeedType, Href: "/opds?" + params.Encode()})
	}
	for i := range books {
		feed.Entries[i] = newOPDSEntry(&books[i])
	}
	writeOPDS(c, opdsFeedType, feed)
}

func opdsCoverMime(path string) string {
	switch strings.ToLower(filepath.Ext(path)) {
	case ".jpg", ".jpeg":
		return "image/jpeg"
	case ".png":
		return "image/png"
	case ".webp":
		return "image/webp"
	case ".gif":
		return "image/gif"
	default:
		return ""
	}
}

func newOPDSEntry(book *models.Book) opdsEntry {
	id := url.PathEscape(book.ID)
	base := "/opds/books/" + id
	format := normalizeBookFormat(book.Format, book.Filename)
	entry := opdsEntry{
		ID:      "urn:z-reader:book:" + id,
		Title:   book.Title,
		Author:  book.Author,
		Updated: book.CreatedAt.UTC(),
		Summary: format,
		Links: []opdsLink{{
			Rel: "http://opds-spec.org/acquisition", Href: base + "/file",
			Type: bookFormatContentType(format), Length: book.Size,
		}},
	}
	if book.CoverPath != "" || (!book.CoverMissing && supportsExtractedCoverFormat(format)) {
		entry.Links = append(entry.Links,
			opdsLink{Rel: "http://opds-spec.org/image", Href: base + "/cover",
				Type: opdsCoverMime(book.CoverPath)},
			opdsLink{Rel: "http://opds-spec.org/image/thumbnail", Href: base + "/cover?size=thumb",
				Type: opdsCoverMime(book.CoverThumbPath)},
		)
	}
	return entry
}
