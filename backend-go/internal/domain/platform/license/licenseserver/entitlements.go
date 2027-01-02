// Package licenseserver is the client for the Infisical License Server: entitlements, usage
// reports and billing, for both Infisical Cloud and self-hosted online licenses.
package licenseserver

import (
	"encoding/json"
	"fmt"
)

// SelfHostedLicenseOrgID is the org id a self-hosted instance reports and reads under.
const SelfHostedLicenseOrgID = "self-hosted"

// MaxUsageEventsPerRequest is the License Server's cap on one usage-events request.
const MaxUsageEventsPerRequest = 1000

// EntitlementOrg is the org a plan is fetched for. Name and slug are how the License Server
// learns them, so send fresh values.
type EntitlementOrg struct {
	ID   string
	Name string
	Slug string
}

// EntitlementFeature is one feature's granted value: a bool, a number, a string or nil.
type EntitlementFeature struct {
	Value  any
	Source string
	// FromProduct is the product that grants the feature, when one does.
	FromProduct string
}

type EntitlementProduct struct {
	ProductKey   string  `json:"product_key"`
	PlanKey      *string `json:"plan_key"`
	Status       *string `json:"status"`
	TrialPlanKey *string `json:"trial_plan_key"`
	TrialEndsAt  *string `json:"trial_ends_at"`
}

// Entitlements is the License Server's answer to "what is this org (or instance) entitled to".
type Entitlements struct {
	Slug     *string
	Features map[string]EntitlementFeature
	Products []EntitlementProduct
	// Notices are kept raw: an unreadable one is dropped by the projection, not the whole answer.
	Notices []json.RawMessage
}

// ParseEntitlements refuses a body the plan projection cannot trust.
func ParseEntitlements(raw []byte) (*Entitlements, error) {
	var body struct {
		Slug     *string                    `json:"slug"`
		Features map[string]json.RawMessage `json:"features"`
		Products []json.RawMessage          `json:"products"`
		Notices  json.RawMessage            `json:"notices"`
	}
	if err := json.Unmarshal(raw, &body); err != nil {
		return nil, fmt.Errorf("licenseserver.ParseEntitlements: %w", err)
	}
	if body.Features == nil {
		return nil, fmt.Errorf("licenseserver.ParseEntitlements: features is missing")
	}

	entitlements := &Entitlements{Slug: body.Slug, Features: make(map[string]EntitlementFeature, len(body.Features))}
	for key, rawFeature := range body.Features {
		var feature struct {
			Value  *json.RawMessage `json:"value"`
			Source string           `json:"source"`
			// A non-string from_product is read as absent rather than failing the feature.
			FromProduct json.RawMessage `json:"from_product"`
		}
		if err := json.Unmarshal(rawFeature, &feature); err != nil {
			return nil, fmt.Errorf("licenseserver.ParseEntitlements: feature %q: %w", key, err)
		}
		var value any
		if feature.Value != nil {
			if err := json.Unmarshal(*feature.Value, &value); err != nil {
				return nil, fmt.Errorf("licenseserver.ParseEntitlements: feature %q: %w", key, err)
			}
		}
		switch value.(type) {
		case nil, bool, float64, string:
		default:
			return nil, fmt.Errorf("licenseserver.ParseEntitlements: feature %q has a value that is not a boolean, number or string", key)
		}
		entitlements.Features[key] = EntitlementFeature{Value: value, Source: feature.Source}
		var fromProduct string
		if json.Unmarshal(feature.FromProduct, &fromProduct) == nil && fromProduct != "" {
			granted := entitlements.Features[key]
			granted.FromProduct = fromProduct
			entitlements.Features[key] = granted
		}
	}

	for i, rawProduct := range body.Products {
		var product struct {
			EntitlementProduct
			ProductKey *string `json:"product_key"`
		}
		if err := json.Unmarshal(rawProduct, &product); err != nil {
			return nil, fmt.Errorf("licenseserver.ParseEntitlements: product %d: %w", i, err)
		}
		if product.ProductKey == nil {
			return nil, fmt.Errorf("licenseserver.ParseEntitlements: product %d has no product_key", i)
		}
		product.EntitlementProduct.ProductKey = *product.ProductKey
		entitlements.Products = append(entitlements.Products, product.EntitlementProduct)
	}

	// An unreadable notices list is dropped rather than failing the plan.
	if len(body.Notices) > 0 {
		_ = json.Unmarshal(body.Notices, &entitlements.Notices)
	}
	return entitlements, nil
}
