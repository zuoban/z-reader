package main

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"z-reader/backend/backup"
	"z-reader/backend/config"
	"z-reader/backend/storage"
	"z-reader/backend/telemetry"
)

func TestBackupScheduleStartup(t *testing.T) {
	const interval = 12 * time.Hour
	for _, tt := range []struct {
		name string
		age  time.Duration
		wait time.Duration
	}{
		{"fresh", 3 * time.Hour, 9 * time.Hour},
		{"due", interval, 0},
		{"expired", 2 * interval, 0},
		{"future timestamp", -time.Hour, 0},
	} {
		t.Run(tt.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				ctx, cancel := context.WithCancel(t.Context())
				defer cancel()
				start := time.Now()
				var attempts int
				runBackupSchedule(ctx, interval, start.Add(-tt.age), func() (string, error) {
					attempts++
					if wait := time.Since(start); wait != tt.wait {
						t.Fatalf("first backup after %s, want %s", wait, tt.wait)
					}
					cancel()
					return "verified", nil
				})
				if attempts != 1 {
					t.Fatalf("got %d attempts, want one", attempts)
				}
			})
		})
	}
}

func TestBackupScheduleBackoffAndReset(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		const interval = 12 * time.Hour
		failed := errors.New("volume unavailable")
		steps := []struct {
			wait, work time.Duration
			published  string
			err        error
		}{
			{0, 2 * time.Minute, "", failed},
			{5 * time.Minute, 0, "", failed},
			{10 * time.Minute, 0, "", failed},
			{20 * time.Minute, 0, "", failed},
			{40 * time.Minute, 0, "", failed},
			{time.Hour, 0, "", failed},
			{time.Hour, time.Minute, "verified", errors.New("retention cleanup failed")},
			{interval - time.Minute, 0, "", failed},
			{5 * time.Minute, 25 * time.Hour, "verified", nil},
			{11 * time.Hour, 0, "verified", nil}, // skip both missed slots
		}
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		completed := time.Now()
		attempts := 0
		runBackupSchedule(ctx, interval, time.Time{}, func() (string, error) {
			step := steps[attempts]
			attempts++
			if wait := time.Since(completed); wait != step.wait {
				t.Fatalf("attempt %d after %s, want %s", attempts, wait, step.wait)
			}
			time.Sleep(step.work)
			completed = time.Now()
			if attempts == len(steps) {
				cancel()
			}
			return step.published, step.err
		})
		if attempts != len(steps) {
			t.Fatalf("stopped after %d attempts, want %d", attempts, len(steps))
		}
	})
}

func TestBackupScheduleCancel(t *testing.T) {
	t.Run("during backoff", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			start := time.Now()
			attempts := 0
			time.AfterFunc(time.Minute, cancel)
			runBackupSchedule(ctx, 12*time.Hour, time.Time{}, func() (string, error) {
				attempts++
				return "", errors.New("volume unavailable")
			})
			if attempts != 1 || time.Since(start) != time.Minute {
				t.Fatalf("shutdown after %s and %d attempts", time.Since(start), attempts)
			}
		})
	})
	t.Run("during creation", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			var before, after strings.Builder
			telemetry.AppendPrometheus(&before)
			time.AfterFunc(time.Minute, cancel)
			runBackupSchedule(ctx, 12*time.Hour, time.Time{}, func() (string, error) {
				<-ctx.Done()
				return "", ctx.Err()
			})
			telemetry.AppendPrometheus(&after)
			if before.String() != after.String() {
				t.Fatal("canceled backup was counted as a completed attempt")
			}
		})
	})
}

func TestBackupWorkerPublishesAfterVolumeRecovery(t *testing.T) {
	root := t.TempDir()
	db, err := storage.Open(filepath.Join(root, "data.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	cfg := &config.Config{
		BackupIntervalHours: 12,
		UploadDir:           filepath.Join(root, "uploads"),
		BackupDir:           filepath.Join(root, "backups"),
	}
	if err := os.Mkdir(cfg.UploadDir, 0700); err != nil {
		t.Fatal(err)
	}
	// A regular file in place of the destination fails even when tests run as root.
	if err := os.WriteFile(cfg.BackupDir, nil, 0600); err != nil {
		t.Fatal(err)
	}
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		go startBackupWorker(ctx, db, cfg)
		synctest.Wait()
		if err := os.Remove(cfg.BackupDir); err != nil {
			t.Fatal(err)
		}
		time.Sleep(5*time.Minute - time.Second)
		synctest.Wait()
		if _, err := os.Stat(cfg.BackupDir); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("unexpected destination before retry: %v", err)
		}
		time.Sleep(time.Second)
		synctest.Wait()
		if latest, ok := backup.LatestVerifiedTimeContext(ctx, cfg.BackupDir); !ok || !latest.Equal(time.Now()) {
			t.Fatalf("no verified backup at retry time %s: got %s", time.Now(), latest)
		}
	})
}
