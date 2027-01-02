package policy

import (
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"io"
	"log/slog"
	"testing"
	"time"

	"github.com/infisical/api/internal/domain/platform/license/licenseserver"
	"github.com/infisical/api/internal/domain/platform/license/models"
)

func entitlements(t *testing.T, body string) *licenseserver.Entitlements {
	t.Helper()
	parsed, err := licenseserver.ParseEntitlements([]byte(body))
	if err != nil {
		t.Fatalf("ParseEntitlements: %v", err)
	}
	return parsed
}

func base(overrides map[string]any) map[string]any {
	plan := map[string]any{"rateLimits": map[string]any{"readLimit": 0, "writeLimit": 0, "secretsLimit": 0}}
	for key, value := range overrides {
		plan[key] = value
	}
	return plan
}

func TestApplyEntitlements_Features(t *testing.T) {
	t.Run("overlays a present v2 feature", func(t *testing.T) {
		plan := applyEntitlements(base(map[string]any{"rbac": false}), entitlements(t, `{"features":{"rbac":{"value":true}}}`))
		if plan["rbac"] != true {
			t.Fatalf("rbac = %v", plan["rbac"])
		}
	})
	t.Run("keeps the base value when v2 omits the key", func(t *testing.T) {
		plan := applyEntitlements(base(map[string]any{"rbac": true}), entitlements(t, `{"features":{}}`))
		if plan["rbac"] != true {
			t.Fatalf("rbac = %v", plan["rbac"])
		}
	})
	t.Run("projects a nested rateLimits field", func(t *testing.T) {
		plan := applyEntitlements(base(nil), entitlements(t, `{"features":{"read_rate_limit":{"value":500}}}`))
		if got := plan["rateLimits"].(map[string]any)["readLimit"]; got != float64(500) {
			t.Fatalf("readLimit = %v", got)
		}
	})
	t.Run("turns a feature on through a legacy registry key", func(t *testing.T) {
		plan := applyEntitlements(base(map[string]any{"pamEnterpriseAlerting": false}),
			entitlements(t, `{"features":{"pam_enterprise_alerting":{"value":false},"pam_slack_notifications":{"value":true}}}`))
		if plan["pamEnterpriseAlerting"] != true {
			t.Fatalf("pamEnterpriseAlerting = %v", plan["pamEnterpriseAlerting"])
		}
	})
	t.Run("writes a null value as uncapped", func(t *testing.T) {
		plan := applyEntitlements(base(map[string]any{"auditLogsRetentionDays": 30}),
			entitlements(t, `{"features":{"audit_retention_days":{"value":null}}}`))
		if value, present := plan["auditLogsRetentionDays"]; !present || value != nil {
			t.Fatalf("auditLogsRetentionDays = %v", value)
		}
	})
}

func TestApplyEntitlements_ProductsAndNotices(t *testing.T) {
	plan := applyEntitlements(base(nil), entitlements(t, `{
		"slug":"pro","features":{},
		"products":[{"product_key":"pam","plan_key":"pro","status":"trialing"}],
		"notices":[
			{"type":"trial_payment_failed","product_key":"secrets_management","trial_plan_key":"enterprise","access_ends_at":"2026-11-04T10:00:00Z","next_attempt_at":"2026-10-08T10:00:00Z","cause":"payment_action_required"},
			{"type":"subscription_payment_failed","cause":"card_declined"},
			{"type":"trial_payment_failed","product_key":"x","access_ends_at":"not a date"},
			{"type":"unknown_notice"},
			"garbage"
		]}`))
	raw, _ := json.Marshal(map[string]any{"slug": plan["slug"], "productPlans": plan["productPlans"], "notices": plan["notices"]})
	want := `{"notices":[` +
		`{"accessEndsAt":"2026-11-04T10:00:00Z","cause":"payment_action_required","nextAttemptAt":"2026-10-08T10:00:00Z","productKey":"secrets_management","trialPlanKey":"enterprise","type":"trial_payment_failed"},` +
		`{"cause":"card_declined","since":null,"type":"subscription_payment_failed"}],` +
		`"productPlans":[{"planKey":"pro","productKey":"pam","status":"trialing","trialEndsAt":null,"trialPlanKey":null}],"slug":"pro"}`
	if string(raw) != want {
		t.Fatalf("got  %s\nwant %s", raw, want)
	}
}

func TestCloudPlanFeatures(t *testing.T) {
	free := CloudPlanFeatures(nil)
	if free["agentVaultManagedStorage"] != true || free["pkiDiscoveryJobsPerOrgLimit"] == nil || free["slug"] != nil {
		t.Fatalf("free plan defaults wrong: %v %v %v", free["agentVaultManagedStorage"], free["pkiDiscoveryJobsPerOrgLimit"], free["slug"])
	}
	explicit := CloudPlanFeatures(entitlements(t, `{"features":{"agent_vault_managed_storage":{"value":false,"source":"plan"}}}`))
	if explicit["agentVaultManagedStorage"] != false {
		t.Fatal("an explicit managed storage grant must be kept")
	}
	byDefault := CloudPlanFeatures(entitlements(t, `{"features":{"agent_vault_managed_storage":{"value":false,"source":"default"}}}`))
	if byDefault["agentVaultManagedStorage"] != true {
		t.Fatal("a defaulted managed storage value must be switched on for cloud")
	}
}

func TestFeatureMappings_KeysAreUnique(t *testing.T) {
	seenKeys, seenFields := map[string]bool{}, map[string]bool{}
	for _, mapping := range FeatureMappings {
		if seenKeys[mapping.V2Key] {
			t.Errorf("duplicate v2 key %q", mapping.V2Key)
		}
		seenKeys[mapping.V2Key] = true
		if mapping.Field == "" {
			continue
		}
		if seenFields[mapping.Field] {
			t.Errorf("two mappings write %q", mapping.Field)
		}
		seenFields[mapping.Field] = true
	}
}

func TestReadLicenseKeyConfig(t *testing.T) {
	offline := base64.StdEncoding.EncodeToString([]byte(`{"license":{},"signature":"x"}`))
	cases := []struct {
		name, key, offlineKey string
		want                  LicenseKeyConfig
	}{
		{"online key", "abc-123", "", LicenseKeyConfig{IsValid: true, LicenseKey: "abc-123", Type: LicenseTypeOnline}},
		{"offline key in LICENSE_KEY", offline, "", LicenseKeyConfig{IsValid: true, LicenseKey: offline, Type: LicenseTypeOffline}},
		{"offline key in LICENSE_KEY_OFFLINE", "", offline, LicenseKeyConfig{IsValid: true, LicenseKey: offline, Type: LicenseTypeOffline}},
		{"garbage in LICENSE_KEY_OFFLINE", "", "abc-123", LicenseKeyConfig{}},
		{"no key", "", "", LicenseKeyConfig{}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := ReadLicenseKeyConfig(tc.key, tc.offlineKey); got != tc.want {
				t.Fatalf("got %+v", got)
			}
		})
	}
}

type fakeEntitlements struct {
	answer  *licenseserver.Entitlements
	asked   []licenseserver.EntitlementOrg
	renewed int
}

func (f *fakeEntitlements) GetEntitlements(_ context.Context, org licenseserver.EntitlementOrg) *licenseserver.Entitlements {
	f.asked = append(f.asked, org)
	return f.answer
}
func (f *fakeEntitlements) RenewInstanceToken() { f.renewed++ }

func newTestService(t *testing.T, isCloud bool, key LicenseKeyConfig, source *fakeEntitlements) *Service {
	t.Helper()
	svc, err := NewService(slog.New(slog.NewTextHandler(io.Discard, nil)), isCloud, key, source)
	if err != nil {
		t.Fatal(err)
	}
	return svc
}

func signOfflineKey(t *testing.T, privateKey *rsa.PrivateKey, license string) string {
	t.Helper()
	digest := sha256.Sum256([]byte(license))
	signature, err := rsa.SignPKCS1v15(rand.Reader, privateKey, crypto.SHA256, digest[:])
	if err != nil {
		t.Fatal(err)
	}
	contents := `{ "license": ` + license + `, "signature": "` + base64.StdEncoding.EncodeToString(signature) + `" }`
	return base64.StdEncoding.EncodeToString([]byte(contents))
}

func TestResolveInstanceEntitlements(t *testing.T) {
	ctx := context.Background()
	privateKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	offlineService := func(license string) *Service {
		key := signOfflineKey(t, privateKey, license)
		source := &fakeEntitlements{}
		svc := newTestService(t, false, ReadLicenseKeyConfig(key, ""), source)
		svc.publicKey = &privateKey.PublicKey
		svc.now = func() time.Time { return time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC) }
		t.Cleanup(func() {
			if len(source.asked) != 0 {
				t.Error("an offline license must never reach the License Server")
			}
		})
		return svc
	}

	t.Run("cloud is the community edition typed cloud, without asking the License Server", func(t *testing.T) {
		source := &fakeEntitlements{}
		got := newTestService(t, true, ReadLicenseKeyConfig("online-key", ""), source).ResolveInstanceEntitlements(ctx)
		if !got.IsCloud() || got.Plan().IsPaid() || len(source.asked) != 0 {
			t.Fatalf("got %v", got.InstanceType())
		}
	})
	t.Run("no license is the community edition", func(t *testing.T) {
		got := newTestService(t, false, LicenseKeyConfig{}, &fakeEntitlements{}).ResolveInstanceEntitlements(ctx)
		if got.InstanceType() != models.InstanceTypeOnPrem || got.Plan().Has(models.FeatureRbac) {
			t.Fatalf("got %v", got.InstanceType())
		}
	})
	t.Run("online license reads the self-hosted entitlements", func(t *testing.T) {
		source := &fakeEntitlements{answer: entitlements(t, `{"slug":"enterprise","features":{"rbac":{"value":true}}}`)}
		got := newTestService(t, false, ReadLicenseKeyConfig("online-key", ""), source).ResolveInstanceEntitlements(ctx)
		if got.InstanceType() != models.InstanceTypeEnterpriseOnPrem || !got.Plan().Has(models.FeatureRbac) ||
			got.Plan().Limit(models.LimitCertificateAuthorities) != nil {
			t.Fatalf("got %v", got.InstanceType())
		}
		if len(source.asked) != 1 || source.asked[0].ID != licenseserver.SelfHostedLicenseOrgID {
			t.Fatalf("asked %+v", source.asked)
		}
	})
	t.Run("online license falls back to community when the License Server is silent", func(t *testing.T) {
		got := newTestService(t, false, ReadLicenseKeyConfig("online-key", ""), &fakeEntitlements{}).ResolveInstanceEntitlements(ctx)
		if got.InstanceType() != models.InstanceTypeOnPrem {
			t.Fatalf("got %v", got.InstanceType())
		}
	})
	t.Run("offline v1 license overlays its snapshot and is marked enterprise offline", func(t *testing.T) {
		got := offlineService(`{"licenseId":"lic-1","terminatesAt":null,"features":{"rbac":true,"pamSlackNotifications":true}}`).ResolveInstanceEntitlements(ctx)
		plan := got.Plan()
		if got.InstanceType() != models.InstanceTypeEnterpriseOnPremOffline || got.LicenseID() != "lic-1" ||
			!plan.Has(models.FeatureRbac) || !plan.IsOffline() || plan.Slug() != "enterprise" ||
			plan.Features()["pamEnterpriseAlerting"] != true {
			t.Fatalf("got %v %v", got.InstanceType(), plan.Features())
		}
	})
	t.Run("offline v2 license projects its entitlements", func(t *testing.T) {
		got := offlineService(`{"licenseId":"lic-2","version":2,"features":{},"entitlements":{"features":{"scim":{"value":true}}}}`).ResolveInstanceEntitlements(ctx)
		if !got.Plan().Has(models.FeatureScim) || got.Plan().Has(models.FeatureRbac) {
			t.Fatal("v2 entitlements not projected")
		}
	})
	t.Run("expired offline license is the community edition", func(t *testing.T) {
		got := offlineService(`{"licenseId":"lic-3","terminatesAt":"2025-06-01T00:00:00.000Z","features":{"rbac":true}}`).ResolveInstanceEntitlements(ctx)
		if got.InstanceType() != models.InstanceTypeOnPrem || got.Plan().Has(models.FeatureRbac) {
			t.Fatalf("got %v", got.InstanceType())
		}
	})
	t.Run("offline license signed by another key is the community edition", func(t *testing.T) {
		svc := offlineService(`{"licenseId":"lic-4","features":{"rbac":true}}`)
		otherKey, err := rsa.GenerateKey(rand.Reader, 2048)
		if err != nil {
			t.Fatal(err)
		}
		svc.publicKey = &otherKey.PublicKey
		if got := svc.ResolveInstanceEntitlements(ctx); got.InstanceType() != models.InstanceTypeOnPrem {
			t.Fatalf("got %v", got.InstanceType())
		}
	})
}

func TestFetchPlanAndRefresh(t *testing.T) {
	ctx := context.Background()
	silent := newTestService(t, true, LicenseKeyConfig{}, &fakeEntitlements{})
	if _, err := silent.FetchPlan(ctx, licenseserver.EntitlementOrg{ID: "org"}); err == nil {
		t.Fatal("FetchPlan must fail when the License Server is silent")
	}
	if silent.FreePlan().IsPaid() {
		t.Fatal("the free plan is not paid")
	}
	if got, err := silent.RefreshInstanceEntitlements(ctx, true); got != nil || err != nil {
		t.Fatalf("no online license: got %v, %v", got, err)
	}

	source := &fakeEntitlements{answer: entitlements(t, `{"slug":"pro","features":{}}`)}
	online := newTestService(t, false, ReadLicenseKeyConfig("online-key", ""), source)
	if got, err := online.RefreshInstanceEntitlements(ctx, true); err != nil || got == nil || source.renewed != 1 {
		t.Fatalf("got %v, %v, renewed %d", got, err, source.renewed)
	}
}

func TestEmbeddedPublicKeyParses(t *testing.T) {
	if _, err := parseLicensePublicKey(licensePublicKeyPEM); err != nil {
		t.Fatal(err)
	}
}
