// Package limits answers "may this org add one more?" for the per-plan resource caps (webhooks per
// project, folders per environment, ...). Caps exist only on Infisical Cloud; a self-hosted
// instance is never capped and never reads a plan.
//
// The license domain owns what each cap is and which plan field holds it; it satisfies Plan. This
// package owns only the check and the refusal, so every capability refuses the same way.
package limits

import (
	"context"

	"github.com/infisical/api/internal/platform/errutil"
)

// Plan is what the check needs from an org's plan.
type Plan interface {
	// ResourceLimit returns the cap for a limit name (the TypeScript ResourceLimit value, such as
	// "webhooksPerProject"), and false when the plan does not cap it.
	ResourceLimit(limit string) (cap int, capped bool)
}

// Limits is the set of caps that apply to one org. The zero value caps nothing.
type Limits struct {
	plan Plan
}

// None caps nothing.
func None() Limits { return Limits{plan: nil} }

// ForPlan returns the caps of plan on Infisical Cloud and no caps anywhere else.
func ForPlan(isCloud bool, plan Plan) Limits {
	if !isCloud {
		return None()
	}
	return Limits{plan: plan}
}

// Load is ForPlan for callers that have not read the plan yet: getPlan runs only on Infisical Cloud.
func Load(ctx context.Context, isCloud bool, getPlan func(ctx context.Context) (Plan, error)) (Limits, error) {
	if !isCloud {
		return None(), nil
	}
	plan, err := getPlan(ctx)
	if err != nil {
		return None(), err
	}
	return Limits{plan: plan}, nil
}

// Max returns the cap for limit, and false when there is none.
func (l Limits) Max(limit string) (int, bool) {
	if l.plan == nil {
		return 0, false
	}
	return l.plan.ResourceLimit(limit)
}

// Check describes one addition to check against a cap.
type Check struct {
	Limit string
	// Used is how many exist now; count it on the primary, inside the transaction that adds.
	Used int
	// Adding defaults to 1.
	Adding int
	// Describe returns the whole refusal message given the cap, so each caller names the resource
	// and the way out in its own words.
	Describe func(max int) string
}

// AssertWithin allows reaching the cap and refuses going past it with a 400 ResourceLimitExceeded
// whose details name the limit, its maximum and the usage.
func (l Limits) AssertWithin(c Check) error {
	adding := c.Adding
	if adding == 0 {
		adding = 1
	}
	limit, capped := l.Max(c.Limit)
	if !capped || c.Used+adding <= limit {
		return nil
	}
	return errutil.BadRequest("%s", c.Describe(limit)).
		WithName("ResourceLimitExceeded").
		WithDetails(map[string]any{"limit": c.Limit, "max": limit, "used": c.Used, "adding": adding})
}
