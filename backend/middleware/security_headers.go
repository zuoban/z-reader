package middleware

import "github.com/gin-gonic/gin"

const defaultContentSecurityPolicy = "default-src 'self'; " +
	"script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' blob:; " +
	"style-src 'self' 'unsafe-inline' blob:; " +
	"img-src 'self' blob: data:; font-src 'self' blob: data:; " +
	"media-src 'self' blob: data:; connect-src 'self' blob: data:; " +
	"frame-src 'self' blob:; worker-src 'self' blob:; " +
	"form-action 'self'; base-uri 'self'; frame-ancestors 'none'; object-src 'none'"

// SecurityHeaders sets default HTTP security headers before downstream
// handlers run so route handlers can override them when needed.
func SecurityHeaders() gin.HandlerFunc {
	return func(c *gin.Context) {
		headers := c.Writer.Header()
		if headers.Get("X-Content-Type-Options") == "" {
			headers.Set("X-Content-Type-Options", "nosniff")
		}
		if headers.Get("X-Frame-Options") == "" {
			headers.Set("X-Frame-Options", "DENY")
		}
		if headers.Get("Referrer-Policy") == "" {
			headers.Set("Referrer-Policy", "strict-origin-when-cross-origin")
		}
		if headers.Get("Content-Security-Policy") == "" {
			headers.Set("Content-Security-Policy", defaultContentSecurityPolicy)
		}
		if headers.Get("Permissions-Policy") == "" {
			headers.Set("Permissions-Policy", "camera=(), geolocation=(), microphone=()")
		}
		c.Next()
	}
}
