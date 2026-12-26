package telemetry

import (
	"errors"
	"strconv"
	"strings"
	"syscall"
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

func TestAppendPrometheusGroupsOperationMetricFamilies(t *testing.T) {
	operations.mu.Lock()
	previous := operations.items
	operations.items = make(map[string]*operationMetric)
	operations.mu.Unlock()
	t.Cleanup(func() {
		operations.mu.Lock()
		operations.items = previous
		operations.mu.Unlock()
	})

	Observe("alpha_op", 10*time.Millisecond, 2)
	Observe("beta_op", 30*time.Millisecond, 5)

	var output strings.Builder
	AppendPrometheus(&output)
	body := output.String()

	durHelp := strings.Index(body, "# HELP z_reader_operation_duration_seconds ")
	itemsHelp := strings.Index(body, "# HELP z_reader_operation_items_total ")
	itemsType := strings.Index(body, "# TYPE z_reader_operation_items_total ")
	alphaCount := strings.Index(body, `z_reader_operation_duration_seconds_count{operation="alpha_op"}`)
	betaCount := strings.Index(body, `z_reader_operation_duration_seconds_count{operation="beta_op"}`)
	alphaItems := strings.Index(body, `z_reader_operation_items_total{operation="alpha_op"} 2`)
	betaItems := strings.Index(body, `z_reader_operation_items_total{operation="beta_op"} 5`)
	if durHelp < 0 || itemsHelp <= durHelp || itemsType <= itemsHelp ||
		alphaCount <= durHelp || betaCount <= durHelp ||
		alphaCount >= itemsHelp || betaCount >= itemsHelp ||
		alphaItems <= itemsType || betaItems <= itemsType {
		t.Fatalf("operation metric families are not cleanly grouped:\n%s", body)
	}
}

func TestReaderMetricLabelsAndDurationBounds(t *testing.T) {
	for _, value := range []bool{true, false} {
		ObserveRenderCache(value)
		ObserveProgressWrite(value)
		ObserveReaderOpen(value)
	}
	RecordRenderEviction()
	for _, field := range []string{"tts_first_audio", "reader_ready", "reader_interaction", "reader_long_task"} {
		if !ObserveClientDuration(field+"_ms", 0) || !ObserveClientDuration(field+"_ms", 180000) {
			t.Fatalf("rejected valid duration for %s", field)
		}
	}
	if ObserveClientDuration("book_name", 100) || ObserveClientDuration("reader_ready_ms", -1) ||
		ObserveClientDuration("reader_ready_ms", 180001) {
		t.Fatal("accepted invalid metric")
	}
	var output strings.Builder
	AppendPrometheus(&output)
	for _, name := range []string{
		`render_cache_requests_total{result="hit"}`, `render_cache_requests_total{result="miss"}`,
		"render_cache_evictions_total", `progress_writes_total{result="success"}`,
		`progress_writes_total{result="conflict"}`, `reader_opens_total{result="success"}`,
		`reader_opens_total{result="failure"}`, `operation_duration_seconds_count{operation="reader_ready"}`,
	} {
		prefix := "z_reader_" + name + " "
		if !strings.Contains(output.String(), prefix) || strings.Contains(output.String(), prefix+"0\n") {
			t.Errorf("missing observations for %s", name)
		}
	}
}

func TestBackupStatusOnlyExposesCurrentFailureKind(t *testing.T) {
	resetBackupMetrics(t)
	ConfigureBackupSchedule(time.Hour)
	RecordExistingBackup(time.Time{})
	Observe("", 0, 0)
	stamp := time.Now()
	ObserveBackup(stamp, nil)
	for err, reason := range map[error]string{
		syscall.EACCES: "permission", syscall.EROFS: "permission", syscall.ENOSPC: "no_space",
		errors.New("/private/path"): "failed",
	} {
		ObserveBackup(stamp, err)
		if got := CurrentBackupStatus(); !got.Enabled || got.LastSuccessUnix != stamp.Unix() || got.LastFailure != reason {
			t.Fatalf("status: %+v", got)
		}
	}
	ObserveBackup(stamp, nil)
	if CurrentBackupStatus().LastFailure != "" {
		t.Fatal("successful retry retained failure")
	}
}
