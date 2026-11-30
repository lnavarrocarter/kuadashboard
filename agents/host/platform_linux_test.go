package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func protectTestDir(t *testing.T, dir string) {
	t.Helper()
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
}

func TestPrivateFilesRejectWorldReadableAndSymlinks(t *testing.T) {
	dir := testDir(t)
	file := filepath.Join(dir, "secret")
	os.WriteFile(file, []byte("secret"), 0644)
	if _, err := readPrivate(file, 100); err == nil {
		t.Fatal("world-readable credential accepted")
	}
	os.Chmod(file, 0600)
	link := filepath.Join(dir, "link")
	os.Symlink(file, link)
	if _, err := readPrivate(link, 100); err == nil {
		t.Fatal("symlink credential accepted")
	}
	os.WriteFile(filepath.Join(dir, "queue.json"), []byte("{"), 0600)
	if _, _, err := loadQueue(dir, testConfig(), time.Now()); err == nil {
		t.Fatal("corrupt queue silently discarded")
	}
}

func TestServiceInventoryIsBoundedAndDropsNames(t *testing.T) {
	rows := strings.Repeat("private.service loaded active running private description\n", 600)
	counts, limited, err := parseServices(rows)
	if err != nil || !limited || counts["running"] != 512 {
		t.Fatal("service inventory not bounded")
	}
	if _, _, err := parseServices("private.service missing-fields"); err == nil {
		t.Fatal("incomplete service output reported as healthy zero counts")
	}
	out := boundedOutput{}
	if _, err := out.Write(make([]byte, 65537)); err == nil || len(out.data) > 65536 {
		t.Fatal("service output buffer not bounded")
	}
}

func TestKernelThreadParsing(t *testing.T) {
	cases := []struct {
		stat           string
		kthread, valid bool
	}{
		{"2 (kthreadd) S 0 0 0 0 -1 2129984 0 0 0 0 0 0", true, true},
		{"1234 (my (odd) proc) S 1 1234 1234 0 -1 4194560 120 0 0 0", false, true},
		{"77 (bash) S 1 77 77 34816 77", false, false},
		{"garbage", false, false},
	}
	for _, tc := range cases {
		kthread, ok := kernelThread(tc.stat)
		if kthread != tc.kthread || ok != tc.valid {
			t.Fatalf("%q: got kthread=%v ok=%v", tc.stat, kthread, ok)
		}
	}
}

func TestProcessSampleSkipsKernelThreads(t *testing.T) {
	pids, limited, err := processIDs(t.Context(), maxProcessScan)
	if err != nil {
		t.Fatal(err)
	}
	self := int32(os.Getpid())
	foundSelf := false
	for _, pid := range pids {
		if pid == 2 {
			t.Fatal("kthreadd (PID 2) is in the process sample")
		}
		foundSelf = foundSelf || pid == self
	}
	if !limited && !foundSelf {
		t.Fatal("the test process is missing from a complete process sample")
	}
}

func TestUptimeComesFromProcUptime(t *testing.T) {
	if got, err := parseUptime("144.21 287.03\n"); err != nil || got != 144.21 {
		t.Fatalf("got %v, %v", got, err)
	}
	for _, bad := range []string{"", "abc 1", "-5 1", "NaN 1"} {
		if _, err := parseUptime(bad); err == nil {
			t.Fatalf("accepted %q", bad)
		}
	}
	if _, err := systemUptime(t.Context()); err != nil {
		t.Fatal(err)
	}
}
