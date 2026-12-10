package main

import (
	"context"
	"errors"
	"time"

	"z-reader/backend/backup"
	"z-reader/backend/config"
	"z-reader/backend/logger"
	"z-reader/backend/storage"
	"z-reader/backend/telemetry"
)

const (
	firstBackupRetry = 5 * time.Minute
	maxBackupRetry   = time.Hour
)

func startBackupWorker(ctx context.Context, db *storage.DB, cfg *config.Config) {
	settings := backup.Config{
		Dir:           cfg.BackupDir,
		UploadDir:     cfg.UploadDir,
		RetentionDays: cfg.BackupRetentionDays,
	}
	latest, _ := backup.LatestVerifiedTimeContext(ctx, settings.Dir)
	runBackupSchedule(ctx, time.Duration(cfg.BackupIntervalHours)*time.Hour, latest, func() (string, error) {
		return backup.CreateContext(ctx, db, settings)
	})
}

// create returns a nonempty path once a verified backup has been published,
// even if retention cleanup subsequently failed.
func runBackupSchedule(ctx context.Context, interval time.Duration, latest time.Time, create func() (string, error)) {
	var delay time.Duration
	if age := time.Since(latest); !latest.IsZero() && age >= 0 {
		telemetry.RecordExistingBackup(latest)
		delay = max(0, interval-age)
	}

	logger.Info("Backup worker started", "interval", interval.String(), "next_in", delay.Round(time.Second).String())
	defer logger.Info("Backup worker stopped")
	timer := time.NewTimer(delay)
	defer timer.Stop()
	retry := firstBackupRetry
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
			if ctx.Err() != nil {
				return
			}
		}

		started := time.Now()
		path, err := create()
		if path == "" {
			if ctx.Err() != nil && errors.Is(err, ctx.Err()) {
				logger.Info("Backup canceled during shutdown")
				return
			}
			telemetry.ObserveBackup(started, err)
			logger.Error("Failed to create verified backup", "error", err, "retry_in", retry.String())
			timer.Reset(retry)
			retry = min(2*retry, maxBackupRetry)
			continue
		}

		telemetry.ObserveBackup(started, nil)
		logger.Info("Verified backup created", "path", path)
		if err != nil {
			logger.Warn("Backup retention cleanup failed", "error", err)
		}
		retry = firstBackupRetry
		// Anchor to the snapshot, not completion. Skip missed slots instead of
		// immediately starting another full backup after a long verification.
		timer.Reset(interval - time.Since(started)%interval)
	}
}
