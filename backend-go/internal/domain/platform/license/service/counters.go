package service

import (
	"context"
	"fmt"
	"sync"

	"github.com/infisical/api/internal/domain/platform/license/models"
)

// Counters is the set of usage counters, one per count meter. License counts the two seat meters
// itself; each product registers the counters for its own meters while the server is being wired.
type Counters struct {
	mu      sync.RWMutex
	byMeter map[string]UsageCounter
	ordered []UsageCounter
}

func NewCounters(orgs OrgDirectory) *Counters {
	c := &Counters{byMeter: map[string]UsageCounter{}}
	for _, counter := range []UsageCounter{identitySeatCounter{orgs: orgs}, userSeatCounter{orgs: orgs}} {
		c.byMeter[counter.Meter().Key] = counter
		c.ordered = append(c.ordered, counter)
	}
	return c
}

// Register refuses a second counter for a meter, and a counter for a meter that is not counted.
func (c *Counters) Register(counter UsageCounter) error {
	meter := counter.Meter()
	if meter.Source != models.MeterSourceCount {
		return fmt.Errorf("license: meter %q is not a count meter", meter.Key)
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if _, taken := c.byMeter[meter.Key]; taken {
		return fmt.Errorf("license: a usage counter for %q is already registered", meter.Key)
	}
	c.byMeter[meter.Key] = counter
	c.ordered = append(c.ordered, counter)
	return nil
}

func (c *Counters) find(meter models.Meter) (UsageCounter, bool) {
	c.mu.RLock()
	defer c.mu.RUnlock()
	counter, ok := c.byMeter[meter.Key]
	return counter, ok
}

func (c *Counters) all() []UsageCounter {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return append([]UsageCounter(nil), c.ordered...)
}

func countSeats(ctx context.Context, orgs OrgDirectory, scope models.UsageScope) (models.SeatUsage, error) {
	users, identities, err := orgs.CountBillableActors(ctx, scope)
	if err != nil {
		return models.SeatUsage{}, err
	}
	return models.SeatUsageFromBillableActors(users, identities), nil
}

// The seat counters use SeatUsage's rule, so the billed seat count and GetSeatUsage agree.
type identitySeatCounter struct{ orgs OrgDirectory }

func (identitySeatCounter) Meter() models.Meter { return models.MeterIdentities }

func (c identitySeatCounter) Count(ctx context.Context, scope models.UsageScope) (int, error) {
	seats, err := countSeats(ctx, c.orgs, scope)
	return seats.IdentitiesUsed, err
}

func (c identitySeatCounter) Breakdown(ctx context.Context, scope models.UsageScope) (models.UsageBreakdown, error) {
	seats, err := countSeats(ctx, c.orgs, scope)
	if err != nil {
		return models.UsageBreakdown{}, err
	}
	rows, err := c.orgs.BillableIdentityOwnership(ctx, scope)
	if err != nil {
		return models.UsageBreakdown{}, err
	}
	return models.UsageBreakdown{Total: seats.IdentitiesUsed, Users: seats.MembersUsed, Rows: rows}, nil
}

type userSeatCounter struct{ orgs OrgDirectory }

func (userSeatCounter) Meter() models.Meter { return models.MeterUserIdentities }

func (c userSeatCounter) Count(ctx context.Context, scope models.UsageScope) (int, error) {
	seats, err := countSeats(ctx, c.orgs, scope)
	return seats.MembersUsed, err
}

func (c userSeatCounter) Breakdown(ctx context.Context, scope models.UsageScope) (models.UsageBreakdown, error) {
	seats, err := countSeats(ctx, c.orgs, scope)
	if err != nil {
		return models.UsageBreakdown{}, err
	}
	return models.UsageBreakdown{Total: seats.MembersUsed, Users: seats.MembersUsed, Rows: []models.UsageAttribution{}}, nil
}
