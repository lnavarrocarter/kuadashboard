package main

import (
	"context"
	"errors"
	"io"
	"math"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"time"
)

// Upper bound on /proc entries inspected per collection, kernel threads included.
const maxProcessScan = 4096

// pfKthread is PF_KTHREAD from include/linux/sched.h.
const pfKthread = 0x00200000

// kernelThread reports whether a /proc/<pid>/stat line belongs to a kernel
// thread. The command name can contain spaces and parentheses, so fields are
// read after the last ')'. ok is false for a line that cannot be parsed.
func kernelThread(stat string) (kthread bool, ok bool) {
	end := strings.LastIndexByte(stat, ')')
	if end < 0 {
		return false, false
	}
	fields := strings.Fields(stat[end+1:])
	// state ppid pgrp session tty_nr tpgid flags ...
	if len(fields) < 7 {
		return false, false
	}
	flags, err := strconv.ParseUint(fields[6], 10, 64)
	if err != nil {
		return false, false
	}
	return flags&pfKthread != 0, true
}

// processIDs samples user-space processes. Kernel threads have no resident
// memory of their own and used to fill most of the sample, and processes that
// exit while scanning are skipped.
func processIDs(ctx context.Context, limit int) ([]int32, bool, error) {
	f, err := os.Open("/proc")
	if err != nil {
		return nil, false, errors.New("process inventory unavailable")
	}
	defer f.Close()
	pids := []int32{}
	scanned := 0
	for ctx.Err() == nil {
		names, err := f.Readdirnames(64)
		for _, name := range names {
			pid, err := strconv.ParseInt(name, 10, 32)
			if err != nil || pid <= 0 {
				continue
			}
			if len(pids) == limit || scanned == maxProcessScan {
				return pids, true, nil
			}
			scanned++
			stat, err := os.ReadFile("/proc/" + name + "/stat")
			if err != nil {
				continue
			}
			if kthread, ok := kernelThread(string(stat)); !ok || kthread {
				continue
			}
			pids = append(pids, int32(pid))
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

// systemUptime reads /proc/uptime, which lxcfs virtualizes inside containers.
// sysinfo(2), used by gopsutil, reports the node's uptime instead.
func systemUptime(ctx context.Context) (float64, error) {
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	data, err := os.ReadFile("/proc/uptime")
	if err != nil {
		return 0, errors.New("uptime unavailable")
	}
	return parseUptime(string(data))
}

func parseUptime(text string) (float64, error) {
	fields := strings.Fields(text)
	if len(fields) == 0 {
		return 0, errors.New("unrecognized uptime")
	}
	seconds, err := strconv.ParseFloat(fields[0], 64)
	if err != nil || seconds < 0 || math.IsNaN(seconds) || math.IsInf(seconds, 0) {
		return 0, errors.New("unrecognized uptime")
	}
	return seconds, nil
}

const dockerUnsupported = false

// IIS is a Windows server.
func collectIIS(context.Context) integrationResult {
	return integrationResult{status: statusUnsupported}
}

// runtimeCandidates counts processes that look like Java or Python applications
// (#381), by command name only: no arguments, paths or environment are read.
func runtimeCandidates(ctx context.Context) (map[string]int, error) {
	f, err := os.Open("/proc")
	if err != nil {
		return nil, err
	}
	defer f.Close()
	counts := map[string]int{"java": 0, "python": 0}
	scanned := 0
	for ctx.Err() == nil {
		names, err := f.Readdirnames(64)
		for _, name := range names {
			if _, err := strconv.ParseInt(name, 10, 32); err != nil {
				continue
			}
			if scanned++; scanned > maxProcessScan {
				return counts, nil
			}
			comm, err := os.ReadFile("/proc/" + name + "/comm")
			if err != nil {
				continue
			}
			if runtime := runtimeOf(strings.TrimSpace(string(comm))); runtime != "" {
				counts[runtime]++
			}
		}
		if err == io.EOF {
			return counts, nil
		}
		if err != nil {
			return nil, err
		}
	}
	return nil, ctx.Err()
}
