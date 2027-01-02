// Package models holds the license domain's types: a plan and the rules for reading it, the
// instance's own license, seat usage and the usage meters.
package models

import (
	"encoding/json"
	"fmt"

	"github.com/infisical/api/internal/platform/errutil"
)

// DefaultPkiDiscoveryJobsPerOrg caps discovery jobs for a plan that predates the limit.
const DefaultPkiDiscoveryJobsPerOrg = 50

// RateLimits are the per-minute request caps a plan sets.
type RateLimits struct {
	ReadLimit    int
	WriteLimit   int
	SecretsLimit int
}

// ProductPlan is the plan an org holds for one product.
type ProductPlan struct {
	ProductKey   string  `json:"productKey"`
	PlanKey      *string `json:"planKey"`
	Status       *string `json:"status"`
	TrialPlanKey *string `json:"trialPlanKey"`
	TrialEndsAt  *string `json:"trialEndsAt"`
}

// Plan is what an org is entitled to. Its features are the JSON object the License Server
// projection produces, the key store caches and the API returns, so they are kept in that shape:
// a field this build does not know about survives a read and a write. Check a flag with Has or
// Assert, a product with Allows, a cap with Limit or Exceeds; never read a field directly.
type Plan struct {
	features map[string]any
}

// RestorePlan copies features, so later changes to the caller's map never reach the plan.
func RestorePlan(features map[string]any) (*Plan, error) {
	raw, err := json.Marshal(features)
	if err != nil {
		return nil, fmt.Errorf("models.RestorePlan: %w", err)
	}
	return PlanFromJSON(raw)
}

// PlanFromJSON reads a plan from its cached or API form.
func PlanFromJSON(raw []byte) (*Plan, error) {
	var features map[string]any
	if err := json.Unmarshal(raw, &features); err != nil {
		return nil, fmt.Errorf("models.PlanFromJSON: %w", err)
	}
	if features == nil {
		return nil, fmt.Errorf("models.PlanFromJSON: plan is not a JSON object")
	}
	return &Plan{features: features}, nil
}

// Slug is empty for the community edition and for the free plan served while no plan can be fetched.
func (p *Plan) Slug() string {
	slug, _ := p.features["slug"].(string)
	return slug
}

func (p *Plan) IsPaid() bool { return p.Slug() != "" }

// IsOffline reports an air-gapped license: the billing UI shows a read-only banner instead of live billing.
func (p *Plan) IsOffline() bool { return truthy(p.features["isOffline"]) }

func (p *Plan) ProductPlans() []ProductPlan {
	raw, err := json.Marshal(p.features["productPlans"])
	if err != nil {
		return nil
	}
	var plans []ProductPlan
	if err := json.Unmarshal(raw, &plans); err != nil {
		return nil
	}
	return plans
}

// Notices are returned in their API shape; see the policy package for the types the License Server sends.
func (p *Plan) Notices() []map[string]any {
	list, _ := p.features["notices"].([]any)
	notices := make([]map[string]any, 0, len(list))
	for _, item := range list {
		if notice, ok := item.(map[string]any); ok {
			notices = append(notices, notice)
		}
	}
	return notices
}

func (p *Plan) RateLimits() RateLimits {
	limits, _ := p.features["rateLimits"].(map[string]any)
	read, _ := number(limits["readLimit"])
	write, _ := number(limits["writeLimit"])
	secrets, _ := number(limits["secretsLimit"])
	return RateLimits{ReadLimit: int(read), WriteLimit: int(write), SecretsLimit: int(secrets)}
}

// AuditLogsRetentionDays is nil when the plan keeps logs forever.
func (p *Plan) AuditLogsRetentionDays() *int { return p.optionalInt("auditLogsRetentionDays") }

func (p *Plan) AgentVaultSessionLogRetentionDays() *int {
	return p.optionalInt("agentVaultSessionLogRetentionDays")
}

func (p *Plan) Has(feature PlanFeature) bool { return truthy(p.features[string(feature)]) }

// Assert refuses with a message naming the feature.
func (p *Plan) Assert(feature PlanFeature) error {
	return p.AssertWithMessage(feature,
		fmt.Sprintf("Your current plan does not include %s. Upgrade your plan to use it.", featureNames[feature]))
}

// AssertWithMessage is Assert for a caller that words its own refusal.
func (p *Plan) AssertWithMessage(feature PlanFeature, message string) error {
	if p.Has(feature) {
		return nil
	}
	return errutil.BadRequest("%s", message)
}

// Limit is the cap this plan enforces, or nil when it has none.
func (p *Plan) Limit(name PlanLimit) *int {
	switch name {
	case LimitIdentities:
		// Enterprise is uncapped unless it opts into enforcement; 0 has always meant no cap.
		if p.Slug() == "enterprise" && !truthy(p.features["enforceIdentityLimit"]) {
			return nil
		}
		limit := p.optionalInt(string(LimitIdentities))
		if limit == nil || *limit == 0 {
			return nil
		}
		return limit
	case LimitCertificateAuthorities:
		// More internal CAs than total is a License Server misconfig, so the larger wins (the free tier sets only maxCas).
		maxCas, maxInternal := p.optionalInt("maxCas"), p.optionalInt("maxInternalCas")
		if maxCas != nil && maxInternal != nil && *maxInternal > *maxCas {
			return maxInternal
		}
		return maxCas
	case LimitPkiDiscoveryJobsPerOrg:
		if _, present := p.features[string(name)]; !present {
			limit := DefaultPkiDiscoveryJobsPerOrg
			return &limit
		}
		return p.optionalInt(string(name))
	default:
		// Offline v1 licenses are a frozen snapshot, so a newer limit can be missing.
		return p.optionalInt(string(name))
	}
}

func (p *Plan) IsLimited(name PlanLimit) bool { return p.Limit(name) != nil }

// Exceeds reports whether adding more on top of used goes past the cap. adding 0 asks whether
// usage is already over it.
func (p *Plan) Exceeds(name PlanLimit, used, adding int) bool {
	limit := p.Limit(name)
	return limit != nil && used+adding > *limit
}

// Allows reports whether the plan leaves the product available: only an explicit false switches it off.
func (p *Plan) Allows(product PlanProduct) bool {
	value, isBool := p.features[string(product)].(bool)
	return !isBool || value
}

// Grants reports whether the plan explicitly includes the product, as a purchase or an override does.
func (p *Plan) Grants(product PlanProduct) bool {
	value, _ := p.features[string(product)].(bool)
	return value
}

// Features returns a mutable copy, for the cache and API responses.
func (p *Plan) Features() map[string]any {
	raw, err := json.Marshal(p.features)
	if err != nil {
		panic("models.Plan.Features: plan features stopped being JSON: " + err.Error())
	}
	var features map[string]any
	if err := json.Unmarshal(raw, &features); err != nil {
		panic("models.Plan.Features: plan features stopped being JSON: " + err.Error())
	}
	return features
}

func (p *Plan) MarshalJSON() ([]byte, error) { return json.Marshal(p.features) }

func (p *Plan) optionalInt(field string) *int {
	value, ok := number(p.features[field])
	if !ok {
		return nil
	}
	limit := int(value)
	return &limit
}

func number(value any) (float64, bool) {
	n, ok := value.(float64)
	return n, ok
}

// truthy follows JavaScript's Boolean(), which is how the TypeScript backend reads plan flags.
func truthy(value any) bool {
	switch v := value.(type) {
	case bool:
		return v
	case float64:
		return v != 0
	case string:
		return v != ""
	case nil:
		return false
	default:
		return true
	}
}
