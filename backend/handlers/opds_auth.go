package handlers

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"net/http"
	"net/netip"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gin-gonic/gin"
)

func opdsAuth(password string) gin.HandlerFunc {
	// OPDS authenticates every cover and page. Compare fixed-size tags with a
	// per-router random key that lives only in memory.
	enabled := password != ""
	var key [32]byte
	rand.Read(key[:])
	tag := func(value string) []byte {
		mac := hmac.New(sha256.New, key[:])
		mac.Write([]byte(value))
		return mac.Sum(nil)
	}
	expected := tag(password)
	var failures opdsFailures
	return func(c *gin.Context) {
		c.Header("Cache-Control", "private, no-store")
		c.Writer.Header().Add("Vary", "Authorization")
		if !enabled {
			return
		}
		// Clients may send a request without credentials before every challenge.
		if c.GetHeader("Authorization") != "" {
			user, pass, ok := c.Request.BasicAuth()
			valid := hmac.Equal(tag(pass), expected) && ok && user == "reader"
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
	activeUntil atomic.Int64 // UnixNano of active failure window; 0 or expired => lock-free fast path
	mu          sync.Mutex
	until       time.Time
	total       int
	byIP        map[netip.Addr]int
}

func (f *opdsFailures) check(ip string, valid bool) time.Duration {
	now := time.Now()
	if valid {
		untilNano := f.activeUntil.Load()
		if untilNano == 0 || now.UnixNano() >= untilNano {
			return 0
		}
	}
	addr, _ := netip.ParseAddr(ip)
	addr = addr.Unmap()
	if addr.Is6() {
		addr = netip.PrefixFrom(addr, 64).Masked().Addr()
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if !now.Before(f.until) {
		if valid {
			return 0
		}
		f.until = now.Add(5 * time.Minute)
		f.activeUntil.Store(f.until.UnixNano())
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
