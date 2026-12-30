package storage

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"sync"
	"time"

	"go.etcd.io/bbolt"

	"z-reader/backend/models"
)

// SessionsBucket 是存储 session 的 bbolt bucket 名称
var SessionsBucket = []byte("sessions")

const (
	maxSessionCacheEntries    = 256
	maxSessionNegCacheEntries = 128
	sessionNegCacheTTL        = 5 * time.Second
)

// SessionDB 封装独立的 bbolt 实例，仅存储 session 数据。
// 与主 DB（图书、进度等）分离后，session 验证不再与业务数据争抢 bbolt 全局写锁。
type SessionDB struct {
	*bbolt.DB
	cacheMu             sync.RWMutex
	cache               map[string]models.Session
	negCache            map[string]time.Time
	cacheEpoch          uint64
	beforeCacheFillHook func()
}

// OpenSession 打开或创建独立的 session 数据库文件。
func OpenSession(path string) (*SessionDB, error) {
	db, err := bbolt.Open(path, 0600, &bbolt.Options{
		Timeout:        1 * time.Second,
		FreelistType:   bbolt.FreelistMapType,
		NoFreelistSync: true,
	})
	if err != nil {
		return nil, err
	}

	sdb := &SessionDB{
		DB:       db,
		cache:    make(map[string]models.Session),
		negCache: make(map[string]time.Time),
	}
	if err := sdb.init(); err != nil {
		db.Close()
		return nil, err
	}

	return sdb, nil
}

func (sdb *SessionDB) init() error {
	return sdb.Update(func(tx *bbolt.Tx) error {
		_, err := tx.CreateBucketIfNotExists(SessionsBucket)
		return err
	})
}

// BackupTo writes a consistent snapshot of the independent session database.
func (sdb *SessionDB) BackupTo(path string) error {
	return sdb.BackupToContext(context.Background(), path)
}

// BackupToContext writes a consistent snapshot of the session database,
// aborting writes if ctx is canceled. File fsync runs outside the read tx.
func (sdb *SessionDB) BackupToContext(ctx context.Context, path string) error {
	if ctx == nil {
		ctx = context.Background()
	}
	return backupBboltToFileContext(ctx, sdb.DB, path, 0600)
}

func hashToken(token string) string {
	h := sha256.Sum256([]byte(token))
	return hex.EncodeToString(h[:])
}

func (sdb *SessionDB) cachePutLocked(hashed string, session models.Session, now time.Time) {
	if sdb.cache == nil {
		sdb.cache = make(map[string]models.Session)
	}
	delete(sdb.negCache, hashed)
	if now.After(session.ExpiresAt) {
		delete(sdb.cache, hashed)
		return
	}
	if _, exists := sdb.cache[hashed]; !exists && len(sdb.cache) >= maxSessionCacheEntries {
		for key, entry := range sdb.cache {
			if now.After(entry.ExpiresAt) {
				delete(sdb.cache, key)
			}
		}
		if len(sdb.cache) >= maxSessionCacheEntries {
			var oldestKey string
			var oldestExpiry time.Time
			for key, entry := range sdb.cache {
				if oldestKey == "" || entry.ExpiresAt.Before(oldestExpiry) {
					oldestKey = key
					oldestExpiry = entry.ExpiresAt
				}
			}
			if oldestKey != "" {
				delete(sdb.cache, oldestKey)
			}
		}
	}
	sdb.cache[hashed] = session
}

func (sdb *SessionDB) negCachePutLocked(hashed string, now time.Time) {
	if entry, exists := sdb.cache[hashed]; exists && !now.After(entry.ExpiresAt) {
		return
	}
	if sdb.negCache == nil {
		sdb.negCache = make(map[string]time.Time)
	}
	if len(sdb.negCache) >= maxSessionNegCacheEntries {
		for key, exp := range sdb.negCache {
			if now.After(exp) {
				delete(sdb.negCache, key)
			}
		}
		if len(sdb.negCache) >= maxSessionNegCacheEntries {
			clear(sdb.negCache)
		}
	}
	sdb.negCache[hashed] = now.Add(sessionNegCacheTTL)
}

func (sdb *SessionDB) negCachePutIfEpoch(hashed string, now time.Time, epoch uint64) {
	sdb.cacheMu.Lock()
	defer sdb.cacheMu.Unlock()
	if sdb.cacheEpoch != epoch {
		return
	}
	sdb.negCachePutLocked(hashed, now)
}

func (sdb *SessionDB) cachePutIfEpoch(hashed string, session models.Session, now time.Time, epoch uint64) {
	sdb.cacheMu.Lock()
	defer sdb.cacheMu.Unlock()
	if sdb.cacheEpoch != epoch {
		return
	}
	sdb.cachePutLocked(hashed, session, now)
}

// SaveSession 保存 session 到独立 session 数据库。
func (sdb *SessionDB) SaveSession(session *models.Session) error {
	sCopy := *session
	hashed := hashToken(session.Token)
	sCopy.Token = hashed
	sdb.cacheMu.RLock()
	epoch := sdb.cacheEpoch
	sdb.cacheMu.RUnlock()
	err := sdb.Update(func(tx *bbolt.Tx) error {
		b := tx.Bucket(SessionsBucket)
		data, err := json.Marshal(&sCopy)
		if err != nil {
			return err
		}
		return b.Put([]byte(hashed), data)
	})
	if err != nil {
		return err
	}
	sdb.cachePutIfEpoch(hashed, sCopy, time.Now(), epoch)
	return nil
}

// GetSession 从独立 session 数据库读取 session（会检查过期）。
func (sdb *SessionDB) GetSession(token string) (*models.Session, error) {
	var session models.Session
	hashed := hashToken(token)
	now := time.Now()

	sdb.cacheMu.RLock()
	cached, ok := sdb.cache[hashed]
	negExp, negHit := sdb.negCache[hashed]
	epoch := sdb.cacheEpoch
	hook := sdb.beforeCacheFillHook
	sdb.cacheMu.RUnlock()
	if ok {
		if !now.After(cached.ExpiresAt) {
			return &cached, nil
		}
		sdb.cacheMu.Lock()
		if current, stillPresent := sdb.cache[hashed]; stillPresent {
			if !now.After(current.ExpiresAt) {
				sdb.cacheMu.Unlock()
				return &current, nil
			}
			delete(sdb.cache, hashed)
			sdb.cacheEpoch++
			sdb.negCachePutLocked(hashed, now)
		}
		sdb.cacheMu.Unlock()
		return nil, nil
	}
	if negHit && !now.After(negExp) {
		return nil, nil
	}

	err := sdb.View(func(tx *bbolt.Tx) error {
		b := tx.Bucket(SessionsBucket)
		data := b.Get([]byte(hashed))
		if data == nil {
			return ErrNotFound
		}
		return json.Unmarshal(data, &session)
	})
	if err != nil {
		if err == ErrNotFound {
			sdb.negCachePutIfEpoch(hashed, time.Now(), epoch)
			return nil, nil
		}
		return nil, err
	}
	if hook != nil {
		hook()
	}
	now = time.Now()
	if now.After(session.ExpiresAt) {
		sdb.negCachePutIfEpoch(hashed, now, epoch)
		return nil, nil
	}
	sdb.cachePutIfEpoch(hashed, session, now, epoch)
	return &session, nil
}

// DeleteSession 从独立 session 数据库删除 session。
func (sdb *SessionDB) DeleteSession(token string) error {
	return sdb.DeleteSessions(token)
}

func (sdb *SessionDB) evictCachedSessions(hashedTokens []string) {
	sdb.cacheMu.RLock()
	hasCached := false
	for _, hashed := range hashedTokens {
		if _, ok := sdb.cache[hashed]; ok {
			hasCached = true
			break
		}
	}
	sdb.cacheMu.RUnlock()
	if !hasCached {
		return
	}
	sdb.cacheMu.Lock()
	evicted := false
	for _, hashed := range hashedTokens {
		if _, ok := sdb.cache[hashed]; ok {
			delete(sdb.cache, hashed)
			evicted = true
		}
	}
	if evicted {
		sdb.cacheEpoch++
	}
	sdb.cacheMu.Unlock()
}

// DeleteSessions 在一次事务中撤销所有指定的 session。
func (sdb *SessionDB) DeleteSessions(tokens ...string) error {
	if len(tokens) == 0 {
		return nil
	}
	hashedTokens := make([]string, len(tokens))
	for i, token := range tokens {
		hashedTokens[i] = hashToken(token)
	}
	// Check read-only first when revoking unknown tokens to avoid taking the write lock or advancing txid.
	hasAny := false
	if err := sdb.View(func(tx *bbolt.Tx) error {
		b := tx.Bucket(SessionsBucket)
		for _, hashed := range hashedTokens {
			if b.Get([]byte(hashed)) != nil {
				hasAny = true
				return nil
			}
		}
		return nil
	}); err != nil {
		return err
	}
	if !hasAny {
		sdb.evictCachedSessions(hashedTokens)
		return nil
	}

	deletedAny := false
	err := updateOrNoop(sdb.DB, func(tx *bbolt.Tx) error {
		b := tx.Bucket(SessionsBucket)
		changed := false
		for _, hashed := range hashedTokens {
			key := []byte(hashed)
			if b.Get(key) == nil {
				continue
			}
			if err := b.Delete(key); err != nil {
				return err
			}
			changed = true
		}
		if !changed {
			return errNoChange
		}
		deletedAny = true
		return nil
	})
	if err != nil {
		return err
	}
	if deletedAny {
		sdb.cacheMu.Lock()
		sdb.cacheEpoch++
		for _, hashed := range hashedTokens {
			delete(sdb.cache, hashed)
			delete(sdb.negCache, hashed)
		}
		sdb.cacheMu.Unlock()
	} else {
		sdb.evictCachedSessions(hashedTokens)
	}
	return nil
}

// ClearSessions invalidates all sessions in one transaction.
func (sdb *SessionDB) ClearSessions() error {
	err := sdb.Update(func(tx *bbolt.Tx) error {
		if err := tx.DeleteBucket(SessionsBucket); err != nil {
			return err
		}
		_, err := tx.CreateBucket(SessionsBucket)
		return err
	})
	if err != nil {
		return err
	}
	sdb.cacheMu.Lock()
	sdb.cacheEpoch++
	clear(sdb.cache)
	clear(sdb.negCache)
	sdb.cacheMu.Unlock()
	return nil
}

// CleanExpiredSessions 清理独立 session 数据库中已过期的 session。
func (sdb *SessionDB) CleanExpiredSessions() error {
	now := time.Now()
	var expiredKeys [][]byte
	if err := sdb.View(func(tx *bbolt.Tx) error {
		b := tx.Bucket(SessionsBucket)
		return b.ForEach(func(k, v []byte) error {
			var session models.Session
			if err := json.Unmarshal(v, &session); err != nil || now.After(session.ExpiresAt) {
				expiredKeys = append(expiredKeys, append([]byte(nil), k...))
			}
			return nil
		})
	}); err != nil {
		return err
	}

	deletedFromDB := false
	if len(expiredKeys) > 0 {
		err := updateOrNoop(sdb.DB, func(tx *bbolt.Tx) error {
			b := tx.Bucket(SessionsBucket)
			changed := false
			for _, key := range expiredKeys {
				v := b.Get(key)
				if v == nil {
					continue
				}
				var session models.Session
				if err := json.Unmarshal(v, &session); err == nil && !now.After(session.ExpiresAt) {
					continue
				}
				if err := b.Delete(key); err != nil {
					return err
				}
				changed = true
			}
			if !changed {
				return errNoChange
			}
			deletedFromDB = true
			return nil
		})
		if err != nil {
			return err
		}
	}

	sdb.cacheMu.Lock()
	deletedFromCache := false
	for key, entry := range sdb.cache {
		if now.After(entry.ExpiresAt) {
			delete(sdb.cache, key)
			deletedFromCache = true
		}
	}
	for key, exp := range sdb.negCache {
		if now.After(exp) {
			delete(sdb.negCache, key)
		}
	}
	if deletedFromDB || deletedFromCache {
		sdb.cacheEpoch++
	}
	sdb.cacheMu.Unlock()
	return nil
}

// SessionDB 返回专用的 session 数据库实例。
func (db *DB) SessionDB() *SessionDB {
	return db.sessionDB
}

// SaveSession 保存 session 到独立 session 数据库（与主 DB 锁隔离）。
func (db *DB) SaveSession(session *models.Session) error {
	return db.sessionDB.SaveSession(session)
}

// GetSession 从独立 session 数据库读取 session。
func (db *DB) GetSession(token string) (*models.Session, error) {
	return db.sessionDB.GetSession(token)
}

// DeleteSession 从独立 session 数据库删除 session。
func (db *DB) DeleteSession(token string) error {
	return db.sessionDB.DeleteSession(token)
}

// DeleteSessions 在一次事务中撤销所有指定的 session。
func (db *DB) DeleteSessions(tokens ...string) error {
	return db.sessionDB.DeleteSessions(tokens...)
}

// CleanExpiredSessions 清理独立 session 数据库中过期的 session。
func (db *DB) CleanExpiredSessions() error {
	return db.sessionDB.CleanExpiredSessions()
}
