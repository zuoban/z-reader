package handlers

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"

	"z-reader/backend/models"
	"z-reader/backend/storage"
)

func TestCollectionPatchValidationAndRemoval(t *testing.T) {
	db, router := readingShelf(t)
	const owner = storage.PersonalLibrary
	book := models.Book{ID: "one", UserID: owner, Title: "手工书名", Favorite: true}
	book.TitleOrigin.MarkEdited()
	if err := db.CreateBook(&book); err != nil {
		t.Fatal(err)
	}
	progress := models.Progress{BookID: book.ID, CFI: "saved", Percentage: 20, UpdatedAt: time.Unix(50, 0)}
	if err := db.CreateProgress(&progress, owner); err != nil {
		t.Fatal(err)
	}
	patch := func(body string, code int, series string, index int, tags ...string) {
		t.Helper()
		req := httptest.NewRequest(http.MethodPatch, "/books/one", strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != code {
			t.Fatalf("%s: %d %s", body, rec.Code, rec.Body.String())
		}
		got, err := db.GetBookForUser(book.ID, owner)
		if err != nil || got == nil || got.Series != series || got.SeriesIndex != index ||
			!slices.Equal(got.Tags, tags) || !got.Favorite || got.TitleOrigin != book.TitleOrigin ||
			got.Title != book.Title || got.LastReadAt == nil || !got.LastReadAt.Equal(progress.UpdatedAt) {
			t.Fatalf("%s: book = %+v, %v", body, got, err)
		}
		summary, err := db.GetBookLibrarySummary(owner)
		if err != nil || summary.Total != 1 || summary.Uncategorized != 1 ||
			len(summary.Tags) != len(tags) || (series == "" && len(summary.Series) != 0) ||
			(series != "" && (len(summary.Series) != 1 || summary.Series[series] != 1)) {
			t.Fatalf("%s: summary = %+v, %v", body, summary, err)
		}
		for _, tag := range tags {
			if summary.Tags[tag] != 1 {
				t.Fatalf("%s: wrong tag counts = %+v", body, summary.Tags)
			}
		}
	}
	patch(`{"series_index":1,"favorite":false}`, 400, "", 0)
	patch(`{"series":" 银河 ","series_index":10,"tags":[" 星际 ","科幻","星际"]}`,
		200, "银河", 10, "星际", "科幻")
	for _, body := range []string{
		`{"series":"","series_index":2,"title":"不能写入"}`, `{"series_index":0}`,
		`{"series_index":-1}`, `{"series_index":1.2}`, `{"series_index":1000000}`,
		`{"series":"a\u0000b"}`, `{"tags":[null]}`, `{"tags":[" "]}`, `{"tags":["x，y"]}`,
		`{"tags":"not-an-array"}`, `{"series":"` + strings.Repeat("天", 101) + `"}`,
		`{"tags":["` + strings.Repeat("天", 51) + `"]}`,
	} {
		patch(body, 400, "银河", 10, "星际", "科幻")
	}
	tooMany := make([]string, maxBookTags+1)
	for i := range tooMany {
		tooMany[i] = fmt.Sprint(i)
	}
	patch(`{"tags":["`+strings.Join(tooMany, `","`)+`"]}`, 400, "银河", 10, "星际", "科幻")
	patch(`{"series_index":null}`, 200, "银河", 0, "星际", "科幻")
	patch(`{"series":"新系列","tags":[]}`, 200, "新系列", 0)
	patch(`{"series_index":2,"tags":["外传"]}`, 200, "新系列", 2, "外传")
	patch(`{"series":null}`, 200, "", 0, "外传")
	patch(`{"tags":null}`, 200, "", 0)
	if p, err := db.GetProgress(book.ID, owner); err != nil || p == nil || p.CFI != progress.CFI ||
		p.Percentage != progress.Percentage {
		t.Fatalf("progress = %+v, %v", p, err)
	}
	if matches, _, err := db.SearchBooks(owner, "外传", "", 10, "title"); err != nil || len(matches) != 0 {
		t.Fatalf("removed tag is still searchable: %+v, %v", matches, err)
	}
}

func TestCollectionPaginationAndSearch(t *testing.T) {
	db, router := readingShelf(t)
	const owner = storage.PersonalLibrary
	category := "Fiction"
	for i, id := range []string{"ten", "two-b", "two-a", "missing", "wrong-tag", "wrong-series",
		"unfiled", "unread", "unstarred", "legacy"} {
		book := models.Book{
			ID: id, UserID: owner, Title: "Needle", Category: &category,
			Series: "A", SeriesIndex: 1, Tags: []string{"x", "y"},
			CreatedAt: time.Unix(int64(i+1), 0), Favorite: true, ReadingStatus: "finished",
		}
		switch id {
		case "ten":
			book.SeriesIndex = 10
		case "two-a", "two-b":
			book.SeriesIndex = 2
		case "missing":
			book.SeriesIndex = 0
		case "wrong-tag":
			book.Tags = []string{"xy"}
		case "wrong-series":
			book.Series = "AA"
		case "unfiled":
			book.Category = nil
		case "unread":
			book.ReadingStatus = ""
		case "unstarred":
			book.Favorite = false
		case "legacy":
			book.Series, book.SeriesIndex, book.Tags = "", 0, nil
		}
		if err := db.CreateBook(&book); err != nil {
			t.Fatal(err)
		}
	}
	get := func(path string, want int) bookCursorPageResponse {
		t.Helper()
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
		if rec.Code != want {
			t.Fatalf("%s: %d %s", path, rec.Code, rec.Body.String())
		}
		var page bookCursorPageResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &page); err != nil {
			t.Fatal(err)
		}
		return page
	}
	for _, endpoint := range []string{"/books?", "/books/search?q=n&", "/books/search?q=needle&"} {
		base := endpoint + "limit=1&favorite=true&reading_status=finished&category=Fiction&series=A&tag=y&sort=series"
		cursor := ""
		for i, want := range []string{"two-a", "two-b", "ten", "missing"} {
			page := get(base+"&cursor="+url.QueryEscape(cursor), 200)
			if len(page.Books) != 1 || page.Books[0].ID != want || (page.NextCursor == "") != (i == 3) {
				t.Fatalf("%s page %d = %+v, want %s", base, i, page, want)
			}
			cursor = page.NextCursor
			if i == 0 {
				for _, param := range []string{"series=A", "tag=y", "category=Fiction", "sort=series"} {
					get(strings.Replace(base, param, "", 1)+"&cursor="+url.QueryEscape(cursor), 400)
				}
			}
		}
	}
	page := get("/books?tag=y&limit=1&sort=recent_added", 200)
	if len(page.Books) != 1 || page.Books[0].ID != "unstarred" || page.NextCursor == "" {
		t.Fatalf("tag-only shelf = %+v", page)
	}
	get("/books?tag=x&sort=recent_added&cursor="+url.QueryEscape(page.NextCursor), 400)
	get("/books?series=a%00b", 400)
	get("/books/search?q=n&tag=one%2Ctwo", 400)
	all := get("/books?sort=series", 200).Books
	if len(all) != 10 || all[8].ID != "wrong-series" || all[9].ID != "legacy" {
		t.Fatalf("global series ordering = %+v", all)
	}
}
