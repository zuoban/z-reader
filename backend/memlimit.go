package main

import (
	"math"
	"os"
	"path"
	"runtime"
	"runtime/debug"
	"strconv"
	"strings"

	"z-reader/backend/logger"
)

const (
	minCgroupMemoryLimitBytes  int64 = 64 << 20 // 64 MiB minimum before tuning GOMEMLIMIT
	minNonGoMemoryReserveBytes int64 = 32 << 20 // 32 MiB floor reserved for runtime/WASM/OS overhead
	maxFiniteCgroupMemoryBytes int64 = 1 << 55  // 32 PiB ceiling to ignore kernel "unlimited" sentinels
	cgroupMemoryLimitNumerator int64 = 4        // 80% = 4 / 5 of cgroup memory limit
	cgroupMemoryLimitDenom     int64 = 5
)

type cgroupMount struct {
	root       string
	mountPoint string
}

// configureMemoryLimit sets Go's soft memory limit from the container's Linux
// cgroup v2/v1 memory limit when GOMEMLIMIT is not explicitly provided.
func configureMemoryLimit() {
	if runtime.GOOS != "linux" {
		return
	}
	cgroupLimit, targetLimit, source, applied := applyCgroupMemoryLimit(
		os.Getenv,
		os.ReadFile,
		debug.SetMemoryLimit,
	)
	if !applied {
		return
	}
	logger.Info(
		"Configured Go memory limit from cgroup",
		"source", source,
		"cgroup_limit_bytes", cgroupLimit,
		"gomemlimit_bytes", targetLimit,
		"reserve_bytes", cgroupLimit-targetLimit,
	)
}

func applyCgroupMemoryLimit(
	getenv func(string) string,
	readFile func(string) ([]byte, error),
	setLimit func(int64) int64,
) (cgroupLimit, targetLimit int64, source string, applied bool) {
	if strings.TrimSpace(getenv("GOMEMLIMIT")) != "" {
		return 0, 0, "", false
	}
	cgroupLimit, source, ok := detectCgroupMemoryLimit(readFile)
	if !ok {
		return 0, 0, "", false
	}
	targetLimit, ok = computeGoMemoryLimit(cgroupLimit)
	if !ok {
		return 0, 0, "", false
	}
	setLimit(targetLimit)
	return cgroupLimit, targetLimit, source, true
}

func computeGoMemoryLimit(cgroupBytes int64) (int64, bool) {
	if cgroupBytes < minCgroupMemoryLimitBytes || cgroupBytes >= maxFiniteCgroupMemoryBytes {
		return 0, false
	}
	// Overflow-safe 80% calculation with a minimum non-Go/WASM reserve floor.
	ratioLimit := (cgroupBytes / cgroupMemoryLimitDenom) * cgroupMemoryLimitNumerator
	reserveLimit := cgroupBytes - minNonGoMemoryReserveBytes
	target := min(ratioLimit, reserveLimit)
	if target <= 0 {
		return 0, false
	}
	return target, true
}

func detectCgroupMemoryLimit(readFile func(string) ([]byte, error)) (int64, string, bool) {
	v2Path, v1Path := parseProcSelfCgroup(readFile)
	v2Mount, v1Mount := parseProcSelfMountinfo(readFile)

	v2Limit, hasV2 := detectCgroupV2Limit(readFile, v2Mount, v2Path)
	v1Limit, hasV1 := detectCgroupV1Limit(readFile, v1Mount, v1Path)

	switch {
	case hasV2 && hasV1:
		if v2Limit <= v1Limit {
			return v2Limit, "cgroup-v2", true
		}
		return v1Limit, "cgroup-v1", true
	case hasV2:
		return v2Limit, "cgroup-v2", true
	case hasV1:
		return v1Limit, "cgroup-v1", true
	default:
		return 0, "", false
	}
}

func parseProcSelfCgroup(readFile func(string) ([]byte, error)) (v2Path, v1Path string) {
	data, err := readFile("/proc/self/cgroup")
	if err != nil {
		return "/", "/"
	}
	for line := range strings.SplitSeq(string(data), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		parts := strings.SplitN(line, ":", 3)
		if len(parts) != 3 {
			continue
		}
		hierarchyID, controllers, cgPath := parts[0], parts[1], parts[2]
		if hierarchyID == "0" && controllers == "" {
			v2Path = cleanAbsolutePath(cgPath)
			continue
		}
		if hasCSVToken(controllers, "memory") {
			v1Path = cleanAbsolutePath(cgPath)
		}
	}
	if v2Path == "" {
		v2Path = "/"
	}
	if v1Path == "" {
		v1Path = "/"
	}
	return v2Path, v1Path
}

func parseProcSelfMountinfo(readFile func(string) ([]byte, error)) (v2Mount, v1Mount cgroupMount) {
	v2Mount = cgroupMount{root: "/", mountPoint: "/sys/fs/cgroup"}
	v1Mount = cgroupMount{root: "/", mountPoint: "/sys/fs/cgroup/memory"}

	data, err := readFile("/proc/self/mountinfo")
	if err != nil {
		return v2Mount, v1Mount
	}
	foundV2 := false
	foundV1 := false
	for line := range strings.SplitSeq(string(data), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		left, right, ok := strings.Cut(line, " - ")
		if !ok {
			continue
		}
		leftFields := strings.Fields(left)
		rightFields := strings.Fields(right)
		if len(leftFields) < 5 || len(rightFields) < 3 {
			continue
		}
		root := cleanAbsolutePath(unescapeMountField(leftFields[3]))
		mountPoint := cleanAbsolutePath(unescapeMountField(leftFields[4]))
		fsType := rightFields[0]
		superOpts := rightFields[2]

		if fsType == "cgroup2" && !foundV2 {
			v2Mount = cgroupMount{root: root, mountPoint: mountPoint}
			foundV2 = true
		} else if fsType == "cgroup" && hasCSVToken(superOpts, "memory") && !foundV1 {
			v1Mount = cgroupMount{root: root, mountPoint: mountPoint}
			foundV1 = true
		}
	}
	return v2Mount, v1Mount
}

func detectCgroupV2Limit(
	readFile func(string) ([]byte, error),
	mount cgroupMount,
	cgroupPath string,
) (int64, bool) {
	var best int64 = math.MaxInt64
	found := false
	for _, dir := range walkCgroupDirs(mount.mountPoint, mount.root, cgroupPath) {
		raw, err := readFile(path.Join(dir, "memory.max"))
		if err != nil {
			continue
		}
		if limit, ok := parseCgroupLimitValue(string(raw)); ok && limit < best {
			best = limit
			found = true
		}
	}
	if !found {
		return 0, false
	}
	return best, true
}

func detectCgroupV1Limit(
	readFile func(string) ([]byte, error),
	mount cgroupMount,
	cgroupPath string,
) (int64, bool) {
	var best int64 = math.MaxInt64
	found := false
	for _, dir := range walkCgroupDirs(mount.mountPoint, mount.root, cgroupPath) {
		if raw, err := readFile(path.Join(dir, "memory.limit_in_bytes")); err == nil {
			if limit, ok := parseCgroupLimitValue(string(raw)); ok && limit < best {
				best = limit
				found = true
			}
		}
		if raw, err := readFile(path.Join(dir, "memory.stat")); err == nil {
			if limit, ok := parseHierarchicalMemoryLimit(string(raw)); ok && limit < best {
				best = limit
				found = true
			}
		}
	}
	if !found {
		return 0, false
	}
	return best, true
}

func walkCgroupDirs(mountPoint, mountRoot, cgroupPath string) []string {
	mountPoint = cleanAbsolutePath(mountPoint)
	mountRoot = cleanAbsolutePath(mountRoot)
	cgroupPath = cleanAbsolutePath(cgroupPath)

	rel := ""
	switch {
	case cgroupPath == mountRoot:
		rel = ""
	case mountRoot == "/":
		rel = strings.TrimPrefix(cgroupPath, "/")
	case strings.HasPrefix(cgroupPath, mountRoot+"/"):
		rel = strings.TrimPrefix(cgroupPath, mountRoot+"/")
	default:
		// Inside a container cgroup namespace, the mount root may reflect the
		// host-side cgroup path while /proc/self/cgroup is already relative.
		rel = strings.TrimPrefix(cgroupPath, "/")
	}

	leaf := mountPoint
	if rel != "" {
		leaf = path.Join(mountPoint, rel)
	}
	dirs := []string{leaf}
	cur := leaf
	for cur != mountPoint && cur != "/" && cur != "." {
		parent := path.Dir(cur)
		if parent == cur {
			break
		}
		dirs = append(dirs, parent)
		cur = parent
	}
	if dirs[len(dirs)-1] != mountPoint {
		dirs = append(dirs, mountPoint)
	}
	return dirs
}

func parseCgroupLimitValue(raw string) (int64, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || trimmed == "max" {
		return 0, false
	}
	value, err := strconv.ParseInt(trimmed, 10, 64)
	if err != nil || value <= 0 || value >= maxFiniteCgroupMemoryBytes {
		return 0, false
	}
	return value, true
}

func parseHierarchicalMemoryLimit(statContent string) (int64, bool) {
	for line := range strings.SplitSeq(statContent, "\n") {
		fields := strings.Fields(line)
		if len(fields) == 2 && fields[0] == "hierarchical_memory_limit" {
			return parseCgroupLimitValue(fields[1])
		}
	}
	return 0, false
}

func cleanAbsolutePath(p string) string {
	cleaned := path.Clean("/" + strings.TrimSpace(p))
	if cleaned == "" {
		return "/"
	}
	return cleaned
}

func unescapeMountField(field string) string {
	if !strings.Contains(field, `\`) {
		return field
	}
	replacer := strings.NewReplacer(`\040`, " ", `\011`, "\t", `\012`, "\n", `\134`, `\`)
	return replacer.Replace(field)
}

func hasCSVToken(list, want string) bool {
	for token := range strings.SplitSeq(list, ",") {
		if token == want {
			return true
		}
	}
	return false
}
