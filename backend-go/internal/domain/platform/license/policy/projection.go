// Package policy decides what a license is worth: the free tier, how License Server entitlements
// become a plan, and how license keys are read and verified.
package policy

import (
	"encoding/json"
	"maps"
	"strings"
	"time"

	"github.com/infisical/api/internal/domain/platform/license/licenseserver"
	"github.com/infisical/api/internal/domain/platform/license/models"
)

// CommunityFeatures is what an instance with no license gets.
func CommunityFeatures() map[string]any { return defaultOnPremFeatures() }

// CloudPlanFeatures is a cloud org's plan. nil entitlements give the free plan.
func CloudPlanFeatures(entitlements *licenseserver.Entitlements) map[string]any {
	plan := defaultOnPremFeatures()
	if entitlements != nil {
		plan = applyEntitlements(plan, entitlements)
	}
	return withCloudPlanDefaults(plan, entitlements)
}

// SelfHostedLicenseFeatures is an online license, or an offline v2 license.
func SelfHostedLicenseFeatures(entitlements *licenseserver.Entitlements) map[string]any {
	return applyEntitlements(selfHostedLicenseBase(), entitlements)
}

// OfflineV1LicenseFeatures overlays a legacy offline license's frozen snapshot on today's defaults.
func OfflineV1LicenseFeatures(features map[string]any) map[string]any {
	plan := selfHostedLicenseBase()
	maps.Copy(plan, features)
	return plan
}

// A licensed self-hosted instance is not held to the free tier's CA cap.
func selfHostedLicenseBase() map[string]any {
	plan := defaultOnPremFeatures()
	plan["maxCas"] = nil
	return plan
}

func applyEntitlements(plan map[string]any, entitlements *licenseserver.Entitlements) map[string]any {
	if entitlements.Slug != nil {
		plan["slug"] = *entitlements.Slug
	} else {
		plan["slug"] = nil
	}

	productPlans := make([]any, 0, len(entitlements.Products))
	for _, product := range entitlements.Products {
		productPlans = append(productPlans, map[string]any{
			"productKey":   product.ProductKey,
			"planKey":      stringOrNil(product.PlanKey),
			"status":       stringOrNil(product.Status),
			"trialPlanKey": stringOrNil(product.TrialPlanKey),
			"trialEndsAt":  stringOrNil(product.TrialEndsAt),
		})
	}
	plan["productPlans"] = productPlans
	plan["notices"] = projectNotices(entitlements.Notices)

	for _, mapping := range FeatureMappings {
		if mapping.Field == "" {
			continue
		}
		value, granted := entitledValue(mapping, entitlements)
		if !granted {
			continue
		}
		parent, child, nested := strings.Cut(mapping.Field, ".")
		if !nested {
			plan[mapping.Field] = value
			continue
		}
		if group, ok := plan[parent].(map[string]any); ok {
			group[child] = value
		}
	}
	return plan
}

func entitledValue(mapping FeatureMapping, entitlements *licenseserver.Entitlements) (value any, granted bool) {
	for _, legacyKey := range mapping.LegacyV2Keys {
		if entitlements.Features[legacyKey].Value == true {
			return true, true
		}
	}
	feature, ok := entitlements.Features[mapping.V2Key]
	return feature.Value, ok
}

func withCloudPlanDefaults(plan map[string]any, entitlements *licenseserver.Entitlements) map[string]any {
	if _, present := plan[string(models.LimitPkiDiscoveryJobsPerOrg)]; !present {
		plan[string(models.LimitPkiDiscoveryJobsPerOrg)] = models.DefaultPkiDiscoveryJobsPerOrg
	}
	// Cloud includes managed storage unless the License Server set the feature explicitly.
	source := ""
	if entitlements != nil {
		source = entitlements.Features["agent_vault_managed_storage"].Source
	}
	if source == "" || source == "default" {
		plan["agentVaultManagedStorage"] = true
	}
	return plan
}

func projectNotices(rawNotices []json.RawMessage) []any {
	notices := make([]any, 0, len(rawNotices))
	for _, raw := range rawNotices {
		var notice struct {
			Type          string  `json:"type"`
			ProductKey    *string `json:"product_key"`
			TrialPlanKey  *string `json:"trial_plan_key"`
			AccessEndsAt  *string `json:"access_ends_at"`
			NextAttemptAt *string `json:"next_attempt_at"`
			Cause         *string `json:"cause"`
			Since         *string `json:"since"`
		}
		if err := json.Unmarshal(raw, &notice); err != nil {
			continue
		}
		switch notice.Type {
		case "subscription_payment_failed":
			if !isOptionalTimestamp(notice.Since) {
				continue
			}
			notices = append(notices, map[string]any{
				"type": notice.Type, "cause": stringOrNil(notice.Cause), "since": stringOrNil(notice.Since),
			})
		case "trial_payment_failed":
			if notice.ProductKey == nil || notice.AccessEndsAt == nil ||
				!isOptionalTimestamp(notice.AccessEndsAt) || !isOptionalTimestamp(notice.NextAttemptAt) {
				continue
			}
			notices = append(notices, map[string]any{
				"type":          notice.Type,
				"productKey":    *notice.ProductKey,
				"trialPlanKey":  stringOrNil(notice.TrialPlanKey),
				"accessEndsAt":  *notice.AccessEndsAt,
				"nextAttemptAt": stringOrNil(notice.NextAttemptAt),
				"cause":         stringOrNil(notice.Cause),
			})
		}
	}
	return notices
}

func isOptionalTimestamp(value *string) bool {
	if value == nil {
		return true
	}
	_, err := time.Parse(time.RFC3339Nano, *value)
	return err == nil
}

func stringOrNil(value *string) any {
	if value == nil {
		return nil
	}
	return *value
}
