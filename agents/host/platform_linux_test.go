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
