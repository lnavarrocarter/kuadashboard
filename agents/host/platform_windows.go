package main

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"unsafe"

	"github.com/shirou/gopsutil/v4/host"
	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/eventlog"
	"golang.org/x/sys/windows/svc/mgr"
)

const serviceName = "KuaHostAgent"

// Same budget as the Linux unit (MemoryMax=128M, CPUQuota=10%).
const (
	jobMemoryLimit = 128 * 1024 * 1024
	jobCPURate     = 1000 // hundredths of a percent: 10%

	jobCPURateControlEnable  = 0x1
	jobCPURateControlHardCap = 0x4
)

// JOBOBJECT_CPU_RATE_CONTROL_INFORMATION (winnt.h); x/sys/windows has no type for it.
type jobCPURateControl struct {
	ControlFlags uint32
	CPURate      uint32
}

func jobLimits() (windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION, jobCPURateControl) {
	var memory windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	memory.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_PROCESS_MEMORY
	memory.ProcessMemoryLimit = jobMemoryLimit
	return memory, jobCPURateControl{ControlFlags: jobCPURateControlEnable | jobCPURateControlHardCap, CPURate: jobCPURate}
}

// limitJob applies the agent's memory and CPU budget to a Job Object.
func limitJob(job windows.Handle) error {
	memory, cpu := jobLimits()
	if _, err := windows.SetInformationJobObject(job, windows.JobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&memory)), uint32(unsafe.Sizeof(memory))); err != nil {
		return fmt.Errorf("memory limit: %w", err)
	}
	if _, err := windows.SetInformationJobObject(job, windows.JobObjectCpuRateControlInformation,
		uintptr(unsafe.Pointer(&cpu)), uint32(unsafe.Sizeof(cpu))); err != nil {
		return fmt.Errorf("CPU limit: %w", err)
	}
	return nil
}

// applyResourceLimits puts the service process in a limited Job Object. The
// handle stays open for the life of the process, which keeps the job alive.
func applyResourceLimits() error {
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return fmt.Errorf("create job: %w", err)
	}
	if err := limitJob(job); err != nil {
		windows.CloseHandle(job)
		return err
	}
	if err := windows.AssignProcessToJobObject(job, windows.CurrentProcess()); err != nil {
		windows.CloseHandle(job)
		return fmt.Errorf("assign job: %w", err)
	}
	return nil
}

func processIDs(ctx context.Context, limit int) ([]int32, bool, error) {
	if err := ctx.Err(); err != nil {
		return nil, false, err
	}
	ids := make([]uint32, limit+1)
	var size uint32
	if err := windows.EnumProcesses(ids, &size); err != nil {
		return nil, false, errors.New("process inventory unavailable")
	}
	count := int(size / 4)
	pids := []int32{}
	for _, id := range ids[:min(count, len(ids))] {
		if id > 0 && id <= 0x7fffffff && len(pids) < limit {
			pids = append(pids, int32(id))
		}
	}
	return pids, count >= limit, nil
}

func serviceCounts(ctx context.Context) (map[string]int, bool, error) {
	handle, err := windows.OpenSCManager(nil, nil, windows.SC_MANAGER_CONNECT|windows.SC_MANAGER_ENUMERATE_SERVICE)
	if err != nil {
		return nil, false, errors.New("service manager access denied")
	}
	manager := &mgr.Mgr{Handle: handle}
	defer manager.Disconnect()
	names, err := manager.ListServices()
	if err != nil {
		return nil, false, errors.New("service enumeration denied")
	}
	counts := map[string]int{"running": 0, "stopped": 0, "other": 0, "inaccessible": 0}
	for _, name := range names[:min(len(names), 512)] {
		if err := ctx.Err(); err != nil {
			return nil, false, err
		}
		namePointer, err := windows.UTF16PtrFromString(name)
		if err != nil {
			counts["inaccessible"]++
			continue
		}
		serviceHandle, err := windows.OpenService(manager.Handle, namePointer, windows.SERVICE_QUERY_STATUS)
		if err != nil {
			counts["inaccessible"]++
			continue
		}
		service := &mgr.Service{Name: name, Handle: serviceHandle}
		status, err := service.Query()
		service.Close()
		if err != nil {
			counts["inaccessible"]++
		} else if status.State == svc.Running {
			counts["running"]++
		} else if status.State == svc.Stopped {
			counts["stopped"]++
		} else {
			counts["other"]++
		}
	}
	return counts, len(names) > 512, nil
}

type eventWriter struct{ log *eventlog.Log }

func (w eventWriter) Write(b []byte) (int, error) {
	if err := w.log.Warning(1, strings.TrimSpace(string(b))); err != nil {
		return 0, err
	}
	return len(b), nil
}

type serviceHandler struct {
	cfg config
	dir string
	log *eventlog.Log
}

func (h *serviceHandler) Execute(_ []string, requests <-chan svc.ChangeRequest, statuses chan<- svc.Status) (bool, uint32) {
	statuses <- svc.Status{State: svc.StartPending}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- runAgentLogged(ctx, h.cfg, h.dir, eventWriter{h.log}) }()
	statuses <- svc.Status{State: svc.Running, Accepts: svc.AcceptStop | svc.AcceptShutdown}
	for {
		select {
		case err := <-done:
			return h.exit(err)
		case request := <-requests:
			switch request.Cmd {
			case svc.Interrogate:
				statuses <- request.CurrentStatus
			case svc.Stop, svc.Shutdown:
				statuses <- svc.Status{State: svc.StopPending, WaitHint: 20000}
				cancel()
				return h.exit(<-done)
			}
		}
	}
}

// exit maps the agent result to the service exit status. A stop that needs the
// operator ends cleanly so the recovery actions do not restart it in a loop;
// any other error is a failure and the Service Control Manager restarts it.
func (h *serviceHandler) exit(err error) (bool, uint32) {
	if err != nil {
		h.log.Error(1, err.Error())
	}
	return serviceExit(err)
}

func serviceExit(err error) (bool, uint32) {
	if err == nil || errors.Is(err, errOperatorAction) {
		return false, 0
	}
	return true, 1
}

func runPlatform(ctx context.Context, c config, dir string) error {
	service, err := svc.IsWindowsService()
	if err != nil {
		return errors.New("cannot detect Windows Service context")
	}
	if !service {
		return runAgent(ctx, c, dir)
	}
	log, err := eventlog.Open(serviceName)
	if err != nil {
		return errors.New("cannot open agent Event Log source")
	}
	defer log.Close()
	if err := applyResourceLimits(); err != nil {
		// Not fatal: the agent stays useful, and the Event Log records the gap.
		log.Warning(1, "resource limits not applied: "+err.Error())
	}
	return svc.Run(serviceName, &serviceHandler{cfg: c, dir: dir, log: log})
}

func systemUptime(ctx context.Context) (float64, error) {
	seconds, err := host.UptimeWithContext(ctx)
	return float64(seconds), err
}
