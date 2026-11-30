package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sort"
	"time"
)

type batch struct {
	At      int64           `json:"at"`
	Payload json.RawMessage `json:"payload"`
}

type queue struct {
	Batches []batch `json:"batches"`
	Dropped uint64  `json:"dropped"`
}

func (q *queue) trim(c config, now time.Time) bool {
	bytes := 0
	for _, b := range q.Batches {
		bytes += len(b.Payload)
	}
	changed := false
	for len(q.Batches) > 0 && (len(q.Batches) > c.MaxBufferedBatches || bytes > c.MaxBufferedBytes ||
		q.Batches[0].At < now.Add(-24*time.Hour).UnixMilli()) {
		bytes -= len(q.Batches[0].Payload)
		q.Batches[0] = batch{}
		q.Batches = q.Batches[1:]
		q.Dropped++
		changed = true
	}
	return changed
}

func (q *queue) push(c config, at time.Time, payload []byte) error {
	if len(payload) > maxPayloadBytes || !json.Valid(payload) {
		return errors.New("sample exceeds the OTLP batch limit or is not JSON")
	}
	q.Batches = append(q.Batches, batch{At: at.UnixMilli(), Payload: json.RawMessage(payload)})
	sort.SliceStable(q.Batches, func(i, j int) bool { return q.Batches[i].At < q.Batches[j].At })
	q.trim(c, at)
	return nil
}

// loadQueue refuses an unreadable or structurally corrupt buffer, so damage is
// never silently hidden. Individual batches that cannot be replayed (dated in
// the future after the clock moved back, or oversized) are dropped, counted in
// Dropped and reported by the returned count instead of blocking every start.
func loadQueue(dir string, c config, now time.Time) (queue, int, error) {
	var q queue
	file := filepath.Join(dir, "queue.json")
	if _, err := os.Lstat(file); os.IsNotExist(err) {
		return q, 0, nil
	}
	b, err := readPrivate(file, 9*1024*1024)
	if err != nil {
		return q, 0, err
	}
	if err = decode(b, &q); err != nil {
		return q, 0, err
	}
	if q.Batches == nil || len(q.Batches) > 120 {
		return q, 0, errors.New("buffer is missing batches or exceeds its count limit")
	}
	kept := q.Batches[:0]
	latest := now.Add(time.Minute).UnixMilli()
	for _, b := range q.Batches {
		if len(b.Payload) > maxPayloadBytes || b.At <= 0 || b.At > latest || !json.Valid(b.Payload) {
			continue
		}
		kept = append(kept, b)
	}
	discarded := len(q.Batches) - len(kept)
	q.Batches = kept
	q.Dropped += uint64(discarded)
	sort.SliceStable(q.Batches, func(i, j int) bool { return q.Batches[i].At < q.Batches[j].At })
	q.trim(c, now)
	return q, discarded, nil
}
