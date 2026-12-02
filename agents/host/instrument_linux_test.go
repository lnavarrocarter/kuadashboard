package main

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// fakeSystemd points instrument at a temporary unit directory and records systemctl calls.
func fakeSystemd(t *testing.T, environment string, exists bool) *[]string {
	t.Helper()
	savedDir, savedCtl, savedRoot := systemdUnitDir, systemctl, isRoot
	t.Cleanup(func() { systemdUnitDir, systemctl, isRoot = savedDir, savedCtl, savedRoot })
	systemdUnitDir = t.TempDir()
	isRoot = func() bool { return true }
	calls := []string{}
	systemctl = func(_ context.Context, args ...string) ([]byte, error) {
		calls = append(calls, strings.Join(args, " "))
		if args[0] == "show" {
			if !exists {
				return []byte("FragmentPath=\nEnvironment=\n"), nil
			}
			return []byte("FragmentPath=/etc/systemd/system/app.service\nEnvironment=" + environment + "\n"), nil
		}
		return nil, nil
	}
	return &calls
}

func writeJavaAgent(t *testing.T, valid bool) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "opentelemetry-javaagent.jar")
	content := "not the agent"
	if !valid {
		content = "a tampered agent"
	}
	os.WriteFile(path, []byte(content), 0644)
	if valid {
		saved := javaAgentSHA256Override
		t.Cleanup(func() { javaAgentSHA256Override = saved })
		javaAgentSHA256Override = "92491513da3d0aa0bfa09e50b8586054b30632dd90cfc0e48fa44fb30942c64f"
	}
	return path
}

func TestDropInIsWrittenOnlyWithYesAndNeverRestarts(t *testing.T) {
	calls := fakeSystemd(t, "PORT=8080", true)
	saved := runPython
	defer func() { runPython = saved }()
	runPython = func(context.Context, string, ...string) ([]byte, error) {
		return []byte("/srv/venv/lib/python3.12/site-packages/opentelemetry/instrumentation/auto_instrumentation"), nil
	}
	args := []string{"python", "-service", "billing", "-python", "/srv/venv/bin/python", "-unit", "app.service", "-apply"}
	var out bytes.Buffer
	if err := instrument(context.Background(), args, &out); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(systemdUnitDir, "app.service.d", dropInName)
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) || !strings.Contains(out.String(), "Nothing was changed") {
		t.Fatal("drop-in written without -yes")
	}
	out.Reset()
	if err := instrument(context.Background(), append(args, "-yes"), &out); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(path)
	if err != nil || !strings.HasPrefix(string(data), dropInMarker) || !strings.Contains(string(data), `Environment="OTEL_SERVICE_NAME=billing"`) {
		t.Fatalf("drop-in %q", data)
	}
	for _, call := range *calls {
		if strings.Contains(call, "restart") || strings.Contains(call, "start") || strings.Contains(call, "stop") {
			t.Fatalf("instrument ran systemctl %s", call)
		}
	}
	if !strings.Contains(out.String(), "systemctl restart app.service") {
		t.Fatal("restart command not printed")
	}
	// Re-applying our own drop-in is allowed; removing restores the unit.
	if err := instrument(context.Background(), append(args, "-yes"), &out); err != nil {
		t.Fatalf("re-apply: %v", err)
	}
	out.Reset()
	if err := instrument(context.Background(), []string{"remove", "-unit", "app.service"}, &out); err != nil || !strings.Contains(out.String(), "Nothing was changed") {
		t.Fatal("remove without -yes changed something")
	}
	if err := instrument(context.Background(), []string{"remove", "-unit", "app.service", "-yes"}, &out); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Dir(path)); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("drop-in directory left behind")
	}
}

func TestDropInRefusesConflictsForeignFilesAndUnverifiedAgents(t *testing.T) {
	fakeSystemd(t, "JAVA_TOOL_OPTIONS=-Xmx1g OTHER=1", true)
	agent := writeJavaAgent(t, true)
	err := instrument(context.Background(), []string{"java", "-service", "orders", "-javaagent", agent, "-unit", "app.service", "-apply", "-yes"}, &bytes.Buffer{})
	if err == nil || !strings.Contains(err.Error(), "JAVA_TOOL_OPTIONS") {
		t.Fatalf("existing JAVA_TOOL_OPTIONS overridden: %v", err)
	}

	fakeSystemd(t, "", true)
	unverified := writeJavaAgent(t, false)
	if err := instrument(context.Background(), []string{"java", "-service", "orders", "-javaagent", unverified, "-unit", "app.service", "-apply", "-yes"}, &bytes.Buffer{}); err == nil {
		t.Fatal("unverified Java agent accepted")
	}

	fakeSystemd(t, "", false)
	if err := instrument(context.Background(), []string{"java", "-service", "orders", "-javaagent", agent, "-unit", "missing.service", "-apply", "-yes"}, &bytes.Buffer{}); err == nil {
		t.Fatal("missing unit accepted")
	}

	fakeSystemd(t, "", true)
	foreign := filepath.Join(systemdUnitDir, "app.service.d", dropInName)
	os.MkdirAll(filepath.Dir(foreign), 0755)
	os.WriteFile(foreign, []byte("[Service]\nEnvironment=A=1\n"), 0644)
	if err := instrument(context.Background(), []string{"java", "-service", "orders", "-javaagent", agent, "-unit", "app.service", "-apply", "-yes"}, &bytes.Buffer{}); err == nil {
		t.Fatal("foreign drop-in replaced")
	}
	if err := instrument(context.Background(), []string{"remove", "-unit", "app.service", "-yes"}, &bytes.Buffer{}); err == nil {
		t.Fatal("foreign drop-in removed")
	}

	fakeSystemd(t, "", true)
	isRoot = func() bool { return false }
	if err := instrument(context.Background(), []string{"java", "-service", "orders", "-javaagent", agent, "-unit", "app.service", "-apply", "-yes"}, &bytes.Buffer{}); err == nil {
		t.Fatal("non-root wrote a drop-in")
	}
}
