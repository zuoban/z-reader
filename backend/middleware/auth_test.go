package middleware

import (
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"

	"github.com/gin-gonic/gin"

	"z-reader/backend/models"
	"z-reader/backend/storage"
)

func TestAccessMiddleware(t *testing.T) {
	db, err := storage.Open(filepath.Join(t.TempDir(), "library.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	const password = "library password"
	const token = "active-session"
	if err := db.SaveSession(&models.Session{
		Token: SessionKey(password, token), ExpiresAt: time.Now().Add(time.Hour),
	}); err != nil {
		t.Fatal(err)
	}
	for _, test := range []struct {
		name, password, cookie, authHeader string
		want                               int
	}{
		{"open", "", "", "", 200},
		{"no session", password, "", "", 401},
		{"invalid session", password, "invalid", "", 401},
		{"cookie", password, token, "", 200},
		{"bearer", password, "", "Bearer " + token, 200},
		{"bearer lowercase", password, "", "bearer " + token, 200},
		{"non-bearer falls back to cookie", password, token, "Basic dXNlcjpwYXNz", 200},
		{"non-bearer without cookie", password, "", "Basic dXNlcjpwYXNz", 401},
		{"wrong password namespace", "changed", token, "", 401},
	} {
		t.Run(test.name, func(t *testing.T) {
			router := gin.New()
			router.GET("/", AuthRequired(db, test.password), func(c *gin.Context) {
				c.Status(http.StatusOK)
			})
			req := httptest.NewRequest(http.MethodGet, "/", nil)
			if test.cookie != "" {
				req.AddCookie(&http.Cookie{Name: SessionCookieName, Value: test.cookie})
			}
			if test.authHeader != "" {
				req.Header.Set("Authorization", test.authHeader)
			}
			result := httptest.NewRecorder()
			router.ServeHTTP(result, req)
			if result.Code != test.want {
				t.Fatalf("status = %d, want %d", result.Code, test.want)
			}
		})
	}
}

func TestRequestBodyLimitEdgeCases(t *testing.T) {
	gin.SetMode(gin.TestMode)
	router := gin.New()
	router.POST("/upload", RequestBodyLimit(16, "/upload"), func(c *gin.Context) {
		c.Status(http.StatusOK)
	})
	router.POST("/json", RequestBodyLimit(16, "/upload"), func(c *gin.Context) {
		c.Status(http.StatusOK)
	})

	req := httptest.NewRequest(http.MethodPost, "/upload", nil)
	req.Header.Set("Content-Type", "multipart/form-data; boundary=abc")
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("multipart upload route status = %d, want 200", rec.Code)
	}

	req = httptest.NewRequest(http.MethodPost, "/json", nil)
	req.Body = nil
	req.ContentLength = 64
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("nil body status = %d, want 200", rec.Code)
	}

	req = httptest.NewRequest(http.MethodPost, "/json", http.NoBody)
	req.ContentLength = 64
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized status = %d, want 413", rec.Code)
	}
}
