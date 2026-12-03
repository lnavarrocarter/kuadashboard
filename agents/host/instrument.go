package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
)

// kua-host instrument (#381): explicit OpenTelemetry instrumentation for Java
// and Python applications, exporting to the agent's local relay so no secret
// reaches the application. By default it only prints the steps. With
// `--unit <name>.service --apply --yes` it writes one systemd drop-in with the
// environment and reloads systemd's configuration; it never restarts the
// application. `kua-host instrument remove --unit <name>.service --yes` deletes
// only that drop-in, which restores the previous configuration exactly.

const (
	javaAgentVersion = "2.33.1"
	javaAgentSHA256  = "e43a270df53c6f423e0ab157be9c27ccc01d5dc3232e162fe54777573db2f149"
	javaAgentURL     = "https://github.com/open-telemetry/opentelemetry-java-instrumentation/releases/download/v" + javaAgentVersion + "/opentelemetry-javaagent.jar"
	defaultJavaAgent = "/opt/opentelemetry/opentelemetry-javaagent.jar"
	pythonDistro     = "opentelemetry-distro==0.66b2"
	pythonExporter   = "opentelemetry-exporter-otlp-proto-http==1.45.2"
	nodeAutoInstr    = "@opentelemetry/auto-instrumentations-node@0.83.1"
	nodeAPI          = "@opentelemetry/api@1.10.0"
	dropInName       = "kua-otel.conf"
	dropInMarker     = "# Written by kua-host instrument (#381)."
)

var (
	serviceNamePattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$`)
	unitPattern        = regexp.MustCompile(`^[A-Za-z0-9@_.-]{1,200}\.service$`)
	// Package variables so tests can use a temporary directory and a fake systemctl.
	systemdUnitDir = "/etc/systemd/system"
	systemctl      = func(ctx context.Context, args ...string) ([]byte, error) {
		cmd := exec.CommandContext(ctx, "/usr/bin/systemctl", args...)
		cmd.Env = []string{"PATH=/usr/bin:/bin", "LC_ALL=C", "SYSTEMD_COLORS=0"}
		return cmd.Output()
	}
	runPython = func(ctx context.Context, python string, args ...string) ([]byte, error) {
		cmd := exec.CommandContext(ctx, python, args...)
		cmd.Env = []string{"PATH=/usr/bin:/bin", "LC_ALL=C"}
		return cmd.Output()
	}
	isRoot = func() bool { return os.Geteuid() == 0 }
	// Tests only: the checksum of a small stand-in for the 26 MB agent.
	javaAgentSHA256Override = ""
)

type instrumentOptions struct {
	runtime   string
	sample    float64
	service   string
	port      int
	metrics   bool
	javaAgent string
	python    string
	unit      string
	apply     bool
	yes       bool
	envOnly   bool
}

func instrument(ctx context.Context, args []string, out io.Writer) error {
	if len(args) > 0 && args[0] == "remove" {
		return instrumentRemove(ctx, args[1:], out)
	}
	if len(args) == 0 || (args[0] != "java" && args[0] != "python" && args[0] != "node") {
		return errors.New("usage: kua-host instrument java|python|node -service <name> [-port 4318] [-sample 1] [-metrics] [-javaagent <jar>] [-python <interpreter>] [-env] [-unit <name>.service -apply [-yes]] | instrument remove -unit <name>.service [-yes]")
	}
	o := instrumentOptions{runtime: args[0]}
	flags := flag.NewFlagSet("instrument", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	flags.StringVar(&o.service, "service", "", "service.name shown in KUA")
	flags.IntVar(&o.port, "port", defaultRelayPort, "agent relay port on 127.0.0.1")
	flags.Float64Var(&o.sample, "sample", 1, "fraction of new traces to record (0..1); child spans follow their parent")
	flags.BoolVar(&o.metrics, "metrics", false, "also export application metrics (requires otlpRelay.metrics)")
	flags.StringVar(&o.javaAgent, "javaagent", defaultJavaAgent, "path of the verified OpenTelemetry Java agent")
	flags.StringVar(&o.python, "python", "", "the application's Python interpreter (virtualenv)")
	flags.StringVar(&o.unit, "unit", "", "systemd unit of the application")
	flags.BoolVar(&o.apply, "apply", false, "write the systemd drop-in")
	flags.BoolVar(&o.yes, "yes", false, "confirm writing the drop-in")
	flags.BoolVar(&o.envOnly, "env", false, "print only KEY=VALUE lines")
	if err := flags.Parse(args[1:]); err != nil || flags.NArg() != 0 {
		return errors.New("invalid instrument flags")
	}
	if !serviceNamePattern.MatchString(o.service) || o.port < 1024 || o.port > 65535 || o.sample < 0 || o.sample > 1 {
		return errors.New("-service must be a plain name, -port 1024..65535 and -sample 0..1")
	}
	if o.runtime == "java" && !filepath.IsAbs(o.javaAgent) {
		return errors.New("-javaagent must be an absolute path")
	}
	if o.python != "" && !filepath.IsAbs(o.python) {
		return errors.New("-python must be an absolute path")
	}
	if o.apply && o.runtime == "python" && o.python == "" {
		// The drop-in needs the real auto-instrumentation path, never a placeholder.
		return errors.New("-apply for Python needs -python <the application's interpreter>")
	}
	env, err := instrumentEnv(ctx, o)
	if err != nil {
		return err
	}
	if o.envOnly {
		for _, line := range env {
			fmt.Fprintln(out, line)
		}
		return nil
	}
	if !o.apply {
		printInstructions(o, env, out)
		return nil
	}
	return applyDropIn(ctx, o, env, out)
}

// instrumentEnv is the application's environment: only local relay settings,
// never a token or the gateway address.
func instrumentEnv(ctx context.Context, o instrumentOptions) ([]string, error) {
	metrics := "none"
	if o.metrics {
		metrics = "otlp"
	}
	env := []string{
		"OTEL_SERVICE_NAME=" + o.service,
		"OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:" + strconv.Itoa(o.port),
		"OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf",
		"OTEL_TRACES_EXPORTER=otlp",
		"OTEL_METRICS_EXPORTER=" + metrics,
		"OTEL_LOGS_EXPORTER=none",
		// Stable conventions: db.system.name and server.address let KUA link a
		// database call to its Architecture resource; no query text is kept.
		"OTEL_SEMCONV_STABILITY_OPT_IN=http,database",
	}
	if o.sample < 1 {
		// Parent-based: a sampled-out caller keeps the whole trace out.
		env = append(env, "OTEL_TRACES_SAMPLER=parentbased_traceidratio", "OTEL_TRACES_SAMPLER_ARG="+strconv.FormatFloat(o.sample, 'f', -1, 64))
	}
	switch o.runtime {
	case "node":
		env = append([]string{"NODE_OPTIONS=--require @opentelemetry/auto-instrumentations-node/register",
			// No host detector: it would send the machine ID, which KUA never collects.
			"OTEL_NODE_RESOURCE_DETECTORS=env,process"}, env...)
	case "java":
		env = append([]string{"JAVA_TOOL_OPTIONS=-javaagent:" + o.javaAgent}, env...)
	case "python":
		dir := "<site-packages>/opentelemetry/instrumentation/auto_instrumentation"
		if o.python != "" {
			found, err := pythonAutoInstrumentation(ctx, o.python)
			if err != nil {
				if o.apply {
					return nil, err
				}
			} else {
				dir = found
			}
		}
		env = append([]string{"PYTHONPATH=" + dir}, env...)
	}
	return env, nil
}

// pythonAutoInstrumentation asks the application's interpreter where the
// OpenTelemetry sitecustomize lives; it runs only with the interpreter the
// operator named and imports nothing from the application.
func pythonAutoInstrumentation(ctx context.Context, python string) (string, error) {
	out, err := runPython(ctx, python, "-I", "-c",
		"import os, opentelemetry.instrumentation.auto_instrumentation as m; print(os.path.dirname(m.__file__))")
	dir := strings.TrimSpace(string(out))
	if err != nil || !filepath.IsAbs(dir) || strings.ContainsAny(dir, "\n\"'") {
		return "", errors.New("OpenTelemetry is not installed for that interpreter; install " + pythonDistro + " and " + pythonExporter + " first")
	}
	return dir, nil
}

func printInstructions(o instrumentOptions, env []string, out io.Writer) {
	step := 1
	fmt.Fprintf(out, "Instrument %s (%s) with OpenTelemetry, exporting to this host's KUA agent relay.\n", o.service, o.runtime)
	fmt.Fprintf(out, "Requires integrations.otlpRelay.enabled in the agent configuration (port %d", o.port)
	if o.metrics {
		fmt.Fprint(out, ", and otlpRelay.metrics")
	}
	fmt.Fprintln(out, "). Nothing below runs by itself.")
	switch o.runtime {
	case "java":
		fmt.Fprintf(out, "\n%d. Download the OpenTelemetry Java agent %s and verify it:\n", step, javaAgentVersion)
		fmt.Fprintf(out, "   sudo install -d -m 0755 %s\n", filepath.Dir(o.javaAgent))
		fmt.Fprintf(out, "   sudo curl -fsSLo %s %s\n", o.javaAgent, javaAgentURL)
		fmt.Fprintf(out, "   echo '%s  %s' | sha256sum -c -\n", javaAgentSHA256, o.javaAgent)
		fmt.Fprintf(out, "   sudo chmod 0644 %s\n", o.javaAgent)
	case "node":
		fmt.Fprintf(out, "\n%d. In the application's directory (the one it runs from):\n", step)
		fmt.Fprintf(out, "   npm install %s %s\n", nodeAutoInstr, nodeAPI)
	case "python":
		python, bootstrap := o.python, "opentelemetry-bootstrap"
		if python == "" {
			python = "<application python>"
		} else {
			bootstrap = filepath.Join(filepath.Dir(python), "opentelemetry-bootstrap")
		}
		fmt.Fprintf(out, "\n%d. Install OpenTelemetry in the application's environment (bootstrap adds the instrumentations for the libraries it finds):\n", step)
		fmt.Fprintf(out, "   %s -m pip install %s %s\n", python, pythonDistro, pythonExporter)
		fmt.Fprintf(out, "   %s -a install\n", bootstrap)
	}
	step++
	fmt.Fprintf(out, "\n%d. Add this environment to the application:\n", step)
	for _, line := range env {
		fmt.Fprintln(out, "   "+line)
	}
	step++
	fmt.Fprintf(out, "\n%d. Restart the application when convenient.", step)
	if runtime.GOOS == "linux" {
		fmt.Fprint(out, " For a systemd service, `-unit <name>.service -apply -yes` writes the environment as a drop-in;\n   `kua-host instrument remove -unit <name>.service -yes` removes it.")
	}
	fmt.Fprintln(out, "\nTo remove the instrumentation, delete that environment and restart; nothing else was changed.")
}

func dropInPath(unit string) string {
	return filepath.Join(systemdUnitDir, unit+".d", dropInName)
}

// unitEnvironment returns the variables a unit already sets, without ours.
func unitEnvironment(ctx context.Context, unit string) (map[string]bool, error) {
	out, err := systemctl(ctx, "show", "--property=Environment", "--property=FragmentPath", "--", unit)
	if err != nil {
		return nil, errors.New("cannot read the unit; is it installed?")
	}
	fragment, environment := "", ""
	for _, line := range strings.Split(string(out), "\n") {
		if v, ok := strings.CutPrefix(line, "FragmentPath="); ok {
			fragment = v
		}
		if v, ok := strings.CutPrefix(line, "Environment="); ok {
			environment = v
		}
	}
	if fragment == "" {
		return nil, errors.New("the unit does not exist")
	}
	ours := map[string]bool{}
	if data, err := os.ReadFile(dropInPath(unit)); err == nil && bytes.HasPrefix(data, []byte(dropInMarker)) {
		for _, line := range strings.Split(string(data), "\n") {
			if v, ok := strings.CutPrefix(line, "Environment="); ok {
				ours[strings.SplitN(strings.Trim(v, `"`), "=", 2)[0]] = true
			}
		}
	}
	keys := map[string]bool{}
	for _, field := range strings.Fields(environment) {
		key := strings.SplitN(field, "=", 2)[0]
		if !ours[key] {
			keys[key] = true
		}
	}
	return keys, nil
}

func applyDropIn(ctx context.Context, o instrumentOptions, env []string, out io.Writer) error {
	if runtime.GOOS != "linux" {
		return errors.New("-apply writes a systemd drop-in and is only available on Linux")
	}
	if !unitPattern.MatchString(o.unit) {
		return errors.New("-apply needs -unit <name>.service")
	}
	if o.runtime == "java" {
		if err := verifyJavaAgent(o.javaAgent); err != nil {
			return err
		}
	}
	existing, err := unitEnvironment(ctx, o.unit)
	if err != nil {
		return err
	}
	// Never override what the operator configured: a merge would be a guess.
	var conflicts []string
	for _, line := range env {
		key := strings.SplitN(line, "=", 2)[0]
		if existing[key] {
			conflicts = append(conflicts, key)
		}
	}
	if len(conflicts) > 0 {
		sort.Strings(conflicts)
		return fmt.Errorf("the unit already sets %s; add the instrumentation by hand instead", strings.Join(conflicts, ", "))
	}
	var content bytes.Buffer
	fmt.Fprintf(&content, "%s Remove with: kua-host instrument remove -unit %s -yes\n[Service]\n", dropInMarker, o.unit)
	for _, line := range env {
		fmt.Fprintf(&content, "Environment=%q\n", line)
	}
	path := dropInPath(o.unit)
	if !o.yes {
		fmt.Fprintf(out, "Would write %s:\n\n%s\nNothing was changed. Re-run with -yes to write it.\n", path, content.String())
		return nil
	}
	if !isRoot() {
		return errors.New("writing a systemd drop-in requires root")
	}
	if data, err := os.ReadFile(path); err == nil && !bytes.HasPrefix(data, []byte(dropInMarker)) {
		return fmt.Errorf("%s exists and was not written by kua-host; refusing to replace it", path)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
		return err
	}
	if err := os.WriteFile(path, content.Bytes(), 0644); err != nil {
		return err
	}
	if _, err := systemctl(ctx, "daemon-reload"); err != nil {
		return errors.New("drop-in written, but systemctl daemon-reload failed")
	}
	fmt.Fprintf(out, "Wrote %s. The application was not restarted; when convenient run:\n  systemctl restart %s\n", path, o.unit)
	return nil
}

func verifyJavaAgent(path string) error {
	f, err := os.Open(path)
	if err != nil {
		return fmt.Errorf("the Java agent is not at %s; download and verify it first (see `kua-host instrument java -service <name>`)", path)
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return err
	}
	want := javaAgentSHA256
	if javaAgentSHA256Override != "" {
		want = javaAgentSHA256Override
	}
	if hex.EncodeToString(h.Sum(nil)) != want {
		return fmt.Errorf("%s is not the verified OpenTelemetry Java agent %s", path, javaAgentVersion)
	}
	return nil
}

func instrumentRemove(ctx context.Context, args []string, out io.Writer) error {
	var unit string
	var yes bool
	flags := flag.NewFlagSet("instrument remove", flag.ContinueOnError)
	flags.SetOutput(io.Discard)
	flags.StringVar(&unit, "unit", "", "systemd unit")
	flags.BoolVar(&yes, "yes", false, "confirm removal")
	if err := flags.Parse(args); err != nil || flags.NArg() != 0 || !unitPattern.MatchString(unit) {
		return errors.New("usage: kua-host instrument remove -unit <name>.service [-yes]")
	}
	path := dropInPath(unit)
	data, err := os.ReadFile(path)
	if err != nil {
		fmt.Fprintf(out, "%s has no kua-host instrumentation; nothing to remove.\n", unit)
		return nil
	}
	if !bytes.HasPrefix(data, []byte(dropInMarker)) {
		return fmt.Errorf("%s was not written by kua-host; refusing to remove it", path)
	}
	if !yes {
		fmt.Fprintf(out, "Would remove %s. Nothing was changed. Re-run with -yes to remove it.\n", path)
		return nil
	}
	if !isRoot() {
		return errors.New("removing a systemd drop-in requires root")
	}
	if err := os.Remove(path); err != nil {
		return err
	}
	os.Remove(filepath.Dir(path)) // only if empty
	if _, err := systemctl(ctx, "daemon-reload"); err != nil {
		return errors.New("drop-in removed, but systemctl daemon-reload failed")
	}
	fmt.Fprintf(out, "Removed %s; the unit is back to its previous configuration. When convenient run:\n  systemctl restart %s\n", path, unit)
	return nil
}
