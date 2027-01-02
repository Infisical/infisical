package models

import "github.com/infisical/api/internal/platform/errutil"

// ResourceLimits are the caps that keep one tenant from filling the database. They are
// plan-driven on Cloud only; a self-hosted instance gets NoResourceLimits.
type ResourceLimits struct {
	plan *Plan
}

func NoResourceLimits() ResourceLimits { return ResourceLimits{} }

func ResourceLimitsFromPlan(plan *Plan) ResourceLimits { return ResourceLimits{plan: plan} }

// Max is nil when uncapped, so callers can skip the count query.
func (l ResourceLimits) Max(limit ResourceLimit) *int {
	if l.plan == nil {
		return nil
	}
	return l.plan.Limit(planLimitByResource[limit])
}

// ExceededCap returns the cap when used plus adding goes past it, nil otherwise.
func (l ResourceLimits) ExceededCap(limit ResourceLimit, used, adding int) *int {
	limitCap := l.Max(limit)
	if limitCap != nil && used+adding > *limitCap {
		return limitCap
	}
	return nil
}

// ResourceLimitDetails is the details object of a ResourceLimitExceeded error.
type ResourceLimitDetails struct {
	Limit  ResourceLimit `json:"limit"`
	Max    int           `json:"max"`
	Used   int           `json:"used"`
	Adding int           `json:"adding"`
}

// AssertWithin refuses when used plus adding goes past the cap. describe builds the whole message
// so each call site can name the resource and the way out.
func (l ResourceLimits) AssertWithin(limit ResourceLimit, used, adding int, describe func(limitMax int) string) error {
	limitCap := l.ExceededCap(limit, used, adding)
	if limitCap == nil {
		return nil
	}
	return errutil.BadRequest("%s", describe(*limitCap)).
		WithName("ResourceLimitExceeded").
		WithDetails(ResourceLimitDetails{Limit: limit, Max: *limitCap, Used: used, Adding: adding})
}
