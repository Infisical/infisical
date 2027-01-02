package models

import (
	"testing"

	"github.com/google/uuid"
)

func oidcAuthWith(s *OIDCSettings) *OIDCAuth {
	return RestoreOIDCAuth(&OIDCAuthRecord{OIDCSettings: *s})
}

func strPtr(v string) *string { return &v }

func TestOIDCAuthClaimsRefusal(t *testing.T) {
	cases := []struct {
		name      string
		settings  OIDCSettings
		claims    map[string]any
		forbidden bool
		reason    string
		message   string
	}{
		{name: "an array aud with an allowed entry", settings: OIDCSettings{BoundAudiences: "infisical"}, claims: map[string]any{"aud": list{"api", "infisical"}}},
		{name: "a missing sub", settings: OIDCSettings{BoundSubject: strPtr("allowed")}, claims: map[string]any{},
			forbidden: true, message: "Access denied: OIDC subject not allowed."},
		{name: "a boolean aud", settings: OIDCSettings{BoundAudiences: "infisical"}, claims: map[string]any{"aud": false},
			reason: "audience_not_allowed", message: "Access denied: OIDC audience not allowed."},
		{name: "a missing aud", settings: OIDCSettings{BoundAudiences: "infisical"}, claims: map[string]any{},
			reason: "audience_not_allowed", message: "Access denied: OIDC audience not allowed."},
		{name: "a nested array claim such as Keycloak roles", settings: OIDCSettings{BoundClaims: map[string]string{"realm_access.roles": "admin"}},
			claims: map[string]any{"realm_access": map[string]any{"roles": list{"user", "admin"}}}},
		{name: "a claim with another value", settings: OIDCSettings{BoundClaims: map[string]string{"repository": "org/*"}},
			claims: map[string]any{"repository": "other/app"}, reason: "claim_not_allowed", message: "Access denied: OIDC claim not allowed."},
		{name: "an absent claim", settings: OIDCSettings{BoundClaims: map[string]string{"repository": "org/*"}},
			claims: map[string]any{}, reason: "missing_claim", message: "Access denied: token has no repository field"},
		{name: "an empty bound subject does not restrict", settings: OIDCSettings{BoundSubject: strPtr("")}, claims: map[string]any{}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			refusal := oidcAuthWith(&tc.settings).ClaimsRefusal(tc.claims)
			if tc.message == "" {
				if refusal != nil {
					t.Fatalf("refused: %+v", refusal)
				}
				return
			}
			if refusal == nil || refusal.Forbidden != tc.forbidden || refusal.ReasonCode != tc.reason || refusal.Message != tc.message {
				t.Fatalf("refusal = %+v", refusal)
			}
		})
	}
}

func TestOIDCAuthMapClaimMetadata(t *testing.T) {
	a := oidcAuthWith(&OIDCSettings{ClaimMetadataMapping: map[string]string{"repo": "repository", "run": "run.id", "admin": "admin"}})
	mapped, refusal := a.MapClaimMetadata(map[string]any{"repository": "org/app", "run": map[string]any{"id": float64(42)}, "admin": true})
	if refusal != nil || mapped["repo"] != "org/app" || mapped["run"] != "42" || mapped["admin"] != "true" {
		t.Fatalf("MapClaimMetadata = %v, %+v", mapped, refusal)
	}
	_, refusal = a.MapClaimMetadata(map[string]any{"repository": "org/app", "admin": true})
	if refusal == nil || refusal.ReasonCode != "missing_metadata_claim" || refusal.Message != "Access denied: token has no run.id field" {
		t.Fatalf("refusal = %+v", refusal)
	}
	if mapped, refusal := oidcAuthWith(&OIDCSettings{}).MapClaimMetadata(map[string]any{}); refusal != nil || len(mapped) != 0 {
		t.Fatalf("without a mapping = %v, %+v", mapped, refusal)
	}
}

func TestOIDCAuthTemplateLink(t *testing.T) {
	templateID := uuid.New()
	linked := oidcAuthWith(&OIDCSettings{TemplateID: &templateID, BoundSubject: strPtr("svc")})
	if err := linked.AssertTemplateBindingAfter(&OIDCChanges{BoundClaims: map[string]string{"a": "b"}}); err != nil {
		t.Fatalf("kept a binding: %v", err)
	}
	if err := linked.AssertTemplateBindingAfter(&OIDCChanges{BoundSubject: strPtr("")}); err == nil || err.Error() != OIDCTemplateBindingRequiredMessage {
		t.Fatalf("clearing the last binding = %v", err)
	}
	if err := linked.AssertTemplateBindingAfter(&OIDCChanges{BoundSubject: strPtr(""), UnlinkTemplate: true}); err != nil {
		t.Fatalf("unlinking: %v", err)
	}
	unbound := oidcAuthWith(&OIDCSettings{})
	if err := unbound.AssertTemplateBindingAfter(&OIDCChanges{}); err != nil {
		t.Fatalf("no template: %v", err)
	}
	if err := unbound.AssertTemplateBindingAfter(&OIDCChanges{LinkTemplateID: &templateID}); err == nil {
		t.Fatal("linked a template onto a config without a binding")
	}

	linked.Update(&OIDCChanges{BoundIssuer: strPtr("https://issuer")}, linked.Policy())
	if rec := linked.Record(); rec.TemplateID == nil || *rec.TemplateID != templateID || rec.BoundIssuer != "https://issuer" || *rec.BoundSubject != "svc" {
		t.Fatalf("after an update that leaves the link out: %+v", rec.OIDCSettings)
	}
	linked.Update(&OIDCChanges{UnlinkTemplate: true}, linked.Policy())
	if linked.TemplateID() != nil {
		t.Fatal("template still linked")
	}
}
