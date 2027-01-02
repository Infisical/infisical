package models

import (
	"errors"
	"testing"

	"github.com/infisical/api/internal/platform/errutil"
)

func plan(t *testing.T, features map[string]any) *Plan {
	t.Helper()
	p, err := RestorePlan(features)
	if err != nil {
		t.Fatalf("RestorePlan: %v", err)
	}
	return p
}

func intOrNil(v *int) any {
	if v == nil {
		return nil
	}
	return *v
}

func TestPlanAssert(t *testing.T) {
	t.Run("refuses a feature the plan lacks, naming it", func(t *testing.T) {
		err := plan(t, map[string]any{"secretApproval": false}).Assert(FeatureSecretApproval)
		var apiErr *errutil.Error
		if !errors.As(err, &apiErr) {
			t.Fatalf("want *errutil.Error, got %v", err)
		}
		want := "Your current plan does not include " + featureNames[FeatureSecretApproval] + ". Upgrade your plan to use it."
		if apiErr.Status != 400 || apiErr.Name != "BadRequest" || apiErr.Message != want {
			t.Fatalf("got %d %s %q", apiErr.Status, apiErr.Name, apiErr.Message)
		}
	})
	t.Run("refuses with the caller's message when one is given", func(t *testing.T) {
		err := plan(t, map[string]any{}).AssertWithMessage(FeatureRbac, "custom refusal")
		var apiErr *errutil.Error
		if !errors.As(err, &apiErr) || apiErr.Message != "custom refusal" {
			t.Fatalf("got %v", err)
		}
	})
	t.Run("allows a feature the plan includes", func(t *testing.T) {
		if err := plan(t, map[string]any{"rbac": true}).Assert(FeatureRbac); err != nil {
			t.Fatalf("got %v", err)
		}
	})
	t.Run("every feature has a customer-facing name", func(t *testing.T) {
		if len(featureNames) == 0 {
			t.Fatal("no feature names")
		}
		for feature, name := range featureNames {
			if name == "" {
				t.Errorf("feature %s has no name", feature)
			}
		}
	})
}

func TestPlanLimit(t *testing.T) {
	cases := []struct {
		name     string
		features map[string]any
		limit    PlanLimit
		want     any
	}{
		{"enterprise not enforcing its identity limit is uncapped", map[string]any{"slug": "enterprise", "identityLimit": 10}, LimitIdentities, nil},
		{"non-enterprise keeps its identity limit", map[string]any{"slug": "pro", "identityLimit": 10}, LimitIdentities, 10},
		{"enterprise enforcing keeps its identity limit", map[string]any{"slug": "enterprise", "enforceIdentityLimit": true, "identityLimit": 10}, LimitIdentities, 10},
		{"identity limit 0 is uncapped", map[string]any{"identityLimit": 0}, LimitIdentities, nil},
		{"any other limit of 0 is a cap", map[string]any{string(LimitHoneyTokens): 0}, LimitHoneyTokens, 0},
		{"larger internal CA limit wins", map[string]any{"maxCas": 5, "maxInternalCas": 10}, LimitCertificateAuthorities, 10},
		{"total CA limit wins when larger", map[string]any{"maxCas": 10, "maxInternalCas": 5}, LimitCertificateAuthorities, 10},
		{"only maxCas set", map[string]any{"maxCas": 3}, LimitCertificateAuthorities, 3},
		{"null maxCas is uncapped", map[string]any{"maxCas": nil, "maxInternalCas": 5}, LimitCertificateAuthorities, nil},
		{"older offline license without the limit is uncapped", map[string]any{}, LimitSecretSyncs, nil},
		{"missing discovery jobs keeps 50", map[string]any{}, LimitPkiDiscoveryJobsPerOrg, 50},
		{"null discovery jobs lifts the cap", map[string]any{string(LimitPkiDiscoveryJobsPerOrg): nil}, LimitPkiDiscoveryJobsPerOrg, nil},
		{"set discovery jobs is kept", map[string]any{string(LimitPkiDiscoveryJobsPerOrg): 7}, LimitPkiDiscoveryJobsPerOrg, 7},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := intOrNil(plan(t, tc.features).Limit(tc.limit)); got != tc.want {
				t.Fatalf("got %v, want %v", got, tc.want)
			}
		})
	}
}

func TestPlanExceeds(t *testing.T) {
	capped := plan(t, map[string]any{string(LimitHoneyTokens): 5})
	if !capped.Exceeds(LimitHoneyTokens, 5, 1) || capped.Exceeds(LimitHoneyTokens, 4, 1) {
		t.Fatal("one more at the cap must be refused, below it allowed")
	}
	if !capped.Exceeds(LimitHoneyTokens, 3, 3) || capped.Exceeds(LimitHoneyTokens, 5, 0) || !capped.Exceeds(LimitHoneyTokens, 6, 0) {
		t.Fatal("must count everything being added, and only existing overage when adding none")
	}
	if plan(t, map[string]any{}).Exceeds(LimitHoneyTokens, 1_000_000, 1) {
		t.Fatal("an uncapped plan never refuses")
	}
}

func TestPlanPaidAndProducts(t *testing.T) {
	if plan(t, map[string]any{"slug": nil}).IsPaid() || plan(t, map[string]any{"slug": ""}).IsPaid() || !plan(t, map[string]any{"slug": "pro"}).IsPaid() {
		t.Fatal("paid only with a slug")
	}
	p := plan(t, map[string]any{string(ProductPam): false, string(ProductCertManager): true, string(ProductAgentVault): nil})
	if p.Allows(ProductPam) || !p.Allows(ProductCertManager) || !p.Allows(ProductAgentVault) || !p.Allows(ProductSecretsTemporaryAccess) {
		t.Fatal("a product stays available unless explicitly switched off")
	}
	if p.Grants(ProductPam) || !p.Grants(ProductCertManager) || p.Grants(ProductAgentVault) || p.Grants(ProductSecretsTemporaryAccess) {
		t.Fatal("a product is granted only when explicitly included")
	}
}

func TestPlanIsACopy(t *testing.T) {
	source := map[string]any{"rbac": true, "rateLimits": map[string]any{"readLimit": 60}}
	p := plan(t, source)
	source["rbac"] = false
	source["rateLimits"].(map[string]any)["readLimit"] = 1
	if !p.Has(FeatureRbac) || p.RateLimits().ReadLimit != 60 {
		t.Fatal("plan changed with the map it was restored from")
	}
	out := p.Features()
	out["rbac"] = false
	out["rateLimits"].(map[string]any)["readLimit"] = 2
	if !p.Has(FeatureRbac) || p.RateLimits().ReadLimit != 60 {
		t.Fatal("plan changed through the copy Features handed out")
	}
}

func TestResourceLimits(t *testing.T) {
	limits := ResourceLimitsFromPlan(plan(t, map[string]any{string(LimitSecretsSyncsPerProject): 2}))
	if got := intOrNil(limits.Max(ResourceSecretSyncsPerProject)); got != 2 {
		t.Fatalf("cap = %v", got)
	}
	if limits.Max(ResourceTagsPerProject) != nil || NoResourceLimits().Max(ResourceSecretSyncsPerProject) != nil {
		t.Fatal("a missing cap, and none(), leave the org uncapped")
	}
	describe := func(limitMax int) string { return "too many syncs" }
	if err := limits.AssertWithin(ResourceSecretSyncsPerProject, 1, 1, describe); err != nil {
		t.Fatalf("reaching the cap must be allowed: %v", err)
	}
	err := limits.AssertWithin(ResourceSecretSyncsPerProject, 2, 1, describe)
	var apiErr *errutil.Error
	if !errors.As(err, &apiErr) {
		t.Fatalf("want refusal, got %v", err)
	}
	details, _ := apiErr.Details.(ResourceLimitDetails)
	if apiErr.Name != "ResourceLimitExceeded" || apiErr.Status != 400 || apiErr.Message != "too many syncs" ||
		details != (ResourceLimitDetails{Limit: ResourceSecretSyncsPerProject, Max: 2, Used: 2, Adding: 1}) {
		t.Fatalf("got %+v", apiErr)
	}
	for resource, planLimit := range planLimitByResource {
		got := ResourceLimitsFromPlan(plan(t, map[string]any{string(planLimit): 9})).Max(resource)
		if planLimit == LimitIdentities || planLimit == LimitCertificateAuthorities {
			continue
		}
		if intOrNil(got) != 9 {
			t.Errorf("%s does not read %s", resource, planLimit)
		}
	}
}

func TestSeatUsage(t *testing.T) {
	if got := SeatUsageFromBillableActors(3, 4); got != (SeatUsage{MembersUsed: 3, IdentitiesUsed: 7}) {
		t.Fatalf("got %+v", got)
	}
	capped := plan(t, map[string]any{"identityLimit": 5})
	err := SeatUsage{MembersUsed: 5, IdentitiesUsed: 5}.AssertAvailable(capped, "oidc")
	var apiErr *errutil.Error
	if !errors.As(err, &apiErr) || apiErr.Message != "Failed to create new member via OIDC due to member limit reached. Upgrade plan to add more members." {
		t.Fatalf("got %v", err)
	}
	if err := (SeatUsage{MembersUsed: 4, IdentitiesUsed: 4}).AssertAvailable(capped, ""); err != nil {
		t.Fatalf("below the cap: %v", err)
	}
	if err := (SeatUsage{MembersUsed: 99, IdentitiesUsed: 99}).AssertAvailable(plan(t, map[string]any{"identityLimit": nil}), ""); err != nil {
		t.Fatalf("uncapped: %v", err)
	}
}

func TestMeterFromKey(t *testing.T) {
	for _, meter := range AllMeters() {
		if got, ok := MeterFromKey(meter.Key); !ok || got != meter {
			t.Errorf("MeterFromKey(%q) = %+v, %v", meter.Key, got, ok)
		}
	}
	if _, ok := MeterFromKey("not_a_meter"); ok {
		t.Fatal("unknown key returned a meter")
	}
}

func TestInstanceEntitlements(t *testing.T) {
	ent, err := RestoreInstanceEntitlements(InstanceTypeEnterpriseOnPrem,
		map[string]any{"rbac": true, "instanceUserManagement": true, "fips": false}, "")
	if err != nil {
		t.Fatal(err)
	}
	if !ent.Plan().Has(FeatureRbac) || ent.Plan().Features()["instanceUserManagement"] != true {
		t.Fatal("the org plan must carry the license's features and instance flags")
	}
	if !ent.Has(InstanceFeatureInstanceUserManagement) || ent.Has(InstanceFeatureFips) || ent.IsCloud() {
		t.Fatal("instance flags misread")
	}
	if ent.LicenseID() != "unknown" {
		t.Fatalf("license id = %q", ent.LicenseID())
	}
}
