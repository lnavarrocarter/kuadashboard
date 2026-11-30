package main

import (
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"time"
)

func processIDs(ctx context.Context, limit int) ([]int32, bool, error) {
	f, err := os.Open("/proc")
	if err != nil {
		return nil, false, errors.New("process inventory unavailable")
	}
	defer f.Close()
	pids := []int32{}
	for ctx.Err() == nil {
		names, err := f.Readdirnames(64)
		for _, name := range names {
			if pid, err := strconv.ParseInt(name, 10, 32); err == nil && pid > 0 {
				if len(pids) == limit {
					return pids, true, nil
				}
				pids = append(pids, int32(pid))
			}
		}
		if err == io.EOF {
			return pids, false, nil
		}
		if err != nil {
			return nil, false, errors.New("process inventory read failed")
		}
	}
	return nil, false, ctx.Err()
}

type boundedOutput struct{ data []byte }

func (b *boundedOutput) Write(p []byte) (int, error) {
	if len(b.data)+len(p) > 64*1024 {
		return 0, errors.New("service inventory output limit")
	}
	b.data = append(b.data, p...)
	return len(p), nil
}

func serviceCounts(ctx context.Context) (map[string]int, bool, error) {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "/usr/bin/systemctl", "--system", "--no-pager", "--no-legend", "--plain", "list-units", "--type=service", "--all")
	cmd.Env = []string{"PATH=/usr/bin:/bin", "LC_ALL=C", "SYSTEMD_COLORS=0"}
	output := &boundedOutput{}
	cmd.Stdout = output
	if err := cmd.Run(); err != nil {
		return nil, false, errors.New("systemd service inventory unavailable")
	}
	return parseServices(string(output.data))
}

func parseServices(text string) (map[string]int, bool, error) {
	counts := map[string]int{"running": 0, "stopped": 0, "failed": 0, "other": 0}
	examined := 0
	for _, line := range strings.Split(text, "\n") {
		fields := strings.Fields(line)
		if len(fields) < 4 || !strings.HasSuffix(fields[0], ".service") {
			continue
		}
		if examined == 512 {
			return counts, true, nil
		}
		examined++
		switch fields[2] {
		case "active":
			counts["running"]++
		case "inactive":
			counts["stopped"]++
		case "failed":
			counts["failed"]++
		default:
			counts["other"]++
		}
	}
	if examined == 0 && strings.TrimSpace(text) != "" {
		return nil, false, errors.New("unrecognized systemd service inventory")
	}
	return counts, false, nil
}

func runPlatform(ctx context.Context, c config, dir string) error { return runAgent(ctx, c, dir) }
