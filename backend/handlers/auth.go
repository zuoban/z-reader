package handlers

import (
	"crypto/rand"
	"crypto/subtle"
	"net/http"
	"sync"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"golang.org/x/crypto/argon2"

	"z-reader/backend/config"
	"z-reader/backend/middleware"
	"z-reader/backend/models"
	"z-reader/backend/response"
	"z-reader/backend/services"
	"z-reader/backend/storage"
	"z-reader/backend/telemetry"
)

type AuthHandler struct {
	db             *storage.DB
	password       string
	salt           [16]byte
	verifier       []byte
	hashMu         sync.Mutex
	metricsEnabled bool
	ttsProvider    string
}

func NewAuthHandler(cfg *config.Config, db *storage.DB) *AuthHandler {
	h := &AuthHandler{db: db, password: cfg.AccessPassword, metricsEnabled: cfg.MetricsEnabled}
	h.ttsProvider = "disabled"
	if !cfg.TTSDisabled {
		h.ttsProvider = services.TTSProviderKind()
	}
	if h.password != "" {
		rand.Read(h.salt[:])
		h.verifier = h.hashPassword(h.password)
	}
	return h
}

func (h *AuthHandler) hashPassword(password string) []byte {
	// Bound Argon2id memory to one 19 MiB workspace per library during login bursts.
	h.hashMu.Lock()
	defer h.hashMu.Unlock()
	return argon2.IDKey([]byte(password), h.salt[:], 2, 19*1024, 1, 32)
}

const sessionDuration = 7 * 24 * time.Hour

func (h *AuthHandler) Login(c *gin.Context) {
	if h.password == "" {
		h.Verify(c)
		return
	}
	var req struct {
		Password string `json:"password" binding:"required"`
	}
	if !bindJSON(c, &req, "请输入访问密码") {
		return
	}
	if subtle.ConstantTimeCompare(h.verifier, h.hashPassword(req.Password)) != 1 {
		response.Unauthorized(c, "访问密码错误")
		return
	}
	token := uuid.NewString()
	now := time.Now()
	if err := h.db.SaveSession(&models.Session{
		Token:     middleware.SessionKey(h.password, token),
		CreatedAt: now,
		ExpiresAt: now.Add(sessionDuration),
	}); err != nil {
		response.InternalError(c, "保存访问状态失败")
		return
	}
	setAccessCookie(c, token, int(sessionDuration.Seconds()))
	h.Verify(c)
}

func (h *AuthHandler) Logout(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	token := middleware.SessionToken(c)
	cookie, _ := c.Cookie(middleware.SessionCookieName)
	var candidates []string
	if token != "" {
		candidates = append(candidates, middleware.SessionKey(h.password, token))
	}
	if cookie != "" && cookie != token {
		candidates = append(candidates, middleware.SessionKey(h.password, cookie))
	}
	var keys []string
	for _, key := range candidates {
		session, err := h.db.GetSession(key)
		if err != nil {
			response.InternalError(c, "退出失败")
			return
		}
		if session != nil {
			keys = append(keys, key)
		}
	}
	if len(keys) > 0 {
		if err := h.db.DeleteSessions(keys...); err != nil {
			response.InternalError(c, "退出失败")
			return
		}
	}
	setAccessCookie(c, "", -1)
	response.Success(c, "已退出")
}

func (h *AuthHandler) Verify(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	if h.metricsEnabled {
		c.Header("X-Reader-Metrics", "1")
	}
	c.JSON(http.StatusOK, gin.H{
		"valid": true, "password_required": h.password != "",
		"tts_provider": h.ttsProvider, "backup": telemetry.CurrentBackupStatus(),
	})
}

func setAccessCookie(c *gin.Context, token string, maxAge int) {
	c.SetSameSite(http.SameSiteLaxMode)
	c.SetCookie(middleware.SessionCookieName, token, maxAge, "/", "", true, true)
}
