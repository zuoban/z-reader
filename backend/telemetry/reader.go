package telemetry

import (
	"fmt"
	"strings"
	"sync/atomic"
)

var readerMetrics struct {
	cacheHits, cacheMisses, evictions atomic.Uint64
	saves, conflicts                  atomic.Uint64
	opens, failures                   atomic.Uint64
}

func ObserveRenderCache(hit bool) {
	if hit {
		readerMetrics.cacheHits.Add(1)
	} else {
		readerMetrics.cacheMisses.Add(1)
	}
}

func RecordRenderEviction() {
	readerMetrics.evictions.Add(1)
}

func ObserveProgressWrite(conflict bool) {
	if conflict {
		readerMetrics.conflicts.Add(1)
	} else {
		readerMetrics.saves.Add(1)
	}
}

func ObserveReaderOpen(success bool) {
	if success {
		readerMetrics.opens.Add(1)
	} else {
		readerMetrics.failures.Add(1)
	}
}

func appendReaderMetrics(output *strings.Builder) {
	m := &readerMetrics
	fmt.Fprintf(output, `# HELP z_reader_render_cache_requests_total Render disk cache lookups.
# TYPE z_reader_render_cache_requests_total counter
z_reader_render_cache_requests_total{result="hit"} %d
z_reader_render_cache_requests_total{result="miss"} %d
# HELP z_reader_render_cache_evictions_total Render disk cache files removed for capacity.
# TYPE z_reader_render_cache_evictions_total counter
z_reader_render_cache_evictions_total %d
# HELP z_reader_progress_writes_total Successful or conflicting reading progress writes.
# TYPE z_reader_progress_writes_total counter
z_reader_progress_writes_total{result="success"} %d
z_reader_progress_writes_total{result="conflict"} %d
# HELP z_reader_reader_opens_total Completed reader initialization attempts reported by clients.
# TYPE z_reader_reader_opens_total counter
z_reader_reader_opens_total{result="success"} %d
z_reader_reader_opens_total{result="failure"} %d
`, m.cacheHits.Load(), m.cacheMisses.Load(), m.evictions.Load(),
		m.saves.Load(), m.conflicts.Load(), m.opens.Load(), m.failures.Load())
}
