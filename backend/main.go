package main

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/pprof"
	"net/netip"
	"os"
	"os/signal"
	"runtime/debug"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/gin-contrib/cors"
	"github.com/gin-gonic/gin"
	"github.com/joho/godotenv"

	"z-reader/backend/config"
	"z-reader/backend/handlers"
	"z-reader/backend/logger"
	"z-reader/backend/middleware"
	"z-reader/backend/response"
	"z-reader/backend/storage"
	"z-reader/backend/telemetry"
)

func main() {
	if len(os.Args) > 1 && (os.Args[1] == "backup-sync" || os.Args[1] == "restore-drill") {
		gin.SetMode(gin.ReleaseMode)
		if err := recoveryCommand(os.Args[1], os.Args[2:], os.Stdout); err != nil {
			logger.Error("Backup operation failed", "error", err)
			os.Exit(1)
		}
		return
	}
	godotenv.Load()
	godotenv.Load("../.env")

	logger.Init()
	configureMemoryLimit()
	cfg, err := config.Load()
	if err != nil {
		logger.Error("Failed to load config", "error", err)
		os.Exit(1)
	}

	var frontend gin.HandlerFunc
	var frontendRoot *os.Root
	if dir := os.Getenv("FRONTEND_DIR"); dir != "" {
		root, err := os.OpenRoot(dir)
		if err != nil {
			logger.Error("Failed to open frontend directory", "error", err)
			os.Exit(1)
		}
		frontendRoot = root
		frontend, err = handlers.Frontend(root.FS())
		if err != nil {
			_ = root.Close()
			logger.Error("Failed to configure frontend", "error", err)
			os.Exit(1)
		}
	}

	logger.Info("Server starting", "port", cfg.AppPort)
	telemetry.ConfigureBackupSchedule(time.Duration(cfg.BackupIntervalHours) * time.Hour)

	if err := os.MkdirAll(cfg.UploadDir, 0755); err != nil {
		if frontendRoot != nil {
			_ = frontendRoot.Close()
		}
		logger.Error("Failed to create upload directory", "error", err)
		os.Exit(1)
	}
	if cfg.RenderCacheDir != "" {
		if err := os.MkdirAll(cfg.RenderCacheDir, 0700); err != nil {
			if frontendRoot != nil {
				_ = frontendRoot.Close()
			}
			logger.Error("Failed to create render cache directory", "error", err)
			os.Exit(1)
		}
	}

	db, err := storage.Open(cfg.DBPath)
	if err != nil {
		if frontendRoot != nil {
			_ = frontendRoot.Close()
		}
		logger.Error("Failed to open database", "error", err)
		os.Exit(1)
	}

	booksHandler := handlers.NewBooksHandler(cfg, db)
	ttsHandler := handlers.NewTTSHandler()
	r, err := newRouter(cfg, db, booksHandler, ttsHandler)
	if err != nil {
		logger.Error("Failed to configure trusted proxies", "error", err)
		_ = booksHandler.Close(context.Background())
		_ = ttsHandler.Close(context.Background())
		_ = db.Close()
		if frontendRoot != nil {
			_ = frontendRoot.Close()
		}
		os.Exit(1)
	}
	if frontend != nil {
		r.NoRoute(frontend)
	}

	ctx, cancel := context.WithCancel(context.Background())
	var wg sync.WaitGroup

	wg.Add(1)
	go func() {
		defer wg.Done()
		startSessionCleaner(ctx, db)
	}()
	if cfg.BackupIntervalHours > 0 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			startBackupWorker(ctx, db, cfg)
		}()
	}

	if cfg.ImportDir != "" {
		wg.Go(func() {
			booksHandler.WatchImports(ctx)
		})
	}

	protocols := new(http.Protocols)
	protocols.SetHTTP1(true)
	protocols.SetUnencryptedHTTP2(true)
	server := &http.Server{
		Addr:              net.JoinHostPort(os.Getenv("APP_HOST"), cfg.AppPort),
		Handler:           r,
		Protocols:         protocols,
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      60 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	quit := make(chan os.Signal, 1)
	signal.Notify(quit, syscall.SIGINT, syscall.SIGTERM)

	serverErr := make(chan error, 1)
	go func() {
		serverErr <- server.ListenAndServe()
	}()

	exitCode := 0
	select {
	case err := <-serverErr:
		if err != nil && !errors.Is(err, http.ErrServerClosed) {
			logger.Error("Server error", "error", err)
			exitCode = 1
		}
	case sig := <-quit:
		logger.Info("Received signal", "signal", sig)
	}

	cancel()
	shutdownCtx, shutdownCancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer shutdownCancel()
	if err := server.Shutdown(shutdownCtx); err != nil && !errors.Is(err, http.ErrServerClosed) {
		logger.Error("Failed to shut down server gracefully", "error", err)
		if closeErr := server.Close(); closeErr != nil && !errors.Is(closeErr, http.ErrServerClosed) {
			logger.Error("Failed to force close server", "error", closeErr)
		}
	}
	// Imports can enqueue book previews until their last scan has stopped.
	wgDone := make(chan struct{})
	go func() {
		wg.Wait()
		close(wgDone)
	}()
	workersDrained := true
	select {
	case <-wgDone:
	case <-time.After(5 * time.Second):
		workersDrained = false
		logger.Warn("Timed out waiting for background workers")
	}
	booksCloseCtx, booksCloseCancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer booksCloseCancel()
	booksClosed := true
	if err := booksHandler.Close(booksCloseCtx); err != nil {
		booksClosed = false
		logger.Warn("Timed out waiting for background book workers", "error", err)
	}
	ttsCloseCtx, ttsCloseCancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer ttsCloseCancel()
	if err := ttsHandler.Close(ttsCloseCtx); err != nil {
		logger.Warn("Timed out waiting for TTS disk cache writes", "error", err)
	}
	if workersDrained && booksClosed {
		if err := db.Close(); err != nil {
			logger.Error("Failed to close database", "error", err)
		}
	}
	if frontendRoot != nil {
		_ = frontendRoot.Close()
	}
	logger.Info("Server stopped")
	if exitCode != 0 {
		os.Exit(exitCode)
	}
}

func parseTrustedProxyPrefixes(proxies []string) []netip.Prefix {
	prefixes := make([]netip.Prefix, 0, len(proxies))
	for _, entry := range proxies {
		trimmed := strings.TrimSpace(entry)
		if trimmed == "" {
			continue
		}
		if prefix, err := netip.ParsePrefix(trimmed); err == nil {
			prefixes = append(prefixes, prefix)
			continue
		}
		if addr, err := netip.ParseAddr(trimmed); err == nil {
			addr = addr.Unmap()
			prefixes = append(prefixes, netip.PrefixFrom(addr, addr.BitLen()))
		}
	}
	return prefixes
}

func isTrustedProxyPeer(remoteAddr string, prefixes []netip.Prefix) bool {
	if len(prefixes) == 0 || remoteAddr == "" {
		return false
	}
	host := remoteAddr
	if parsedHost, _, err := net.SplitHostPort(remoteAddr); err == nil {
		host = parsedHost
	}
	addr, err := netip.ParseAddr(strings.Trim(host, "[]"))
	if err != nil {
		return false
	}
	addr = addr.Unmap()
	for _, prefix := range prefixes {
		if prefix.Contains(addr) {
			return true
		}
	}
	return false
}

func lastForwardedValue(header string) string {
	if idx := strings.LastIndexByte(header, ','); idx >= 0 {
		header = header[idx+1:]
	}
	return strings.TrimSpace(header)
}

func canonicalForwardedOrigin(proto, host string) string {
	proto = strings.ToLower(strings.TrimSpace(proto))
	if proto != "http" && proto != "https" {
		return ""
	}
	host = strings.TrimSpace(host)
	if host == "" {
		return ""
	}
	if h, p, err := net.SplitHostPort(host); err == nil {
		if (proto == "http" && p == "80") || (proto == "https" && p == "443") {
			host = h
			if strings.Contains(host, ":") {
				host = "[" + host + "]"
			}
		}
	}
	return proto + "://" + host
}

func buildOriginAllowFunc(allowedOrigins []string, trustedProxies []string) func(*gin.Context, string) bool {
	allowedSet := make(map[string]struct{}, len(allowedOrigins))
	for _, origin := range allowedOrigins {
		allowedSet[strings.ToLower(strings.TrimSpace(origin))] = struct{}{}
	}
	trustedPrefixes := parseTrustedProxyPrefixes(trustedProxies)

	return func(c *gin.Context, origin string) bool {
		normalized := strings.ToLower(strings.TrimSpace(origin))
		if normalized == "" {
			return false
		}
		if _, ok := allowedSet[normalized]; ok {
			return true
		}
		if !isTrustedProxyPeer(c.Request.RemoteAddr, trustedPrefixes) {
			return false
		}
		forwardedHost := lastForwardedValue(c.GetHeader("X-Forwarded-Host"))
		if forwardedHost == "" {
			// Proxies that preserve Host can forward just the original scheme.
			forwardedHost = c.Request.Host
		}
		forwardedProto := lastForwardedValue(c.GetHeader("X-Forwarded-Proto"))
		if forwardedProto == "" {
			if c.Request.TLS != nil {
				forwardedProto = "https"
			} else {
				forwardedProto = "http"
			}
		}
		expected := canonicalForwardedOrigin(forwardedProto, forwardedHost)
		return expected != "" && strings.EqualFold(normalized, expected)
	}
}

func newRouter(cfg *config.Config, db *storage.DB, booksHandler *handlers.BooksHandler, ttsHandler *handlers.TTSHandler) (*gin.Engine, error) {
	r := gin.New()
	r.Use(
		middleware.RequestID(),
		middleware.RequestLogger(),
	)
	if cfg.MetricsEnabled {
		r.Use(middleware.HTTPMetrics())
	}
	r.Use(
		gin.CustomRecoveryWithWriter(nil, func(c *gin.Context, _ any) {
			route := c.FullPath()
			if route == "" {
				route = "unmatched"
			}
			logger.Error("Request panic", "request_id", logger.RequestID(c.Request.Context()),
				"route", route, "stack", string(debug.Stack()))
			response.InternalError(c, "服务器内部错误")
		}),
		middleware.SecurityHeaders(),
		middleware.Gzip(),
		cors.New(cors.Config{
			AllowOriginWithContextFunc: buildOriginAllowFunc(cfg.AllowedOrigins, cfg.TrustedProxies),
			AllowMethods:               []string{"GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"},
			AllowHeaders:               []string{"Authorization", "Content-Type"},
			ExposeHeaders:              []string{"X-Request-ID"},
			AllowCredentials:           true,
			MaxAge:                     12 * time.Hour,
		}),
		middleware.RequestBodyLimit(cfg.MaxRequestBodyBytes, "/api/books", "/api/books/:id/cover"),
	)
	if err := r.SetTrustedProxies(cfg.TrustedProxies); err != nil {
		return nil, err
	}

	authHandler := handlers.NewAuthHandler(cfg, db)
	progressHandler := handlers.NewProgressHandler(db)
	bookmarksHandler := handlers.NewBookmarksHandler(db)
	clientErrorHandler := handlers.NewClientErrorHandler()

	r.POST(
		"/api/login",
		middleware.RateLimit(middleware.NewRateLimiter(5, 5*time.Minute)),
		middleware.RateLimitGlobal(middleware.NewRateLimiter(60, 5*time.Minute)),
		authHandler.Login,
	)
	r.POST("/api/logout", middleware.RateLimit(middleware.NewRateLimiter(30, 5*time.Minute)), authHandler.Logout)
	r.GET("/healthz", handlers.Health)
	r.HEAD("/healthz", handlers.Health)
	readyHandler := handlers.Ready(db, cfg.UploadDir)
	r.GET("/readyz", readyHandler)
	r.HEAD("/readyz", readyHandler)
	if cfg.MetricsEnabled {
		r.GET("/metrics", middleware.MetricsHandler(booksHandler.TaskBacklog))
	}
	if cfg.PprofEnabled {
		registerPprofRoutes(r)
	}

	trusted := parseTrustedProxyPrefixes(cfg.TrustedProxies)
	handlers.RegisterOPDS(r, booksHandler, func(req *http.Request) bool {
		return req.TLS != nil || (isTrustedProxyPeer(req.RemoteAddr, trusted) &&
			strings.EqualFold(lastForwardedValue(req.Header.Get("X-Forwarded-Proto")), "https"))
	})

	api := r.Group("/api")
	api.Use(middleware.AuthRequired(db, cfg.AccessPassword))
	{
		api.GET("/auth/verify", authHandler.Verify)
		if cfg.MetricsEnabled {
			api.POST("/client-metrics", middleware.RateLimit(middleware.NewRateLimiter(60, time.Minute)), handlers.ReportClientMetric)
		}
		api.POST("/client-errors", middleware.RateLimit(middleware.NewRateLimiter(30, time.Minute)), clientErrorHandler.Report)

		api.GET("/books", booksHandler.List)
		api.GET("/books/summary", booksHandler.Summary)
		api.GET("/books/search", booksHandler.Search)
		api.GET("/books/content-search", booksHandler.SearchLibraryContent)
		api.GET("/books/status", booksHandler.Status)
		api.PATCH("/books/categories", booksHandler.RenameCategory)
		api.GET("/books/:id", booksHandler.Get)
		api.POST("/books", middleware.RateLimit(middleware.NewRateLimiter(60, 5*time.Minute)), booksHandler.Upload)
		api.POST("/books/batch/delete", booksHandler.BatchDelete)
		api.POST("/books/batch/category", booksHandler.BatchUpdateCategory)
		api.POST("/books/batch/reparse", middleware.RateLimit(middleware.NewRateLimiter(30, 5*time.Minute)), booksHandler.BatchReparseMetadata)
		api.GET("/books/batch/reparse", booksHandler.GetBatchReparse)
		api.GET("/books/batch/reparse/:jobID", booksHandler.GetBatchReparse)
		api.POST("/books/batch/reparse/:jobID/cancel", middleware.RateLimit(middleware.NewRateLimiter(30, 5*time.Minute)), booksHandler.CancelBatchReparse)
		api.PATCH("/books/:id", booksHandler.Update)
		api.DELETE("/books/:id/category", booksHandler.RemoveCategory)
		api.POST("/books/:id/cover", middleware.RateLimit(middleware.NewRateLimiter(30, 5*time.Minute)), booksHandler.UploadCover)
		api.DELETE("/books/:id/cover", booksHandler.DeleteCover)
		api.POST("/books/:id/reparse", middleware.RateLimit(middleware.NewRateLimiter(60, 5*time.Minute)), booksHandler.ReparseMetadata)
		api.DELETE("/books/:id", booksHandler.Delete)
		api.GET("/books/:id/file", booksHandler.GetFile)
		api.GET("/books/:id/manifest", booksHandler.GetManifest)
		api.GET("/books/:id/sections/:index", booksHandler.GetSection)
		api.GET("/books/:id/resources/*filepath", booksHandler.GetResource)
		api.GET("/books/:id/pages/:page/image", booksHandler.GetPDFPageImage)
		api.GET("/books/:id/pages/:page/text", booksHandler.GetPDFPageText)
		api.GET("/books/:id/content-search", booksHandler.SearchBookContent)
		api.GET("/books/:id/cover", booksHandler.GetCover)
		api.GET("/books/:id/bookmarks", bookmarksHandler.List)
		api.POST("/books/:id/bookmarks", bookmarksHandler.Create)
		api.PATCH("/books/:id/bookmarks/:bookmarkID", bookmarksHandler.Update)
		api.DELETE("/books/:id/bookmarks/:bookmarkID", bookmarksHandler.Delete)

		api.GET("/progress", progressHandler.List)
		api.GET("/progress/:id", progressHandler.Get)
		api.POST("/progress/:id", progressHandler.Save)
		handlers.RegisterReadingStats(api, db)

		api.DELETE("/library/tts-cache", middleware.RateLimit(middleware.NewRateLimiter(5, time.Minute)), ttsHandler.ClearCache)
		if !cfg.TTSDisabled {
			ttsIPLimiter := middleware.NewRateLimiter(30, time.Minute)
			ttsHandler.SetSynthesisRateLimiter(ttsIPLimiter.AllowWithRetryAfter)
			api.GET("/tts", ttsHandler.TTS)
			api.POST("/ssml", ttsHandler.SSML)
			api.GET("/tts/boundaries", ttsHandler.Boundaries)
			api.POST("/tts/warmup", middleware.RateLimit(middleware.NewRateLimiter(10, time.Minute)), ttsHandler.Warmup)
			api.GET("/voices", ttsHandler.VoiceList)
		}
	}

	return r, nil
}

func startSessionCleaner(ctx context.Context, db *storage.DB) {
	ticker := time.NewTicker(1 * time.Hour)
	defer ticker.Stop()

	if err := db.CleanExpiredSessions(); err != nil {
		logger.Error("Failed to clean expired sessions", "error", err)
	}
	logger.Info("Session cleaner started")

	for {
		select {
		case <-ctx.Done():
			logger.Info("Session cleaner stopped")
			return
		case <-ticker.C:
			if err := db.CleanExpiredSessions(); err != nil {
				logger.Error("Failed to clean expired sessions", "error", err)
			}
		}
	}
}

// registerPprofRoutes adds the standard Go pprof handlers. Callers must keep
// the routes on a trusted network; they intentionally have no application auth
// so Go tooling can retrieve profiles directly.
func registerPprofRoutes(router *gin.Engine) {
	router.GET("/debug/pprof/", gin.WrapF(pprof.Index))
	router.GET("/debug/pprof/:profile", func(c *gin.Context) {
		switch c.Param("profile") {
		case "cmdline":
			pprof.Cmdline(c.Writer, c.Request)
		case "profile":
			pprof.Profile(c.Writer, c.Request)
		case "symbol":
			pprof.Symbol(c.Writer, c.Request)
		case "trace":
			pprof.Trace(c.Writer, c.Request)
		default:
			pprof.Handler(c.Param("profile")).ServeHTTP(c.Writer, c.Request)
		}
	})
	router.POST("/debug/pprof/symbol", gin.WrapF(pprof.Symbol))
}
