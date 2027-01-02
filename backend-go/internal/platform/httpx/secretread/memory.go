package secretread

import (
	"bufio"
	"math"
	"os"
	"runtime/debug"
	"strconv"
	"strings"
)

// MemoryLimit is the memory the process may use and what to change to raise it.
type MemoryLimit struct {
	Bytes  int64
	Name   string
	Remedy string
}

// DetectMemoryLimit returns the lowest of the Go soft memory limit (GOMEMLIMIT),
// the container's memory limit and the host's memory. GOMEMLIMIT takes the place
// of the V8 heap limit in the TS server: decrypted secrets live on the Go heap.
func DetectMemoryLimit() MemoryLimit {
	host := hostMemoryBytes()
	limit := MemoryLimit{Bytes: host, Name: "host memory", Remedy: "Add memory to the host"}
	if container := containerMemoryBytes(); container > 0 && (host == 0 || container < host) {
		limit = MemoryLimit{Bytes: container, Name: "container memory limit", Remedy: "Raise the container's memory limit"}
	}
	if goLimit := debug.SetMemoryLimit(-1); goLimit != math.MaxInt64 && (limit.Bytes == 0 || goLimit < limit.Bytes) {
		limit = MemoryLimit{Bytes: goLimit, Name: "Go memory limit", Remedy: "Raise GOMEMLIMIT"}
	}
	return limit
}

func containerMemoryBytes() int64 {
	for _, path := range []string{"/sys/fs/cgroup/memory.max", "/sys/fs/cgroup/memory/memory.limit_in_bytes"} {
		raw, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		// cgroup v2 writes "max" for no limit, which does not parse.
		if limit, err := strconv.ParseInt(strings.TrimSpace(string(raw)), 10, 64); err == nil {
			return limit
		}
	}
	return 0
}

func hostMemoryBytes() int64 {
	file, err := os.Open("/proc/meminfo")
	if err != nil {
		return 0
	}
	defer func() { _ = file.Close() }() //nolint:errcheck // read-only file
	scanner := bufio.NewScanner(file)
	for scanner.Scan() {
		fields := strings.Fields(scanner.Text())
		if len(fields) >= 2 && fields[0] == "MemTotal:" {
			kib, err := strconv.ParseInt(fields[1], 10, 64)
			if err != nil {
				return 0
			}
			return kib * 1024
		}
	}
	return 0
}
