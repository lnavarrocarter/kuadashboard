package main

import (
	"bytes"
	"context"
	"strings"
	"testing"
)

func TestInstrumentPrintsStepsWithoutSecretsOrChanges(t *testing.T) {
	var out bytes.Buffer
	if err := instrument(context.Background(), []string{"java", "-service", "orders"}, &out); err != nil {
		t.Fatal(err)
	}
	text := out.String()
	for _, want := range []string{javaAgentURL, javaAgentSHA256, "sha256sum -c", "JAVA_TOOL_OPTIONS=-javaagent:" + defaultJavaAgent,
		"OTEL_SERVICE_NAME=orders", "OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318", "OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf",
		"OTEL_METRICS_EXPORTER=none", "Nothing below runs by itself"} {
		if !strings.Contains(text, want) {
			t.Fatalf("missing %q in:\n%s", want, text)
		}
	}
	for _, secret := range []string{"Authorization", "HEADERS", "token", "7190", "7443"} {
		if strings.Contains(text, secret) {
			t.Fatalf("instructions mention %q", secret)
		}
	}
	out.Reset()
	if err := instrument(context.Background(), []string{"python", "-service", "billing", "-metrics", "-port", "14318", "-env"}, &out); err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(out.String()), "\n")
	if lines[0] != "PYTHONPATH=<site-packages>/opentelemetry/instrumentation/auto_instrumentation" ||
		!strings.Contains(out.String(), "OTEL_METRICS_EXPORTER=otlp") || !strings.Contains(out.String(), "127.0.0.1:14318") {
		t.Fatalf("env %q", out.String())
	}
	for _, bad := range [][]string{{"ruby", "-service", "x"}, {"java"}, {"java", "-service", "a b"}, {"java", "-service", "x", "-port", "80"},
		{"python", "-service", "x", "-python", "venv/bin/python"}, {"java", "-service", "x", "-javaagent", "agent.jar"},
		{"python", "-service", "x", "-unit", "app.service", "-apply", "-yes"}} {
		if err := instrument(context.Background(), bad, &out); err == nil {
			t.Fatalf("accepted %v", bad)
		}
	}
}

func TestPythonInterpreterIsAskedForTheAutoInstrumentationPath(t *testing.T) {
	saved := runPython
	defer func() { runPython = saved }()
	var asked []string
	runPython = func(_ context.Context, python string, args ...string) ([]byte, error) {
		asked = append([]string{python}, args...)
		return []byte("/srv/app/venv/lib/python3.12/site-packages/opentelemetry/instrumentation/auto_instrumentation\n"), nil
	}
	var out bytes.Buffer
	if err := instrument(context.Background(), []string{"python", "-service", "billing", "-python", "/srv/app/venv/bin/python", "-env"}, &out); err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(out.String(), "PYTHONPATH=/srv/app/venv/lib/python3.12/site-packages/opentelemetry/instrumentation/auto_instrumentation\n") {
		t.Fatalf("env %q", out.String())
	}
	if asked[0] != "/srv/app/venv/bin/python" || asked[1] != "-I" {
		t.Fatalf("interpreter call %v must be isolated (-I)", asked)
	}
}

func TestInstrumentNodeAndSampling(t *testing.T) {
	var out bytes.Buffer
	if err := instrument(context.Background(), []string{"node", "-service", "shop-api", "-sample", "0.1", "-env"}, &out); err != nil {
		t.Fatal(err)
	}
	env := out.String()
	for _, want := range []string{"NODE_OPTIONS=--require @opentelemetry/auto-instrumentations-node/register",
		"OTEL_NODE_RESOURCE_DETECTORS=env,process", "OTEL_SEMCONV_STABILITY_OPT_IN=http,database",
		"OTEL_TRACES_SAMPLER=parentbased_traceidratio", "OTEL_TRACES_SAMPLER_ARG=0.1"} {
		if !strings.Contains(env, want) {
			t.Fatalf("missing %q in %s", want, env)
		}
	}
	if strings.Contains(env, "host") && strings.Contains(env, "DETECTORS=env,host") {
		t.Fatal("the host detector would send the machine ID")
	}
	out.Reset()
	instrument(context.Background(), []string{"node", "-service", "shop-api"}, &out)
	if !strings.Contains(out.String(), "npm install "+nodeAutoInstr+" "+nodeAPI) || strings.Contains(out.String(), "OTEL_TRACES_SAMPLER") {
		t.Fatalf("node instructions %s", out.String())
	}
	for _, bad := range []string{"-1", "1.5"} {
		if instrument(context.Background(), []string{"node", "-service", "x", "-sample", bad}, &out) == nil {
			t.Fatalf("sample %s accepted", bad)
		}
	}
}
