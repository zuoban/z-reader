package handlers

import (
	"crypto/tls"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"go.etcd.io/bbolt"

	"z-reader/backend/config"
	"z-reader/backend/middleware"
	"z-reader/backend/models"
)

func TestPersonalLibraryAccess(t *testing.T) {
	db := openHandlerTestDB(t)
	makeRouter := func(password string) *gin.Engine {
		router := gin.New()
		handler := NewAuthHandler(&config.Config{AccessPassword: password}, db)
		router.POST("/login", handler.Login)
		router.POST("/logout", handler.Logout)
		router.GET("/verify", middleware.AuthRequired(db, password), handler.Verify)
		return router
	}
	request := func(router *gin.Engine, method, path, body string, cookie *http.Cookie, status int) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		if cookie != nil {
			req.AddCookie(cookie)
		}
		result := httptest.NewRecorder()
		router.ServeHTTP(result, req)
		if result.Code != status {
			t.Fatalf("%s %s returned %d: %s", method, path, result.Code, result.Body)
		}
		return result
	}

	open := makeRouter("")
	if result := request(open, "GET", "/verify", "", nil, 200); !strings.Contains(result.Body.String(), `"password_required":false`) {
		t.Fatal("expected open access")
	}
	if result := request(open, "POST", "/login", "", nil, 200); len(result.Result().Cookies()) != 0 {
		t.Fatal("open access should not create sessions")
	}

	protected := makeRouter("test access")
	request(protected, "GET", "/verify", "", nil, 401)
	request(protected, "POST", "/login", `{"password":"wrong"}`, nil, 401)
	request(protected, "POST", "/login", `{}`, nil, 400)
	result := request(protected, "POST", "/login", `{"password":"test access"}`, nil, 200)
	cookies := result.Result().Cookies()
	if len(cookies) != 1 || !cookies[0].HttpOnly || cookies[0].Name != middleware.SessionCookieName {
		t.Fatal("expected one HttpOnly access cookie")
	}
	cookie := cookies[0]
	request(protected, "GET", "/verify", "", cookie, 200)
	request(makeRouter("test access"), "GET", "/verify", "", cookie, 200)
	request(makeRouter("changed"), "GET", "/verify", "", cookie, 401)
	request(protected, "POST", "/logout", "", cookie, 200)
	request(protected, "GET", "/verify", "", cookie, 401)

	for _, session := range []models.Session{
		{Token: cookie.Value, ExpiresAt: time.Now().Add(time.Hour)},
		{Token: middleware.SessionKey("test access", cookie.Value), ExpiresAt: time.Now().Add(-time.Hour)},
	} {
		if err := db.SaveSession(&session); err != nil {
			t.Fatal(err)
		}
		request(protected, "GET", "/verify", "", cookie, 401)
	}
}

func TestLogoutRevokesCookieAndBearerSessions(t *testing.T) {
	const password = "library password"
	db := openHandlerTestDB(t)
	handler := NewAuthHandler(&config.Config{AccessPassword: password}, db)
	router := gin.New()
	router.POST("/login", handler.Login)
	router.POST("/logout", handler.Logout)
	router.GET("/verify", middleware.AuthRequired(db, password), handler.Verify)

	login := func() *http.Cookie {
		t.Helper()
		req := httptest.NewRequest(http.MethodPost, "/login", strings.NewReader(`{"password":"library password"}`))
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		cookies := rec.Result().Cookies()
		if rec.Code != http.StatusOK || len(cookies) != 1 {
			t.Fatalf("login returned %d with %d cookies", rec.Code, len(cookies))
		}
		return cookies[0]
	}
	cookie, bearer, other := login(), login(), login()

	logout := func() {
		t.Helper()
		req := httptest.NewRequest(http.MethodPost, "/logout", nil)
		req.AddCookie(cookie)
		req.Header.Set("Authorization", "Bearer "+bearer.Value)
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		cookies := rec.Result().Cookies()
		if rec.Code != http.StatusOK || len(cookies) != 1 || cookies[0].MaxAge >= 0 {
			t.Fatalf("logout returned %d, expected an expired session cookie", rec.Code)
		}
		if rec.Header().Get("Cache-Control") != "no-store" {
			t.Fatal("logout response must not be stored")
		}
	}
	logout()
	logout()

	for _, tc := range []struct {
		name string
		add  func(*http.Request)
		want int
	}{
		{"cookie", func(req *http.Request) { req.AddCookie(cookie) }, http.StatusUnauthorized},
		{"bearer", func(req *http.Request) {
			req.Header.Set("Authorization", "Bearer "+bearer.Value)
		}, http.StatusUnauthorized},
		{"other device", func(req *http.Request) { req.AddCookie(other) }, http.StatusOK},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, "/verify", nil)
			tc.add(req)
			rec := httptest.NewRecorder()
			router.ServeHTTP(rec, req)
			if rec.Code != tc.want {
				t.Fatalf("verify returned %d, want %d", rec.Code, tc.want)
			}
		})
	}
}

func TestAccessCookieAlwaysSecure(t *testing.T) {
	gin.SetMode(gin.TestMode)
	db := openHandlerTestDB(t)
	handler := NewAuthHandler(&config.Config{
		AccessPassword: "secret",
		TrustedProxies: []string{"127.0.0.1"},
	}, db)
	router := gin.New()
	router.POST("/login", handler.Login)
	router.POST("/logout", handler.Logout)

	for _, tc := range []struct {
		name, remote, proto string
		tls                 bool
	}{
		{"direct HTTP", "192.0.2.1:1234", "", false},
		{"direct TLS", "192.0.2.1:1234", "", true},
		{"spoofed HTTPS", "192.0.2.1:1234", "https", false},
		{"proxy HTTPS", "127.0.0.1:1234", "https", false},
		{"proxy downgrade", "127.0.0.1:1234", "https, http", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var session *http.Cookie
			for _, path := range []string{"/login", "/logout"} {
				req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(`{"password":"secret"}`))
				req.RemoteAddr = tc.remote
				req.Header.Set("X-Forwarded-Proto", tc.proto)
				if tc.tls {
					req.TLS = &tls.ConnectionState{}
				}
				if session != nil {
					req.AddCookie(session)
				}
				rec := httptest.NewRecorder()
				router.ServeHTTP(rec, req)
				cookies := rec.Result().Cookies()
				if rec.Code != http.StatusOK || len(cookies) != 1 {
					t.Fatalf("%s returned %d with %d cookies", path, rec.Code, len(cookies))
				}
				session = cookies[0]
				if !session.Secure || !session.HttpOnly || session.SameSite != http.SameSiteLaxMode {
					t.Errorf("%s must set Secure, HttpOnly and SameSite=Lax", path)
				}
			}
		})
	}
}

func TestAuthLogoutSkipsWriteTxForUnknownTokens(t *testing.T) {
	gin.SetMode(gin.TestMode)
	const password = "library-password"
	db := openHandlerTestDB(t)
	handler := NewAuthHandler(&config.Config{AccessPassword: password}, db)
	router := gin.New()
	router.POST("/login", handler.Login)
	router.POST("/logout", handler.Logout)
	router.GET("/verify", middleware.AuthRequired(db, password), handler.Verify)

	sessionTxID := func() int {
		t.Helper()
		var id int
		if err := db.SessionDB().View(func(tx *bbolt.Tx) error {
			id = tx.ID()
			return nil
		}); err != nil {
			t.Fatalf("read session db txid: %v", err)
		}
		return id
	}

	// Create one active session so we can confirm unknown logouts don't touch it or trigger writes.
	loginReq := httptest.NewRequest(http.MethodPost, "/login", strings.NewReader(`{"password":"library-password"}`))
	loginRec := httptest.NewRecorder()
	router.ServeHTTP(loginRec, loginReq)
	if loginRec.Code != http.StatusOK || len(loginRec.Result().Cookies()) != 1 {
		t.Fatalf("login failed: status=%d cookies=%d", loginRec.Code, len(loginRec.Result().Cookies()))
	}
	activeCookie := loginRec.Result().Cookies()[0]

	txBeforeUnknown := sessionTxID()

	// Unauthenticated logout with random cookie & bearer must succeed, clear cookie, and skip bbolt write tx.
	unknownReq := httptest.NewRequest(http.MethodPost, "/logout", nil)
	unknownReq.AddCookie(&http.Cookie{Name: middleware.SessionCookieName, Value: "random-unknown-cookie"})
	unknownReq.Header.Set("Authorization", "Bearer random-unknown-bearer")
	unknownRec := httptest.NewRecorder()
	router.ServeHTTP(unknownRec, unknownReq)

	if unknownRec.Code != http.StatusOK {
		t.Fatalf("unknown logout status = %d, want 200: %s", unknownRec.Code, unknownRec.Body.String())
	}
	if unknownRec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("expected Cache-Control: no-store, got %q", unknownRec.Header().Get("Cache-Control"))
	}
	unknownCookies := unknownRec.Result().Cookies()
	if len(unknownCookies) != 1 || unknownCookies[0].Name != middleware.SessionCookieName || unknownCookies[0].MaxAge >= 0 {
		t.Fatalf("expected expired session cookie on unknown logout, got %+v", unknownCookies)
	}
	if txAfterUnknown := sessionTxID(); txAfterUnknown != txBeforeUnknown {
		t.Fatalf("session db write txid advanced from %d to %d on unknown logout", txBeforeUnknown, txAfterUnknown)
	}

	// Active session must still verify, then be revoked when logged out.
	verifyReq := httptest.NewRequest(http.MethodGet, "/verify", nil)
	verifyReq.AddCookie(activeCookie)
	verifyRec := httptest.NewRecorder()
	router.ServeHTTP(verifyRec, verifyReq)
	if verifyRec.Code != http.StatusOK {
		t.Fatalf("active session verify status = %d, want 200", verifyRec.Code)
	}

	revokeReq := httptest.NewRequest(http.MethodPost, "/logout", nil)
	revokeReq.AddCookie(activeCookie)
	revokeRec := httptest.NewRecorder()
	router.ServeHTTP(revokeRec, revokeReq)
	if revokeRec.Code != http.StatusOK {
		t.Fatalf("active logout status = %d, want 200", revokeRec.Code)
	}
	if txAfterRevoke := sessionTxID(); txAfterRevoke <= txBeforeUnknown {
		t.Fatalf("expected session db write txid to advance when revoking active session: before=%d after=%d", txBeforeUnknown, txAfterRevoke)
	}

	verifyAfterReq := httptest.NewRequest(http.MethodGet, "/verify", nil)
	verifyAfterReq.AddCookie(activeCookie)
	verifyAfterRec := httptest.NewRecorder()
	router.ServeHTTP(verifyAfterRec, verifyAfterReq)
	if verifyAfterRec.Code != http.StatusUnauthorized {
		t.Fatalf("revoked session verify status = %d, want 401", verifyAfterRec.Code)
	}
}
