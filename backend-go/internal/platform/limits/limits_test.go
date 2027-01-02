package limits_test

import (
	"context"
	"errors"
	"fmt"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/limits"
)

const webhooks = "webhooksPerProject"

type plan map[string]int

func (p plan) ResourceLimit(limit string) (int, bool) {
	limitCap, ok := p[limit]
	return limitCap, ok
}

func atMost(limit int) string { return fmt.Sprintf("at most %d", limit) }

func TestForPlan_CapsComeFromThePlanOnCloud(t *testing.T) {
	limit, capped := limits.ForPlan(true, plan{webhooks: 100}).Max(webhooks)
	assert.True(t, capped)
	assert.Equal(t, 100, limit)
}

func TestForPlan_PlanWithoutTheCapLeavesOrgUncapped(t *testing.T) {
	l := limits.ForPlan(true, plan{})
	_, capped := l.Max(webhooks)
	assert.False(t, capped)
	require.NoError(t, l.AssertWithin(limits.Check{Limit: webhooks, Used: 1_000_000, Describe: atMost}))
	require.NoError(t, limits.None().AssertWithin(limits.Check{Limit: webhooks, Used: 1_000_000, Describe: atMost}))
}

func TestLoad_SelfHostedIsNeverCappedAndNeverReadsThePlan(t *testing.T) {
	read := false
	l, err := limits.Load(context.Background(), false, func(context.Context) (limits.Plan, error) {
		read = true
		return plan{webhooks: 1}, nil
	})
	require.NoError(t, err)
	assert.False(t, read)
	require.NoError(t, l.AssertWithin(limits.Check{Limit: webhooks, Used: 1_000_000, Describe: atMost}))

	_, err = limits.Load(context.Background(), true, func(context.Context) (limits.Plan, error) {
		return nil, errors.New("license server down")
	})
	require.Error(t, err)
}

func TestAssertWithin_AllowsReachingTheCapAndRefusesPassingIt(t *testing.T) {
	l := limits.ForPlan(true, plan{webhooks: 100})
	check := func(used, adding int) error {
		return l.AssertWithin(limits.Check{Limit: webhooks, Used: used, Adding: adding, Describe: atMost})
	}
	require.NoError(t, check(99, 0))
	require.NoError(t, check(95, 5))
	require.Error(t, check(95, 6))

	err := check(100, 0)
	var refused *errutil.Error
	require.ErrorAs(t, err, &refused)
	assert.Equal(t, 400, refused.Status)
	assert.Equal(t, "ResourceLimitExceeded", refused.Name)
	assert.Equal(t, "at most 100", refused.Message)
	assert.Equal(t, map[string]any{"limit": webhooks, "max": 100, "used": 100, "adding": 1}, refused.Details)
}
