package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"unsafe"

	"golang.org/x/sys/windows"
)

func protectTestDir(t *testing.T, dir string) {
	t.Helper()
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		t.Fatal(err)
	}
	sd, err := windows.SecurityDescriptorFromString("D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;" + user.User.Sid.String() + ")")
	if err != nil {
		t.Fatal(err)
	}
	acl, _, err := sd.DACL()
	if err != nil {
		t.Fatal(err)
	}
	if err := windows.SetNamedSecurityInfo(dir, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION, nil, nil, acl, nil); err != nil {
		t.Fatal(err)
	}
}

func TestWindowsCredentialsRejectBroadReadACL(t *testing.T) {
	dir := testDir(t)
	file := filepath.Join(dir, "identity.json")
	if err := os.WriteFile(file, []byte("{}"), 0600); err != nil {
		t.Fatal(err)
	}
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		t.Fatal(err)
	}
	sd, err := windows.SecurityDescriptorFromString("D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;" + user.User.Sid.String() + ")(A;;FR;;;WD)")
	if err != nil {
		t.Fatal(err)
	}
	acl, _, err := sd.DACL()
	if err != nil {
		t.Fatal(err)
	}
	if err := windows.SetNamedSecurityInfo(file, windows.SE_FILE_OBJECT, windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION, nil, nil, acl, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := readPrivate(file, 100); err == nil {
		t.Fatal("Everyone could read an accepted credential file")
	}
}

func TestServiceLimitsMatchTheLinuxUnit(t *testing.T) {
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer windows.CloseHandle(job)
	if err := limitJob(job); err != nil {
		t.Fatal(err)
	}
	var memory windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	if err := windows.QueryInformationJobObject(job, windows.JobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&memory)), uint32(unsafe.Sizeof(memory)), nil); err != nil {
		t.Fatal(err)
	}
	if memory.BasicLimitInformation.LimitFlags&windows.JOB_OBJECT_LIMIT_PROCESS_MEMORY == 0 || memory.ProcessMemoryLimit != 128*1024*1024 {
		t.Fatal("process memory limit is not 128 MiB")
	}
	var cpu jobCPURateControl
	if err := windows.QueryInformationJobObject(job, windows.JobObjectCpuRateControlInformation,
		uintptr(unsafe.Pointer(&cpu)), uint32(unsafe.Sizeof(cpu)), nil); err != nil {
		t.Fatal(err)
	}
	if cpu.ControlFlags&(jobCPURateControlEnable|jobCPURateControlHardCap) != jobCPURateControlEnable|jobCPURateControlHardCap || cpu.CPURate != 1000 {
		t.Fatal("CPU is not hard-capped at 10%")
	}
}

func TestOperatorStopsEndTheServiceWithoutRecovery(t *testing.T) {
	if failed, code := serviceExit(nil); failed || code != 0 {
		t.Fatal("clean stop reported as failure")
	}
	if failed, code := serviceExit(fmt.Errorf("revoked: %w", errOperatorAction)); failed || code != 0 {
		t.Fatal("operator stop would trigger recovery restarts")
	}
	if failed, code := serviceExit(errors.New("cannot persist state file")); !failed || code == 0 {
		t.Fatal("unexpected failure would not trigger recovery")
	}
}
