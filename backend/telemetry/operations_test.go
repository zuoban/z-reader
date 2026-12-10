package telemetry

import (
	"errors"
	"strconv"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

func TestAppendPrometheusReportsBackupState(t *testing.T) {
	resetBackupMetrics(t)
	ConfigureBackupSchedule(24 * time.Hour)
	var startedAt time.Time
	synctest.Test(t, func(t *testing.T) {
		startedAt = time.Now().Add(-20 * time.Millisecond)
		ObserveBackup(startedAt, nil)
		ObserveBackup(time.Now(), errors.New("write failed"))
	})

	var output strings.Builder
	AppendPrometheus(&output)
	body := output.String()
	for _, expected := range []string{
		"z_reader_backup_enabled 1",
		"z_reader_backup_interval_seconds 86400",
		"z_reader_backup_attempts_total 2",
		"z_reader_backup_failures_total 1",
		"z_reader_backup_last_duration_seconds 0.020000",
		"z_reader_backup_last_success_timestamp_seconds " + strconv.FormatInt(startedAt.Unix(), 10),
	} {
		if !strings.Contains(body, expected) {
			t.Fatalf("expected metric %q in output: %s", expected, body)
		}
	}
}

func resetBackupMetrics(t *testing.T) {
	t.Helper()
	backupMetrics.mu.Lock()
	previous := backupMetrics.metric
	backupMetrics.metric = backupMetric{}
	backupMetrics.mu.Unlock()
	t.Cleanup(func() {
		backupMetrics.mu.Lock()
		backupMetrics.metric = previous
		backupMetrics.mu.Unlock()
	})
}

func TestRecordExistingBackupOnlySeedsWhenUnset(t *testing.T) {
	resetBackupMetrics(t)

	seeded := time.Unix(1700000000, 0).UTC()
	RecordExistingBackup(seeded)
	RecordExistingBackup(time.Unix(1800000000, 0).UTC())

	backupMetrics.mu.Lock()
	got := backupMetrics.metric.lastSuccessUnix
	backupMetrics.mu.Unlock()
	if got != seeded.Unix() {
		t.Fatalf("lastSuccessUnix = %d, want %d", got, seeded.Unix())
	}
}
