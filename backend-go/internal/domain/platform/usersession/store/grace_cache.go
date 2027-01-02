package store

import (
	"context"
	"fmt"
	"strconv"
	"time"
)

const (
	// Outlives the slowest rotation: the wait for a pool connection plus the update's bound
	// (refreshRotationTimeout), so the entry is there when the new version commits.
	refreshGracePendingTTL = 75 * time.Second
	refreshGraceTTL        = 10 * time.Second
)

type GraceKeyValue interface {
	SetItemWithExpiry(ctx context.Context, key string, expiry time.Duration, value string) error
	GetItemPrimary(ctx context.Context, key string) (value string, found bool, err error)
}

type graceCache struct{ kv GraceKeyValue }

func NewGraceCache(kv GraceKeyValue) GraceCache { return &graceCache{kv: kv} }

func graceKey(sessionID string, refreshVersion int) string {
	return fmt.Sprintf("refresh-token-grace:%s:%d", sessionID, refreshVersion)
}

func (c *graceCache) HoldPending(ctx context.Context, g RefreshGrace) error {
	return c.kv.SetItemWithExpiry(ctx, graceKey(g.SessionID, g.RefreshVersion), refreshGracePendingTTL, strconv.Itoa(g.AccessVersion))
}

func (c *graceCache) Settle(ctx context.Context, g RefreshGrace) error {
	return c.kv.SetItemWithExpiry(ctx, graceKey(g.SessionID, g.RefreshVersion), refreshGraceTTL, strconv.Itoa(g.AccessVersion))
}

func (c *graceCache) FindAccessVersion(ctx context.Context, sessionID string, refreshVersion int) (int, bool, error) {
	value, found, err := c.kv.GetItemPrimary(ctx, graceKey(sessionID, refreshVersion))
	if err != nil || !found {
		return 0, false, err
	}
	version, err := strconv.Atoi(value)
	if err != nil {
		// The TS backend reads an unparsable entry as NaN, which matches no access version.
		return -1, true, nil
	}
	return version, true, nil
}
