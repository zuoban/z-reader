package config

import (
	"fmt"
	"math"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"z-reader/backend/logger"
)

type Config struct {
	AccessPassword        string
	AppPort               string
	ImportDir             string
	ImportIntervalSeconds int
	UploadDir             string
	DBPath                string
	RenderCacheDir        string
	RenderCacheMaxBytes   int64
	MaxUploadBytes        int64
	MaxRequestBodyBytes   int64
	AllowedOrigins        []string
	TrustedProxies        []string
	TTSDisabled           bool
	MetricsEnabled        bool
	PprofEnabled          bool
	BackupDir             string
	BackupIntervalHours   int
	BackupRetentionDays   int
}

// getLocalIPs 获取本机所有非回环 IPv4 网卡地址（私网地址优先）
func getLocalIPs() []string {
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		return nil
	}

	var privateIPs []string
	var otherIPs []string
	for _, addr := range addrs {
		ipNet, ok := addr.(*net.IPNet)
		if !ok || ipNet.IP.IsLoopback() || ipNet.IP.To4() == nil {
			continue
		}
		if ipNet.IP.IsPrivate() {
			privateIPs = append(privateIPs, ipNet.IP.String())
		} else {
			otherIPs = append(otherIPs, ipNet.IP.String())
		}
	}

	return uniqueStrings(append(privateIPs, otherIPs...))
}

// getAllowedOrigins 获取允许的 CORS 来源
func getAllowedOrigins(appPort string) []string {
	if origins := os.Getenv("ALLOWED_ORIGINS"); origins != "" {
		return splitCSV(origins)
	}

	if strings.EqualFold(strings.TrimSpace(os.Getenv("GIN_MODE")), "release") {
		origins := []string{
			"http://localhost:" + appPort,
			"http://127.0.0.1:" + appPort,
		}
		for _, ip := range getLocalIPs() {
			parsed := net.ParseIP(ip)
			if parsed != nil && parsed.IsPrivate() {
				origins = append(origins, "http://"+ip+":"+appPort)
			}
		}
		return uniqueStrings(origins)
	}

	// 默认允许本地开发与所有局域网/VPN 网卡 IP 访问
	origins := []string{
		"http://localhost:3000",
		"http://localhost:" + appPort,
		"http://127.0.0.1:3000",
		"http://127.0.0.1:" + appPort,
	}
	for _, ip := range getLocalIPs() {
		origins = append(origins,
			"http://"+ip+":3000",
			"http://"+ip+":"+appPort,
		)
	}
	return uniqueStrings(origins)
}

func validateAllowedOrigins(origins []string) error {
	if len(origins) == 0 {
		return fmt.Errorf("ALLOWED_ORIGINS must contain at least one valid origin")
	}
	for _, origin := range origins {
		if origin == "*" {
			return fmt.Errorf("ALLOWED_ORIGINS cannot contain wildcard %q when credentials are enabled", origin)
		}
		parsed, err := url.Parse(origin)
		if err != nil {
			return fmt.Errorf("invalid ALLOWED_ORIGINS entry %q: %w", origin, err)
		}
		if parsed.Scheme != "http" && parsed.Scheme != "https" {
			return fmt.Errorf("invalid ALLOWED_ORIGINS entry %q: scheme must be http or https", origin)
		}
		if parsed.Opaque != "" || parsed.User != nil || parsed.Hostname() == "" {
			return fmt.Errorf("invalid ALLOWED_ORIGINS entry %q: must include a valid host", origin)
		}
		if parsed.Path != "" || parsed.RawQuery != "" || parsed.Fragment != "" ||
			strings.ContainsAny(origin, "?#") {
			return fmt.Errorf("invalid ALLOWED_ORIGINS entry %q: must not include path, query, or fragment", origin)
		}
	}
	return nil
}

func Load() (*Config, error) {
	appPort := getEnv("APP_PORT", "8080")
	allowedOrigins := getAllowedOrigins(appPort)
	if err := validateAllowedOrigins(allowedOrigins); err != nil {
		return nil, err
	}
	intervalHours := getEnvInt("BACKUP_INTERVAL_HOURS", 12)
	if int64(intervalHours) > math.MaxInt64/int64(time.Hour) {
		return nil, fmt.Errorf("BACKUP_INTERVAL_HOURS exceeds the supported duration")
	}
	importInterval, err := strconv.Atoi(strings.TrimSpace(getEnv("IMPORT_INTERVAL_SECONDS", "300")))
	if err != nil || importInterval < 1 || importInterval > 86400 {
		return nil, fmt.Errorf("IMPORT_INTERVAL_SECONDS must be between 1 and 86400")
	}
	dbPath := getEnv("DB_PATH", "./data.db")
	defaultRenderCacheDir := filepath.Join(filepath.Dir(dbPath), "render-cache")
	return &Config{
		AccessPassword:        os.Getenv("ACCESS_PASSWORD"),
		AppPort:               appPort,
		ImportDir:             strings.TrimSpace(os.Getenv("IMPORT_DIR")),
		ImportIntervalSeconds: importInterval,
		UploadDir:             getEnv("UPLOAD_DIR", "./uploads"),
		DBPath:                dbPath,
		RenderCacheDir:        getEnv("RENDER_CACHE_DIR", defaultRenderCacheDir),
		RenderCacheMaxBytes:   getEnvInt64("RENDER_CACHE_MAX_BYTES", 512*1024*1024),
		MaxUploadBytes:        getEnvInt64("MAX_UPLOAD_BYTES", 256*1024*1024),
		MaxRequestBodyBytes:   getEnvInt64("MAX_REQUEST_BODY_BYTES", 1024*1024),
		AllowedOrigins:        allowedOrigins,
		TrustedProxies:        getEnvSlice("TRUSTED_PROXIES", []string{"127.0.0.1", "::1"}),
		TTSDisabled:           !getEnvBool("TTS_ENABLED", true),
		MetricsEnabled:        getEnvBool("METRICS_ENABLED", false),
		PprofEnabled:          getEnvBool("PPROF_ENABLED", false),
		BackupDir:             getEnv("BACKUP_DIR", "./backups"),
		BackupIntervalHours:   intervalHours,
		BackupRetentionDays:   getEnvInt("BACKUP_RETENTION_DAYS", 7),
	}, nil
}

func getEnv(key, defaultValue string) string {
	if value := os.Getenv(key); value != "" {
		return value
	}
	return defaultValue
}

func getEnvSlice(key string, defaultValue []string) []string {
	if value := os.Getenv(key); value != "" {
		return splitCSV(value)
	}
	return defaultValue
}

func getEnvInt64(key string, defaultValue int64) int64 {
	value := strings.TrimSpace(os.Getenv(key))
	if value == "" {
		return defaultValue
	}

	parsed, err := strconv.ParseInt(value, 10, 64)
	if err != nil || parsed <= 0 {
		logger.Warn("Invalid positive integer environment variable; using default", "key", key, "value", value, "default", defaultValue)
		return defaultValue
	}

	return parsed
}

func getEnvBool(key string, defaultValue bool) bool {
	value := strings.TrimSpace(os.Getenv(key))
	if value == "" {
		return defaultValue
	}
	parsed, err := strconv.ParseBool(value)
	if err != nil {
		logger.Warn("Invalid boolean environment variable; using default", "key", key, "value", value, "default", defaultValue)
		return defaultValue
	}
	return parsed
}

func getEnvInt(key string, defaultValue int) int {
	value := strings.TrimSpace(os.Getenv(key))
	if value == "" {
		return defaultValue
	}
	parsed, err := strconv.Atoi(value)
	if err != nil || parsed < 0 {
		logger.Warn("Invalid non-negative integer environment variable; using default", "key", key, "value", value, "default", defaultValue)
		return defaultValue
	}
	return parsed
}

func splitCSV(s string) []string {
	var result []string
	for v := range strings.SplitSeq(s, ",") {
		trimmed := strings.TrimSpace(v)
		if trimmed != "" {
			result = append(result, trimmed)
		}
	}
	return uniqueStrings(result)
}

func uniqueStrings(values []string) []string {
	seen := make(map[string]struct{}, len(values))
	result := make([]string, 0, len(values))
	for _, value := range values {
		if _, ok := seen[value]; ok {
			continue
		}
		seen[value] = struct{}{}
		result = append(result, value)
	}
	return result
}
