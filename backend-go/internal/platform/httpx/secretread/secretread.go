// Package secretread ports the two limits on routes that list secret values
// (backend/src/server/plugins/secret-read-concurrency-limit.ts and secrets-org-budget.ts):
//
//   - Concurrency bounds the secrets that list requests hold in memory at once on
//     this instance, so a few very large lists cannot exhaust it for everyone.
//   - OrgBudget bounds how many secrets a root organization reads per minute.
//
// A route takes both in this order: OrgBudget.Check, Concurrency.Acquire, load
// (calling Read.ReportSize as the count becomes known), Read.Release, OrgBudget.Charge.
// The rules for routes are in the "Secret Read Limits" section of backend/AGENTS.md.
package secretread

import (
	"fmt"
	"sync"
	"time"
)

// Mode is how a limit is applied.
type Mode string

const (
	// ModeOff counts nothing.
	ModeOff Mode = "off"
	// ModeObserve counts and reports what enforce would refuse, refusing nothing.
	ModeObserve Mode = "observe"
	ModeEnforce Mode = "enforce"
)

func ParseMode(value string) (Mode, error) {
	switch Mode(value) {
	case "":
		return ModeOff, nil
	case ModeOff, ModeObserve, ModeEnforce:
		return Mode(value), nil
	default:
		return "", fmt.Errorf("secretread: mode must be off, observe or enforce, got %q", value)
	}
}

// Caller is who a read is counted against. The zero value is a caller without an organization.
type Caller struct {
	RootOrgID string
	// PlanSlug labels metrics only.
	PlanSlug string
}

// Bucket names the limit that had no room, as reported in metrics.
type Bucket string

const (
	BucketOrgBudget          Bucket = "org_budget"
	BucketReadBudget         Bucket = "read_budget"
	BucketReadBudgetOrgShare Bucket = "read_budget_org_share"
)

type Outcome string

const (
	OutcomeRefused     Outcome = "refused"
	OutcomeWouldRefuse Outcome = "would_refuse"
)

type EstimateSource string

const (
	EstimateDefault   EstimateSource = "default"
	EstimateLastKnown EstimateSource = "last_known"
)

// Metrics receives what the limits observe. Organization ids are deliberately
// absent: they are unbounded and must not become metric attributes.
type Metrics interface {
	LimitExceeded(bucket Bucket, outcome Outcome, planSlug string)
	OversizedOrgShare(outcome Outcome, planSlug string)
	ReadSize(secretCount, estimate int, source EstimateSource)
	OrgBudgetUsage(usedCredits int64, planSlug string)
	OrgBudgetExceeded(exceededCredits int64, planSlug string)
}

// NoMetrics discards everything.
type NoMetrics struct{}

func (NoMetrics) LimitExceeded(Bucket, Outcome, string) {}
func (NoMetrics) OversizedOrgShare(Outcome, string)     {}
func (NoMetrics) ReadSize(int, int, EstimateSource)     {}
func (NoMetrics) OrgBudgetUsage(int64, string)          {}
func (NoMetrics) OrgBudgetExceeded(int64, string)       {}

const logInterval = 10 * time.Second

// logThrottle lets one message per key through every logInterval.
type logThrottle struct {
	mu   sync.Mutex
	last map[string]time.Time
}

func (t *logThrottle) allow(key string) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	now := time.Now()
	if now.Sub(t.last[key]) <= logInterval {
		return false
	}
	if t.last == nil {
		t.last = map[string]time.Time{}
	}
	t.last[key] = now
	return true
}
