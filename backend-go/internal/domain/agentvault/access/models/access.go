// Package models decides whether an organization may broker credentials through Agent Vault: on Infisical Cloud an
// organization whose plan says no brokers for free up to a monthly limit. Spec:
// backend/src/domains/agent-vault/agent-vault/ee/models/agent-vault-access.ts.
package models

import (
	"fmt"
	"time"

	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/errutil"
)

// State is why an organization may or may not broker.
type State string

const (
	// StateSelfHosted is free and never counted.
	StateSelfHosted State = "self-hosted"
	// StatePlan is a plan that includes Agent Vault.
	StatePlan State = "plan"
	// StateOpen is a plan that says nothing yet, which never blocks.
	StateOpen         State = "open"
	StateFree         State = "free"
	StateLimitReached State = "limit-reached"
)

const (
	FreeMonthlyLimit   = 5000
	warnAtShareOfLimit = 0.75
)

// Threshold is a free-tier notice point.
type Threshold string

const (
	ThresholdWarning Threshold = "warning"
	ThresholdLimit   Threshold = "limit"
)

// ThresholdPercent is the share of the free requests a threshold stands for.
func ThresholdPercent(t Threshold) int {
	if t == ThresholdWarning {
		return 75
	}
	return 100
}

// ThresholdsReached lists the thresholds a month's count has reached, warning first.
func ThresholdsReached(used int) []Threshold {
	reached := []Threshold{}
	if float64(used) >= FreeMonthlyLimit*warnAtShareOfLimit {
		reached = append(reached, ThresholdWarning)
	}
	if used >= FreeMonthlyLimit {
		reached = append(reached, ThresholdLimit)
	}
	return reached
}

// UsageMonth is a calendar month in UTC, the free tier's counting period.
type UsageMonth struct {
	year  int
	month time.Month
}

func MonthOf(at time.Time) UsageMonth {
	at = at.UTC()
	return UsageMonth{year: at.Year(), month: at.Month()}
}

func (m UsageMonth) Key() string { return fmt.Sprintf("%d-%02d", m.year, int(m.month)) }

func (m UsageMonth) ResetsAt() time.Time {
	return time.Date(m.year, m.month+1, 1, 0, 0, 0, 0, time.UTC)
}

// SecondsUntilReset rounds up and is never negative.
func (m UsageMonth) SecondsUntilReset(from time.Time) int64 {
	ms := m.ResetsAt().Sub(from).Milliseconds()
	if ms <= 0 {
		return 0
	}
	return (ms + 999) / 1000
}

// FreeUsage is a free-tier organization's count this month.
type FreeUsage struct {
	Used     int
	Limit    int
	ResetsAt time.Time
}

type Access struct {
	state State
	usage *FreeUsage
}

// IsLimited reports whether the monthly count decides: self-hosted is never counted, and a plan that says nothing
// is not limited, so a missing switch never blocks anyone.
func IsLimited(isCloud bool, plan *licensemodels.Plan) bool {
	return isCloud && !plan.Allows(licensemodels.ProductAgentVault)
}

// Decide takes used as nil when the count could not be read, which allows: an outage never blocks.
func Decide(isCloud bool, plan *licensemodels.Plan, used *int, now time.Time) *Access {
	switch {
	case !isCloud:
		return &Access{state: StateSelfHosted}
	case plan.Grants(licensemodels.ProductAgentVault):
		return &Access{state: StatePlan}
	case plan.Allows(licensemodels.ProductAgentVault):
		return &Access{state: StateOpen}
	case used == nil:
		return &Access{state: StateFree}
	}
	usage := &FreeUsage{Used: *used, Limit: FreeMonthlyLimit, ResetsAt: MonthOf(now).ResetsAt()}
	state := StateFree
	if *used >= FreeMonthlyLimit {
		state = StateLimitReached
	}
	return &Access{state: state, usage: usage}
}

func (a *Access) State() State { return a.state }

func (a *Access) Allowed() bool { return a.state != StateLimitReached }

// FreeUsage caps the count at the limit: a proxy keeps brokering until its next check, so the count can pass it.
func (a *Access) FreeUsage() *FreeUsage {
	if a.usage == nil {
		return nil
	}
	shown := *a.usage
	shown.Used = min(shown.Used, shown.Limit)
	return &shown
}

func (a *Access) Warn() bool {
	return a.usage != nil && float64(a.usage.Used) >= float64(a.usage.Limit)*warnAtShareOfLimit
}

// AssertAllowed refuses an organization past its free requests this month (a RuleViolationError, so a 400).
func (a *Access) AssertAllowed() error {
	if a.Allowed() || a.usage == nil {
		return nil
	}
	return errutil.BadRequest("This organization used its %s free Agent Vault requests this month. An admin can add a payment method in Usage & Billing, or wait for next month.", groupThousands(a.usage.Limit)).
		WithName("AgentVaultFreeLimitReached")
}

func groupThousands(n int) string {
	s := fmt.Sprintf("%d", n)
	out := ""
	for i, r := range s {
		if i > 0 && (len(s)-i)%3 == 0 {
			out += ","
		}
		out += string(r)
	}
	return out
}
