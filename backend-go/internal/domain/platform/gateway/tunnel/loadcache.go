package tunnel

import (
	"context"
	"fmt"
	"log/slog"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Key names and TTLs are frozen: pods of the TS backend read and write the same keys.
const (
	// A reservation marks a gateway as chosen until its channel opens, so concurrent selections do
	// not all read the same stale count and stampede one member.
	reservationTTL = 240 * time.Second
	// Must outlast a relay dial (100s) plus a gateway handshake (120s), or the window reopens.
	reservationHold    = 230 * time.Second
	suspectTTL         = 60 * time.Second
	reportedLoadTTL    = 60 * time.Second
	reportedLoadMaxAge = 35 * time.Second
)

func reportedLoadKey(gatewayID string) string { return "gateway-reported-load:{gw-pool}:" + gatewayID }
func reservationKey(gatewayID string) string  { return "gateway-reservation:{gw-pool}:" + gatewayID }
func suspectKey(gatewayID string) string      { return "gateway-suspect:{gw-pool}:" + gatewayID }

// Keys is the part of the shared key store the load cache uses.
type Keys interface {
	SetItemWithExpiry(ctx context.Context, key string, expiry time.Duration, value string) error
	GetItemsPrimary(ctx context.Context, keys []string) ([]*string, error)
	ClaimLeastLoaded(ctx context.Context, keys []string, baseOccupancies []int64, expiry time.Duration) (int, error)
	DecrementByOrDelete(ctx context.Context, key string) (int64, error)
}

// Score is a gateway's occupancy for pool selection. Reported is false when the gateway sent no
// recent load report, and selection then refuses to compare on occupancy.
type Score struct {
	Base     int64
	Reported bool
}

// LoadCache tracks how loaded each gateway is: what it last reported, the channels this pod
// opened since, reservations held for selections, and gateways marked suspect after a transport failure.
type LoadCache struct {
	logger *slog.Logger
	keys   Keys

	mu sync.Mutex
	// Timestamps rather than a count, so channels opened since a gateway's last report can be added on top.
	openChannels        map[string][]time.Time
	pendingReservations map[string][]*time.Timer
}

func NewLoadCache(logger *slog.Logger, keys Keys) *LoadCache {
	return &LoadCache{
		logger: logger, keys: keys,
		openChannels: map[string][]time.Time{}, pendingReservations: map[string][]*time.Timer{},
	}
}

// RecordReportedLoad writes "<channels>:<unix ms>", the value TS pods read and write.
func (c *LoadCache) RecordReportedLoad(ctx context.Context, gatewayID string, activeChannels int) error {
	value := fmt.Sprintf("%d:%d", activeChannels, time.Now().UnixMilli())
	return c.keys.SetItemWithExpiry(ctx, reportedLoadKey(gatewayID), reportedLoadTTL, value)
}

func (c *LoadCache) channelOpened(gatewayID string) {
	c.mu.Lock()
	c.openChannels[gatewayID] = append(c.openChannels[gatewayID], time.Now())
	// The channel now carries the load the reservation stood in for; holding both double counts.
	var released bool
	if pending := c.pendingReservations[gatewayID]; len(pending) > 0 {
		timer := pending[0]
		c.pendingReservations[gatewayID] = pending[1:]
		released = timer.Stop()
	}
	c.mu.Unlock()
	if released {
		go c.releaseReservation(gatewayID)
	}
}

func (c *LoadCache) channelClosed(gatewayID string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	open := c.openChannels[gatewayID]
	if len(open) <= 1 {
		delete(c.openChannels, gatewayID)
		return
	}
	c.openChannels[gatewayID] = open[1:]
}

// Reserve holds capacity on a gateway until its channel opens or the hold elapses. Failures are
// logged, not returned: a missed reservation only weakens load spreading.
func (c *LoadCache) Reserve(ctx context.Context, gatewayID string) {
	// Same claim path as a selection, so the expiry is set only on the first increment.
	if _, err := c.keys.ClaimLeastLoaded(ctx, []string{reservationKey(gatewayID)}, []int64{0}, reservationTTL); err != nil {
		c.logger.DebugContext(ctx, "failed to reserve gateway capacity", "gatewayId", gatewayID, "error", err)
		return
	}
	c.trackReservationRelease(gatewayID)
}

// Candidate is a pool member and its occupancy.
type Candidate struct {
	ID   string
	Base int64
}

// ClaimLeastLoaded atomically picks the least loaded candidate and reserves it. It returns ""
// when nothing was claimed.
func (c *LoadCache) ClaimLeastLoaded(ctx context.Context, candidates []Candidate) (string, error) {
	if len(candidates) == 0 {
		return "", nil
	}
	keys := make([]string, len(candidates))
	bases := make([]int64, len(candidates))
	for i, candidate := range candidates {
		keys[i], bases[i] = reservationKey(candidate.ID), candidate.Base
	}
	idx, err := c.keys.ClaimLeastLoaded(ctx, keys, bases, reservationTTL)
	if err != nil {
		return "", err
	}
	if idx < 1 || idx > len(candidates) {
		return "", nil
	}
	claimed := candidates[idx-1].ID
	c.trackReservationRelease(claimed)
	return claimed, nil
}

// MarkSuspect keeps a gateway out of selection for a minute after a transport failure.
func (c *LoadCache) MarkSuspect(ctx context.Context, gatewayID string) {
	if err := c.keys.SetItemWithExpiry(ctx, suspectKey(gatewayID), suspectTTL, "1"); err != nil {
		c.logger.DebugContext(ctx, "failed to mark gateway suspect", "gatewayId", gatewayID, "error", err)
		return
	}
	c.logger.WarnContext(ctx, "gateway marked suspect after transport failure",
		"gatewayId", gatewayID, "ttlSeconds", int(suspectTTL.Seconds()))
}

// Scores reads each gateway's occupancy: its last report, when fresh, plus the channels this pod opened since.
func (c *LoadCache) Scores(ctx context.Context, gatewayIDs []string) (map[string]Score, error) {
	scores := map[string]Score{}
	if len(gatewayIDs) == 0 {
		return scores, nil
	}
	keys := make([]string, len(gatewayIDs))
	for i, id := range gatewayIDs {
		keys[i] = reportedLoadKey(id)
	}
	reported, err := c.keys.GetItemsPrimary(ctx, keys)
	if err != nil {
		return nil, err
	}
	cutoff := time.Now().Add(-reportedLoadMaxAge)
	c.mu.Lock()
	defer c.mu.Unlock()
	for i, id := range gatewayIDs {
		var raw *string
		if i < len(reported) {
			raw = reported[i]
		}
		count, at, ok := parseReportedLoad(raw, cutoff)
		if !ok {
			// Left at zero on purpose: selection refuses to compare a pool containing one.
			scores[id] = Score{}
			continue
		}
		for _, openedAt := range c.openChannels[id] {
			if openedAt.After(at) {
				count++
			}
		}
		scores[id] = Score{Base: count, Reported: true}
	}
	return scores, nil
}

// Suspect returns the gateways marked suspect.
func (c *LoadCache) Suspect(ctx context.Context, gatewayIDs []string) (map[string]bool, error) {
	suspect := map[string]bool{}
	if len(gatewayIDs) == 0 {
		return suspect, nil
	}
	keys := make([]string, len(gatewayIDs))
	for i, id := range gatewayIDs {
		keys[i] = suspectKey(id)
	}
	values, err := c.keys.GetItemsPrimary(ctx, keys)
	if err != nil {
		return nil, err
	}
	for i, id := range gatewayIDs {
		if i < len(values) && values[i] != nil && *values[i] != "" {
			suspect[id] = true
		}
	}
	return suspect, nil
}

// Stop cancels the pending reservation releases at shutdown; the reservations expire on their own.
func (c *LoadCache) Stop() {
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, timers := range c.pendingReservations {
		for _, timer := range timers {
			timer.Stop()
		}
	}
	c.pendingReservations = map[string][]*time.Timer{}
	c.openChannels = map[string][]time.Time{}
}

func (c *LoadCache) releaseReservation(gatewayID string) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if _, err := c.keys.DecrementByOrDelete(ctx, reservationKey(gatewayID)); err != nil {
		c.logger.DebugContext(ctx, "failed to release gateway reservation", "gatewayId", gatewayID, "error", err)
	}
}

func (c *LoadCache) trackReservationRelease(gatewayID string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	var timer *time.Timer
	timer = time.AfterFunc(reservationHold, func() {
		c.mu.Lock()
		pending := c.pendingReservations[gatewayID]
		if i := slices.Index(pending, timer); i >= 0 {
			c.pendingReservations[gatewayID] = slices.Delete(pending, i, i+1)
		}
		c.mu.Unlock()
		c.releaseReservation(gatewayID)
	})
	c.pendingReservations[gatewayID] = append(c.pendingReservations[gatewayID], timer)
}

func parseReportedLoad(raw *string, cutoff time.Time) (int64, time.Time, bool) {
	if raw == nil || *raw == "" {
		return 0, time.Time{}, false
	}
	countText, atText, found := strings.Cut(*raw, ":")
	if !found {
		return 0, time.Time{}, false
	}
	count, err := strconv.ParseInt(countText, 10, 64)
	if err != nil {
		return 0, time.Time{}, false
	}
	ms, err := strconv.ParseInt(atText, 10, 64)
	if err != nil {
		return 0, time.Time{}, false
	}
	at := time.UnixMilli(ms)
	if at.Before(cutoff) {
		return 0, time.Time{}, false
	}
	return count, at, true
}
