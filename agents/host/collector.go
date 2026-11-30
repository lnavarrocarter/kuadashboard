package main

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"os"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"time"

	"github.com/shirou/gopsutil/v4/cpu"
	"github.com/shirou/gopsutil/v4/disk"
	"github.com/shirou/gopsutil/v4/mem"
	gnet "github.com/shirou/gopsutil/v4/net"
	"github.com/shirou/gopsutil/v4/process"
)

var deviceName = regexp.MustCompile(`^[A-Za-z0-9._:-]{1,64}$`)

type sample struct {
	Name, Unit string
	Value      float64
	Attributes map[string]string
}

type collector struct {
	previousTotal float64
	previousIdle  float64
}

func (c *collector) collect(ctx context.Context, cfg config) []sample {
	started := time.Now()
	samples := []sample{}
	add := func(name, unit string, value float64) {
		samples = append(samples, sample{Name: name, Unit: unit, Value: value})
	}
	failed := func(kind string) {
		samples = append(samples, sample{Name: "kua.agent.collector.errors", Unit: "{error}", Value: 1,
			Attributes: map[string]string{"error.type": kind}})
	}
	if times, err := cpu.TimesWithContext(ctx, false); err == nil && len(times) == 1 {
		t := times[0]
		// Guest time is already included in user/nice on Linux.
		total := t.User + t.System + t.Idle + t.Nice + t.Iowait + t.Irq + t.Softirq + t.Steal
		idle := t.Idle + t.Iowait
		add("system.cpu.time", "s", total)
		if c.previousTotal > 0 && total > c.previousTotal && idle >= c.previousIdle {
			add("system.cpu.utilization", "1", max(0, min(1, 1-(idle-c.previousIdle)/(total-c.previousTotal))))
		}
		c.previousTotal, c.previousIdle = total, idle
	} else {
		failed("cpu_unavailable")
	}
	if m, err := mem.VirtualMemoryWithContext(ctx); err == nil {
		add("system.memory.limit", "By", float64(m.Total))
		add("system.memory.usage", "By", float64(m.Used))
		add("system.memory.available", "By", float64(m.Available))
	} else {
		failed("memory_unavailable")
	}
	if m, err := mem.SwapMemoryWithContext(ctx); err == nil {
		add("system.paging.usage", "By", float64(m.Used))
		add("system.paging.limit", "By", float64(m.Total))
	} else {
		failed("paging_unavailable")
	}
	if uptime, err := systemUptime(ctx); err == nil {
		add("system.uptime", "s", uptime)
	} else {
		failed("uptime_unavailable")
	}
	if networks, err := gnet.IOCountersWithContext(ctx, false); err == nil && len(networks) == 1 {
		add("system.network.receive", "By", float64(networks[0].BytesRecv))
		add("system.network.transmit", "By", float64(networks[0].BytesSent))
		add("system.network.errors", "{error}", float64(networks[0].Errin+networks[0].Errout))
	} else {
		failed("network_unavailable")
	}
	if drives, err := disk.IOCountersWithContext(ctx); err == nil {
		names := make([]string, 0, len(drives))
		for name := range drives {
			names = append(names, name)
		}
		sort.Strings(names)
		for _, name := range names[:min(len(names), 32)] {
			if !deviceName.MatchString(name) {
				failed("disk_identity_unavailable")
				continue
			}
			d := drives[name]
			for direction, value := range map[string]uint64{"read": d.ReadBytes, "write": d.WriteBytes} {
				samples = append(samples, sample{Name: "system.disk.io", Unit: "By", Value: float64(value),
					Attributes: map[string]string{"system.device": name, "disk.io.direction": direction}})
			}
		}
		if len(names) > 32 {
			add("kua.host.disk_sample.limit_reached", "1", 1)
		}
	} else {
		failed("disk_unavailable")
	}
	// Only the agent's installation filesystem is queried. Enumerating mounts can
	// block on disconnected network filesystems and expose private mount names.
	if usage, err := disk.UsageWithContext(ctx, stateFilesystem); err == nil {
		add("system.filesystem.usage", "By", float64(usage.Used))
		add("system.filesystem.limit", "By", float64(usage.Total))
	} else {
		failed("filesystem_unavailable")
	}
	if cfg.CollectProcesses {
		pids, limited, err := processIDs(ctx, 128)
		if err != nil {
			failed("processes_unavailable")
		} else {
			examined, inaccessible, resident := summarizeProcesses(ctx, pids, func(ctx context.Context, pid int32) (uint64, error) {
				p, err := process.NewProcessWithContext(ctx, pid)
				if err != nil {
					return 0, err
				}
				m, err := p.MemoryInfoWithContext(ctx)
				if err != nil {
					return 0, err
				}
				return m.RSS, nil
			})
			add("kua.host.process_sample.count", "{process}", float64(examined))
			add("kua.host.process_sample.memory", "By", float64(resident))
			add("kua.host.process_sample.inaccessible", "{process}", float64(inaccessible))
			if limited {
				add("kua.host.process_sample.limit_reached", "1", 1)
			}
		}
	}
	if cfg.CollectServices {
		counts, limited, err := serviceCounts(ctx)
		if err != nil {
			failed("services_unavailable")
		} else {
			for status, count := range counts {
				samples = append(samples, sample{Name: "system.service.count", Unit: "{service}", Value: float64(count),
					Attributes: map[string]string{"status": status}})
			}
			if limited {
				add("kua.host.service_sample.limit_reached", "1", 1)
			}
		}
	}
	samples = append(samples, collectIntegrations(ctx, cfg.Integrations)...)
	if self, err := process.NewProcessWithContext(ctx, int32(os.Getpid())); err == nil {
		if m, err := self.MemoryInfoWithContext(ctx); err == nil {
			add("kua.agent.memory.usage", "By", float64(m.RSS))
		} else {
			failed("self_memory_unavailable")
		}
		if t, err := self.TimesWithContext(ctx); err == nil {
			add("kua.agent.cpu.time", "s", t.User+t.System)
		} else {
			failed("self_cpu_unavailable")
		}
	} else {
		failed("self_unavailable")
	}
	add("kua.agent.collection.duration", "s", time.Since(started).Seconds())
	return samples
}

func summarizeProcesses(ctx context.Context, pids []int32, resident func(context.Context, int32) (uint64, error)) (int, int, uint64) {
	var examined, inaccessible int
	var memory uint64
	for _, pid := range pids {
		if ctx.Err() != nil {
			inaccessible += len(pids) - examined - inaccessible
			break
		}
		rss, err := resident(ctx, pid)
		if err != nil {
			inaccessible++
			continue
		}
		memory += rss
		examined++
	}
	return examined, inaccessible, memory
}

// These JSON types deliberately have no fields for arguments, paths or environment.
type attribute struct {
	Key   string            `json:"key"`
	Value map[string]string `json:"value"`
}

func stringAttribute(key, value string) attribute {
	return attribute{Key: key, Value: map[string]string{"stringValue": value}}
}

type metricPoint struct {
	Time       string      `json:"timeUnixNano"`
	Value      float64     `json:"asDouble"`
	Attributes []attribute `json:"attributes,omitempty"`
}

type metric struct {
	Name  string `json:"name"`
	Unit  string `json:"unit"`
	Gauge struct {
		Points []metricPoint `json:"dataPoints"`
	} `json:"gauge"`
}

func encodeMetrics(id identity, at time.Time, samples []sample) ([]byte, error) {
	metrics := []metric{}
	byName := map[string]int{}
	for _, s := range samples {
		if math.IsNaN(s.Value) || math.IsInf(s.Value, 0) {
			return nil, errors.New("collector produced a non-finite metric")
		}
		index, exists := byName[s.Name]
		if !exists {
			index = len(metrics)
			metrics = append(metrics, metric{Name: s.Name, Unit: s.Unit})
			byName[s.Name] = index
		}
		point := metricPoint{Time: strconv.FormatInt(at.UnixNano(), 10), Value: s.Value}
		for k, v := range s.Attributes {
			point.Attributes = append(point.Attributes, stringAttribute(k, v))
		}
		metrics[index].Gauge.Points = append(metrics[index].Gauge.Points, point)
	}
	resource := map[string]any{"attributes": []attribute{
		stringAttribute("service.name", "kua-host"),
		stringAttribute("service.version", version),
		stringAttribute("host.id", id.HostID),
		stringAttribute("host.type", runtime.GOOS),
	}}
	return json.Marshal(map[string]any{"resourceMetrics": []any{map[string]any{
		"resource": resource, "scopeMetrics": []any{map[string]any{
			"scope": map[string]string{"name": "dev.kua.host", "version": version}, "metrics": metrics,
		}},
	}}})
}
