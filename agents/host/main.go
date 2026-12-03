package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"
)

var version = "0.1.0"

const exitOperatorAction = 3

var stateFilesystem string

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := execute(ctx, os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		if errors.Is(err, errOperatorAction) {
			// The systemd unit does not restart on this status (RestartPreventExitStatus).
			os.Exit(exitOperatorAction)
		}
		os.Exit(1)
	}
}

func execute(ctx context.Context, args []string) error {
	if len(args) == 1 && args[0] == "version" {
		fmt.Println(version)
		return nil
	}
	if len(args) >= 1 && args[0] == "instrument" {
		return instrument(ctx, args[1:], os.Stdout)
	}
	if len(args) < 1 || (args[0] != "run" && args[0] != "enroll" && args[0] != "check" && args[0] != "check-db") {
		return errors.New("usage: kua-host version | instrument ... | run|enroll|check|check-db -config <absolute-file> -state-dir <absolute-directory> [-token-file <protected-enrollment-file>]")
	}
	flags := flag.NewFlagSet("kua-host", flag.ContinueOnError)
	flags.SetOutput(os.Stderr)
	configFile := flags.String("config", "", "protected JSON configuration")
	dir := flags.String("state-dir", "", "private state directory")
	token := flags.String("token-file", "", "protected single-use enrollment token file")
	if err := flags.Parse(args[1:]); err != nil {
		return errors.New("invalid flags")
	}
	if flags.NArg() != 0 || !filepath.IsAbs(*configFile) {
		return errors.New("absolute configuration path required; positional arguments are not accepted")
	}
	cfg, err := loadConfig(*configFile)
	if err != nil {
		return err
	}
	if args[0] == "check-db" {
		return checkDatabases(ctx, cfg, os.Stdout)
	}
	validateDir := privateDir
	if args[0] == "check" {
		// A diagnostic must not leave a state directory behind.
		validateDir = existingPrivateDir
	}
	if err := validateDir(*dir); err != nil {
		return err
	}
	stateFilesystem = *dir
	switch args[0] {
	case "enroll":
		return enroll(ctx, cfg, *dir, *token)
	case "check":
		timeout, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		c := &collector{}
		samples := c.collect(timeout, cfg)
		id, err := newHostID()
		if err != nil {
			return err
		}
		b, err := encodeMetrics(identity{HostID: id}, time.Now(), samples)
		if err != nil {
			return err
		}
		var output any
		if err := json.Unmarshal(b, &output); err != nil {
			return err
		}
		return json.NewEncoder(os.Stdout).Encode(output)
	default:
		return runPlatform(ctx, cfg, *dir)
	}
}
