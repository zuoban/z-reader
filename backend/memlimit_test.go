package main

import (
	"io/fs"
	"testing"
)

func fakeFileReader(files map[string]string) func(string) ([]byte, error) {
	return func(name string) ([]byte, error) {
		content, ok := files[name]
		if !ok {
			return nil, fs.ErrNotExist
		}
		return []byte(content), nil
	}
}

func TestComputeGoMemoryLimit(t *testing.T) {
	const mib int64 = 1 << 20
	tests := []struct {
		name      string
		cgroup    int64
		wantLimit int64
		wantOK    bool
	}{
		{name: "zero ignored", cgroup: 0, wantOK: false},
		{name: "negative ignored", cgroup: -1, wantOK: false},
		{name: "below 64 MiB ignored", cgroup: 63 * mib, wantOK: false},
		{name: "64 MiB reserves 32 MiB floor", cgroup: 64 * mib, wantLimit: 32 * mib, wantOK: true},
		{name: "128 MiB reserves 32 MiB floor", cgroup: 128 * mib, wantLimit: 96 * mib, wantOK: true},
		{name: "160 MiB boundary equals 80 percent", cgroup: 160 * mib, wantLimit: 128 * mib, wantOK: true},
		{name: "512 MiB uses 80 percent", cgroup: 512 * mib, wantLimit: (512 * mib / 5) * 4, wantOK: true},
		{name: "1 GiB uses 80 percent", cgroup: 1024 * mib, wantLimit: (1024 * mib / 5) * 4, wantOK: true},
		{name: "kernel sentinel ignored", cgroup: 9223372036854771712, wantOK: false},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got, ok := computeGoMemoryLimit(tc.cgroup)
			if ok != tc.wantOK || got != tc.wantLimit {
				t.Fatalf("computeGoMemoryLimit(%d) = (%d, %v), want (%d, %v)",
					tc.cgroup, got, ok, tc.wantLimit, tc.wantOK)
			}
		})
	}
}

func TestApplyCgroupMemoryLimitRespectsExplicitEnv(t *testing.T) {
	const mib int64 = 1 << 20
	files := map[string]string{
		"/proc/self/cgroup":         "0::/\n",
		"/sys/fs/cgroup/memory.max": "536870912\n",
	}

	t.Run("non-empty GOMEMLIMIT skips auto configuration", func(t *testing.T) {
		called := false
		_, _, _, applied := applyCgroupMemoryLimit(
			func(key string) string {
				if key == "GOMEMLIMIT" {
					return "256MiB"
				}
				return ""
			},
			fakeFileReader(files),
			func(int64) int64 {
				called = true
				return 0
			},
		)
		if applied || called {
			t.Fatalf("expected explicit GOMEMLIMIT to bypass auto configuration")
		}
	})

	t.Run("empty GOMEMLIMIT from compose allows auto configuration", func(t *testing.T) {
		var configured int64
		cgroupLimit, targetLimit, source, applied := applyCgroupMemoryLimit(
			func(string) string { return "   " },
			fakeFileReader(files),
			func(v int64) int64 {
				configured = v
				return -1
			},
		)
		wantTarget := (512 * mib / 5) * 4
		if !applied || source != "cgroup-v2" || cgroupLimit != 512*mib ||
			targetLimit != wantTarget || configured != wantTarget {
			t.Fatalf("got applied=%v source=%q cgroup=%d target=%d configured=%d, want true cgroup-v2 %d %d",
				applied, source, cgroupLimit, targetLimit, configured, 512*mib, wantTarget)
		}
	})
}

func TestDetectCgroupMemoryLimitV2(t *testing.T) {
	t.Run("cgroup v2 root limit", func(t *testing.T) {
		limit, source, ok := detectCgroupMemoryLimit(fakeFileReader(map[string]string{
			"/proc/self/cgroup":         "0::/\n",
			"/proc/self/mountinfo":      "29 22 0:26 / /sys/fs/cgroup rw,nosuid,nodev,noexec,relatime - cgroup2 cgroup2 rw\n",
			"/sys/fs/cgroup/memory.max": "1073741824\n",
		}))
		if !ok || source != "cgroup-v2" || limit != 1073741824 {
			t.Fatalf("got (%d, %q, %v), want (1073741824, cgroup-v2, true)", limit, source, ok)
		}
	})

	t.Run("cgroup v2 walks nested hierarchy and selects minimum", func(t *testing.T) {
		limit, source, ok := detectCgroupMemoryLimit(fakeFileReader(map[string]string{
			"/proc/self/cgroup":                                       "0::/system.slice/docker-abc.scope\n",
			"/proc/self/mountinfo":                                    "29 22 0:26 / /sys/fs/cgroup rw - cgroup2 cgroup2 rw\n",
			"/sys/fs/cgroup/memory.max":                               "max\n",
			"/sys/fs/cgroup/system.slice/memory.max":                  "2147483648\n",
			"/sys/fs/cgroup/system.slice/docker-abc.scope/memory.max": "536870912\n",
		}))
		if !ok || source != "cgroup-v2" || limit != 536870912 {
			t.Fatalf("got (%d, %q, %v), want (536870912, cgroup-v2, true)", limit, source, ok)
		}
	})

	t.Run("cgroup v2 inherits parent limit when leaf is max", func(t *testing.T) {
		limit, source, ok := detectCgroupMemoryLimit(fakeFileReader(map[string]string{
			"/proc/self/cgroup":                                      "0::/kubepods/burstable/pod1/ctr1\n",
			"/proc/self/mountinfo":                                   "29 22 0:26 / /sys/fs/cgroup rw - cgroup2 cgroup2 rw\n",
			"/sys/fs/cgroup/kubepods/burstable/pod1/memory.max":      "786432000\n",
			"/sys/fs/cgroup/kubepods/burstable/pod1/ctr1/memory.max": "max\n",
		}))
		if !ok || source != "cgroup-v2" || limit != 786432000 {
			t.Fatalf("got (%d, %q, %v), want (786432000, cgroup-v2, true)", limit, source, ok)
		}
	})

	t.Run("cgroup v2 unlimited max returns false", func(t *testing.T) {
		limit, source, ok := detectCgroupMemoryLimit(fakeFileReader(map[string]string{
			"/proc/self/cgroup":         "0::/\n",
			"/sys/fs/cgroup/memory.max": "max\n",
		}))
		if ok || limit != 0 || source != "" {
			t.Fatalf("got (%d, %q, %v), want (0, \"\", false)", limit, source, ok)
		}
	})
}

func TestDetectCgroupMemoryLimitV1(t *testing.T) {
	t.Run("cgroup v1 direct memory.limit_in_bytes", func(t *testing.T) {
		limit, source, ok := detectCgroupMemoryLimit(fakeFileReader(map[string]string{
			"/proc/self/cgroup":                           "8:memory:/docker/1234\n",
			"/proc/self/mountinfo":                        "42 30 0:34 /docker/1234 /sys/fs/cgroup/memory rw - cgroup cgroup rw,memory\n",
			"/sys/fs/cgroup/memory/memory.limit_in_bytes": "536870912\n",
		}))
		if !ok || source != "cgroup-v1" || limit != 536870912 {
			t.Fatalf("got (%d, %q, %v), want (536870912, cgroup-v1, true)", limit, source, ok)
		}
	})

	t.Run("cgroup v1 uses hierarchical_memory_limit when limit_in_bytes is unlimited", func(t *testing.T) {
		limit, source, ok := detectCgroupMemoryLimit(fakeFileReader(map[string]string{
			"/proc/self/cgroup":                           "4:cpu,memory:/\n",
			"/proc/self/mountinfo":                        "42 30 0:34 / /sys/fs/cgroup/memory rw - cgroup cgroup rw,cpu,memory\n",
			"/sys/fs/cgroup/memory/memory.limit_in_bytes": "9223372036854771712\n",
			"/sys/fs/cgroup/memory/memory.stat":           "cache 1024\nhierarchical_memory_limit 402653184\n",
		}))
		if !ok || source != "cgroup-v1" || limit != 402653184 {
			t.Fatalf("got (%d, %q, %v), want (402653184, cgroup-v1, true)", limit, source, ok)
		}
	})

	t.Run("cgroup v1 unlimited sentinel returns false", func(t *testing.T) {
		limit, source, ok := detectCgroupMemoryLimit(fakeFileReader(map[string]string{
			"/proc/self/cgroup":                           "8:memory:/\n",
			"/sys/fs/cgroup/memory/memory.limit_in_bytes": "9223372036854771712\n",
			"/sys/fs/cgroup/memory/memory.stat":           "hierarchical_memory_limit 9223372036854771712\n",
		}))
		if ok || limit != 0 || source != "" {
			t.Fatalf("got (%d, %q, %v), want (0, \"\", false)", limit, source, ok)
		}
	})

	t.Run("hybrid cgroup picks v1 memory limit when v2 has no memory.max", func(t *testing.T) {
		limit, source, ok := detectCgroupMemoryLimit(fakeFileReader(map[string]string{
			"/proc/self/cgroup": "8:memory:/docker/abc\n0::/docker/abc\n",
			"/proc/self/mountinfo": "29 22 0:26 / /sys/fs/cgroup/unified rw - cgroup2 cgroup2 rw\n" +
				"42 30 0:34 / /sys/fs/cgroup/memory rw - cgroup cgroup rw,memory\n",
			"/sys/fs/cgroup/memory/docker/abc/memory.limit_in_bytes": "268435456\n",
		}))
		if !ok || source != "cgroup-v1" || limit != 268435456 {
			t.Fatalf("got (%d, %q, %v), want (268435456, cgroup-v1, true)", limit, source, ok)
		}
	})

	t.Run("no cgroup files returns false cleanly", func(t *testing.T) {
		limit, source, ok := detectCgroupMemoryLimit(fakeFileReader(nil))
		if ok || limit != 0 || source != "" {
			t.Fatalf("got (%d, %q, %v), want (0, \"\", false)", limit, source, ok)
		}
	})
}
