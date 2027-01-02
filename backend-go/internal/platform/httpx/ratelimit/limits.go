// Package ratelimit ports backend/src/server/config/rateLimiter.ts and the
// inject-rate-limits plugin: fixed-window request limits, one counter per route
// and caller, with read, write and secrets limits taken from the organization's plan.
package ratelimit

// Limits are the per-request limits a bucket reads its maximum from.
type Limits struct {
	Read             int
	PublicEndpoint   int
	Write            int
	Secrets          int
	Auth             int
	InviteUser       int
	Mfa              int
	IdentityCreation int
	ProjectCreation  int
}

// DefaultLimits apply to requests without an organization, and to the limits a plan does not set.
var DefaultLimits = Limits{
	Read:             60,
	PublicEndpoint:   30,
	Write:            200,
	Secrets:          60,
	Auth:             60,
	InviteUser:       30,
	Mfa:              20,
	IdentityCreation: 30,
	ProjectCreation:  30,
}

// PlanLimits are the limits an organization's plan sets. A nil field keeps the default.
type PlanLimits struct {
	// Slug names the plan in metrics.
	Slug    string
	Read    *int
	Write   *int
	Secrets *int
}

func (d Limits) withPlan(plan PlanLimits) Limits {
	if plan.Read != nil {
		d.Read = *plan.Read
	}
	if plan.Write != nil {
		d.Write = *plan.Write
	}
	if plan.Secrets != nil {
		d.Secrets = *plan.Secrets
	}
	return d
}
