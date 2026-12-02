package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"time"
)

type runner struct {
	cfg       config
	id        identity
	dir       string
	queue     queue
	transport *transport
	log       io.Writer
	retryAt   time.Time
	failures  int
	collect   func(context.Context, config) []sample
	relay     *relay
	// hostAddresses is replaced in tests; nil reads this host's interfaces.
	hostAddresses func() []string
}

func (r *runner) addresses() []string {
	if r.hostAddresses != nil {
		return r.hostAddresses()
	}
	return systemHostAddresses()
}

func (r *runner) cycle(ctx context.Context, now time.Time) error {
	r.queue.trim(r.cfg, now)
	ctxSample, cancel := context.WithTimeout(ctx, 5*time.Second)
	samples := r.collect(ctxSample, r.cfg)
	cancel()
	if r.relay != nil {
		samples = append(samples, r.relay.samples()...)
		if candidates, err := runtimeCandidates(ctx); err == nil {
			for runtime, count := range candidates {
				samples = append(samples, sample{Name: "kua.runtime.processes", Unit: "{process}", Value: float64(count),
					Attributes: map[string]string{"process.runtime.name": runtime}})
			}
		}
	}
	samples = append(samples,
		sample{Name: "kua.agent.buffer.batches", Unit: "{batch}", Value: float64(len(r.queue.Batches))},
		sample{Name: "kua.agent.buffer.dropped", Unit: "{batch}", Value: float64(r.queue.Dropped)})
	payload, err := encodeMetrics(r.id, now, samples)
	if err != nil {
		return err
	}
	dropped := r.queue.Dropped
	if err := r.queue.push(r.cfg, now, payload); err != nil {
		return err
	}
	if dropped != r.queue.Dropped {
		fmt.Fprintln(r.log, "buffer capacity/age limit: oldest samples dropped")
	}
	if err := r.persist(); err != nil {
		return err
	}
	if now.Before(r.retryAt) {
		return nil
	}
	heartbeat, _ := json.Marshal(map[string]any{"contractVersion": 1, "agentVersion": version, "capabilities": []string{"metrics"},
		// Where this host answers and what databases it runs (#463); older KUA ignores both.
		"addresses": r.addresses(), "databases": localDatabases(r.cfg.Integrations.Databases)})
	response, err := r.transport.post(ctx, heartbeatRoute(r.id.AgentID), heartbeat, false)
	if err != nil {
		return r.handleError(err, now)
	}
	var status struct {
		Status          string `json:"status"`
		ContractVersion int    `json:"contractVersion"`
	}
	if json.Unmarshal(response, &status) != nil || status.Status != "active" || status.ContractVersion != 1 {
		return errors.New("incompatible heartbeat response; samples retained")
	}
	// A bounded replay avoids monopolizing the host or bursting past gateway limits.
	for replayed := 0; replayed < 4 && len(r.queue.Batches) > 0; replayed++ {
		response, err := r.transport.post(ctx, "/v1/metrics", r.queue.Batches[0].Payload, false)
		var gateway *gatewayError
		if errors.As(err, &gateway) && gateway.rejectsBatch() {
			// A poison batch must not block every later sample or stop the agent.
			r.queue.Batches[0] = batch{}
			r.queue.Batches = r.queue.Batches[1:]
			r.queue.Dropped++
			fmt.Fprintf(r.log, "gateway rejected a buffered batch (HTTP %d); batch dropped\n", gateway.Status)
			if err := r.persist(); err != nil {
				return err
			}
			continue
		}
		if err != nil {
			return r.handleError(err, now)
		}
		var ack map[string]json.RawMessage
		if json.Unmarshal(response, &ack) != nil || ack == nil || len(ack) != 0 {
			return errors.New("incompatible metrics acknowledgment; samples retained")
		}
		r.queue.Batches[0] = batch{}
		r.queue.Batches = r.queue.Batches[1:]
		if err := r.persist(); err != nil {
			return err
		}
	}
	r.failures = 0
	r.retryAt = time.Time{}
	return nil
}

func (r *runner) persist() error {
	return savePrivate(filepath.Join(r.dir, "queue.json"), r.queue)
}

func (r *runner) handleError(err error, now time.Time) error {
	var gateway *gatewayError
	if errors.As(err, &gateway) && gateway.permanent() {
		if gateway.Status == 401 || gateway.Status == 403 {
			r.id.Disabled = true
			r.queue = queue{Batches: []batch{}}
			if err := savePrivate(filepath.Join(r.dir, "identity.json"), r.id); err != nil {
				return err
			}
			if err := r.persist(); err != nil {
				return err
			}
		}
		return fmt.Errorf("%w; sending stopped: %w", gateway, errOperatorAction)
	}
	r.failures = min(r.failures+1, 6)
	wait := min(time.Duration(1<<r.failures)*5*time.Second, 5*time.Minute)
	if gateway != nil {
		wait = max(wait, gateway.Retry)
	}
	r.retryAt = now.Add(wait)
	fmt.Fprintf(r.log, "%v; samples buffered, retry in %s\n", err, wait)
	return nil
}

func runAgent(ctx context.Context, cfg config, dir string) error {
	return runAgentLogged(ctx, cfg, dir, os.Stderr)
}

func runAgentLogged(ctx context.Context, cfg config, dir string, log io.Writer) error {
	lock, err := lockState(dir)
	if err != nil {
		return err
	}
	defer lock.Close()
	id, err := loadIdentity(dir)
	if err != nil {
		return err
	}
	if id.Disabled {
		return fmt.Errorf("identity disabled after authorization failure; re-enrollment required: %w", errOperatorAction)
	}
	q, discarded, err := loadQueue(dir, cfg, time.Now())
	if err != nil {
		return err
	}
	if discarded > 0 {
		fmt.Fprintf(log, "%d buffered batches could not be replayed (dated after the current clock or invalid); dropped\n", discarded)
	}
	client, err := newClient(cfg)
	if err != nil {
		return err
	}
	defer client.CloseIdleConnections()
	c := &collector{}
	r := runner{cfg: cfg, id: id, dir: dir, queue: q, collect: c.collect, log: log,
		transport: &transport{client: client, endpoint: cfg.Endpoint, token: id.Token}}
	if relayCfg := cfg.Integrations.OTLPRelay; relayCfg != nil && relayCfg.Enabled {
		// Its own client: application bursts must not delay heartbeats or host metrics.
		relayClient, err := newClient(cfg)
		if err != nil {
			return err
		}
		defer relayClient.CloseIdleConnections()
		relayTransport := &transport{client: relayClient, endpoint: cfg.Endpoint, token: id.Token}
		r.relay = newRelay(func(ctx context.Context, route string, payload []byte) error {
			_, err := relayTransport.post(ctx, route, payload, false)
			return err
		}, id.HostID, relayCfg.Metrics)
		r.relay.browser = relayCfg.Browser
		if err := r.relay.listen(ctx, relayCfg.Port); err != nil {
			fmt.Fprintln(log, "OTLP relay could not listen on its loopback port; it reports misconfigured")
		}
	}
	for ctx.Err() == nil {
		if err := r.cycle(ctx, time.Now()); err != nil {
			return err
		}
		timer := time.NewTimer(time.Duration(cfg.IntervalSeconds) * time.Second)
		select {
		case <-ctx.Done():
			timer.Stop()
		case <-timer.C:
		}
	}
	return nil
}
