package main

import (
	"context"
	"errors"
	"sort"

	"unsafe"

	"golang.org/x/sys/windows"
)

// Docker on Windows uses a named pipe; this agent only supports the Linux socket.
const dockerUnsupported = true

var (
	pdh                       = windows.NewLazySystemDLL("pdh.dll")
	pdhOpenQuery              = pdh.NewProc("PdhOpenQueryW")
	pdhAddEnglishCounter      = pdh.NewProc("PdhAddEnglishCounterW")
	pdhCollectQueryData       = pdh.NewProc("PdhCollectQueryData")
	pdhGetFormattedCounterArr = pdh.NewProc("PdhGetFormattedCounterArrayW")
	pdhCloseQuery             = pdh.NewProc("PdhCloseQuery")
)

const (
	pdhFmtDouble        = 0x00000200
	pdhMoreData         = 0x800007D2
	pdhNoObject         = 0xC0000BB8
	pdhCstatusNoCounter = 0xC0000BB9
	pdhAccessDenied     = 0xC0000BDB
	pdhCstatusValidData = 0x00000000
	pdhCstatusNewData   = 0x00000001
)

// PDH_FMT_COUNTERVALUE_ITEM_DOUBLE: name pointer, then a PDH_FMT_COUNTERVALUE
// whose union is 8-byte aligned after the 4-byte status.
type pdhItem struct {
	Name   *uint16
	Status uint32
	_      uint32
	Value  float64
}

type pdhError uint32

func (e pdhError) Error() string { return "pdh error" }

func pdhStatus(err error) string {
	var code pdhError
	if errors.As(err, &code) {
		switch uint32(code) {
		case pdhNoObject, pdhCstatusNoCounter:
			return statusNotInstalled
		case pdhAccessDenied, uint32(windows.ERROR_ACCESS_DENIED):
			return statusForbidden
		}
	}
	return statusUnreachable
}

// readCounterArray returns instance → value for a wildcard counter path.
func readCounterArray(path string) (map[string]float64, error) {
	var query windows.Handle
	if r, _, _ := pdhOpenQuery.Call(0, 0, uintptr(unsafe.Pointer(&query))); r != 0 {
		return nil, pdhError(r)
	}
	defer pdhCloseQuery.Call(uintptr(query))
	p, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return nil, err
	}
	var counter windows.Handle
	if r, _, _ := pdhAddEnglishCounter.Call(uintptr(query), uintptr(unsafe.Pointer(p)), 0, uintptr(unsafe.Pointer(&counter))); r != 0 {
		return nil, pdhError(r)
	}
	if r, _, _ := pdhCollectQueryData.Call(uintptr(query)); r != 0 {
		return nil, pdhError(r)
	}
	var size, count uint32
	r, _, _ := pdhGetFormattedCounterArr.Call(uintptr(counter), pdhFmtDouble, uintptr(unsafe.Pointer(&size)), uintptr(unsafe.Pointer(&count)), 0)
	if r != pdhMoreData {
		if r == 0 {
			return map[string]float64{}, nil
		}
		return nil, pdhError(r)
	}
	buf := make([]byte, size)
	r, _, _ = pdhGetFormattedCounterArr.Call(uintptr(counter), pdhFmtDouble, uintptr(unsafe.Pointer(&size)), uintptr(unsafe.Pointer(&count)), uintptr(unsafe.Pointer(&buf[0])))
	if r != 0 {
		return nil, pdhError(r)
	}
	items := unsafe.Slice((*pdhItem)(unsafe.Pointer(&buf[0])), count)
	out := map[string]float64{}
	for _, item := range items {
		if item.Status != pdhCstatusValidData && item.Status != pdhCstatusNewData {
			continue
		}
		out[windows.UTF16PtrToString(item.Name)] = item.Value
	}
	return out, nil
}

// collectIIS reads IIS performance counters, which LocalService can read
// without administrator rights or access to applicationHost.config.
func collectIIS(ctx context.Context) integrationResult {
	connections, err := readCounterArray(`\Web Service(*)\Current Connections`)
	if err != nil {
		return integrationResult{status: pdhStatus(err)}
	}
	requests, err := readCounterArray(`\Web Service(*)\Total Method Requests`)
	if err != nil {
		return integrationResult{status: pdhStatus(err)}
	}
	pools, poolErr := readCounterArray(`\APP_POOL_WAS(*)\Current Application Pool State`)
	if ctx.Err() != nil {
		return integrationResult{status: statusUnreachable}
	}
	status := statusOK
	samples := []sample{}
	sites := iisInstances(connections)
	if len(sites) > maxIISInstances {
		sites, status = sites[:maxIISInstances], statusPartial
	}
	for _, site := range sites {
		samples = append(samples,
			sample{Name: "iis.connections.current", Unit: "{connection}", Value: connections[site], Attributes: map[string]string{"iis.site": site}})
		if value, ok := requests[site]; ok {
			samples = append(samples, sample{Name: "iis.requests", Unit: "{request}", Value: value, Attributes: map[string]string{"iis.site": site}})
		}
	}
	if poolErr != nil {
		// Sites without application pool states still count as collected.
		status = statusPartial
	} else {
		names := iisInstances(pools)
		if len(names) > maxIISInstances {
			names, status = names[:maxIISInstances], statusPartial
		}
		for _, pool := range names {
			samples = append(samples, sample{Name: "iis.app_pool.state", Unit: "1", Value: 1,
				Attributes: map[string]string{"iis.app_pool": pool, "status": appPoolState(pools[pool])}})
		}
		status = siteCoverage(status, len(sites), len(names))
	}
	return integrationResult{status: status, samples: samples}
}

// siteCoverage: Windows lists per-site Web Service counters only to
// Administrators and Performance Monitor Users, while application pool states
// stay readable. Pools without any readable site therefore mean a missing
// permission, not an IIS without sites, and must not be reported as ok.
func siteCoverage(status string, sites, pools int) string {
	if status == statusOK && pools > 0 && sites == 0 {
		return statusPartial
	}
	return status
}

// iisInstances drops the _Total aggregate and names KUA would reject.
func iisInstances(values map[string]float64) []string {
	names := []string{}
	for name := range values {
		if name != "_Total" && iisNamePattern.MatchString(name) {
			names = append(names, name)
		}
	}
	sort.Strings(names)
	return names
}

// appPoolState maps APP_POOL_WAS "Current Application Pool State".
func appPoolState(value float64) string {
	switch int(value) {
	case 3:
		return "running"
	case 1, 2:
		return "starting"
	case 4, 6:
		return "stopping"
	case 5:
		return "stopped"
	case 7:
		return "deleting"
	}
	return "other"
}

// Runtime detection reads Linux /proc; Windows reports none.
func runtimeCandidates(context.Context) (map[string]int, error) {
	return nil, errors.New("runtime detection is not available on Windows")
}
