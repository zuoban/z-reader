package handlers

import (
	"crypto/sha256"
	"crypto/subtle"
	"net/http"
	"net/netip"
	"strconv"
	"sync"
	"time"

	"github.com/gin-gonic/gin"
)

func opdsAuth(password string) gin.HandlerFunc {
	expected := sha256.Sum256([]byte(password))
	var failures opdsFailures
	return func(c *gin.Context) {
		c.Header("Cache-Control", "private, no-store")
		c.Writer.Header().Add("Vary", "Authorization")
		if password == "" {
			return
		}
		// Clients may send a request without credentials before every challenge.
		if c.GetHeader("Authorization") != "" {
			user, pass, ok := c.Request.BasicAuth()
			provided := sha256.Sum256([]byte(pass))
			valid := subtle.ConstantTimeCompare(provided[:], expected[:]) == 1 && ok && user == "reader"
			if wait := failures.check(c.ClientIP(), valid); wait > 0 {
				c.Header("Retry-After", strconv.Itoa(int((wait+time.Second-1)/time.Second)))
				c.AbortWithStatus(http.StatusTooManyRequests)
				return
			}
			if valid {
				return
			}
		}
		c.Header("WWW-Authenticate", `Basic realm="Z Reader", charset="UTF-8"`)
		c.AbortWithStatus(http.StatusUnauthorized)
	}
}

// The login limiter charges every request. OPDS clients authenticate each image
// and page, so charge only failures and hide even a correct guess during lockout.
// The global budget bounds the number of keys held in a window.
type opdsFailures struct {
	mu    sync.Mutex
	until time.Time
	total int
	byIP  map[netip.Addr]int
}

func (f *opdsFailures) check(ip string, valid bool) time.Duration {
	addr, _ := netip.ParseAddr(ip)
	addr = addr.Unmap()
	if addr.Is6() {
		addr = netip.PrefixFrom(addr, 64).Masked().Addr()
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	now := time.Now()
	if !now.Before(f.until) {
		if valid {
			return 0
		}
		f.until = now.Add(5 * time.Minute)
		f.total = 0
		f.byIP = make(map[netip.Addr]int)
	}
	if f.total >= 60 || f.byIP[addr] >= 5 {
		return f.until.Sub(now)
	}
	if !valid {
		f.total++
		f.byIP[addr]++
	}
	return 0
}
