package main

import (
	"context"
	"errors"
	"strings"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/svc"
	"golang.org/x/sys/windows/svc/eventlog"
	"golang.org/x/sys/windows/svc/mgr"
)

const serviceName = "KuaHostAgent"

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
			if err != nil {
				h.log.Error(1, err.Error())
				return true, 1
			}
			return false, 0
		case request := <-requests:
			switch request.Cmd {
			case svc.Interrogate:
				statuses <- request.CurrentStatus
			case svc.Stop, svc.Shutdown:
				statuses <- svc.Status{State: svc.StopPending, WaitHint: 20000}
				cancel()
				if err := <-done; err != nil {
					h.log.Error(1, err.Error())
					return true, 1
				}
				return false, 0
			}
		}
	}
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
	return svc.Run(serviceName, &serviceHandler{cfg: c, dir: dir, log: log})
}
