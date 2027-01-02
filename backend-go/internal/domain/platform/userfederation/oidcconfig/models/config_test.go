package models

import (
	"testing"
	"time"

	"github.com/google/uuid"
)

func ptr[T any](v T) *T { return &v }

func used(settings Settings) *Config {
	c := New(uuid.New(), settings, time.Now())
	c.RecordUse(time.Now())
	return c
}

func TestNewAppliesDefaultsAndNormalizesScopes(t *testing.T) {
	c := New(uuid.New(), Settings{ConfigurationType: ConfigurationDiscoveryURL, AdditionalScopes: []string{" groups ", "openid", "groups", ""}}, time.Now())
	rec := c.Record()
	if rec.JwtSignatureAlgorithm != "RS256" || rec.MfaClaimName != "amr" || rec.GroupsClaimName != "groups" {
		t.Fatalf("defaults: %+v", rec)
	}
	if c.Scope() != "profile email openid groups" {
		t.Fatalf("scope = %q", c.Scope())
	}
	if New(uuid.New(), Settings{AdditionalScopes: []string{"email"}}, time.Now()).Record().AdditionalScopes != nil {
		t.Fatal("only base scopes should store none")
	}
}

func TestAllowsEmail(t *testing.T) {
	c := New(uuid.New(), Settings{AllowedEmailDomains: ptr("@Example.com, *.corp.io")}, time.Now())
	for email, want := range map[string]bool{
		"a@example.com": true, "a@EXAMPLE.com": true, "a@corp.io": true, "a@eu.corp.io": true,
		"a@corp.io.evil": false, "a@other.com": false, "no-at": false, "a@b@example.com": false,
	} {
		if got := c.AllowsEmail(email); got != want {
			t.Errorf("AllowsEmail(%q) = %v, want %v", email, got, want)
		}
	}
	if !New(uuid.New(), Settings{}, time.Now()).AllowsEmail("anyone@anywhere.dev") {
		t.Fatal("no allowed domains should allow any email")
	}
}

func TestReconfigure(t *testing.T) {
	base := Settings{
		ConfigurationType: ConfigurationDiscoveryURL, DiscoveryURL: ptr("https://idp.example.com"), IsActive: true,
		AllowedEmailDomains: ptr("a.com, b.com"), AdditionalScopes: []string{"groups", "offline_access"},
	}

	unchanged := map[string]Patch{
		"claims and group management": {MfaClaimName: ptr("acr"), GroupsClaimName: ptr("roles"), ManageGroupMemberships: ptr(true), MfaAmrValues: NullableStrings{Set: true, Value: []string{"mfa"}}},
		"the same values":             {DiscoveryURL: ptr("https://idp.example.com"), IsActive: ptr(true), JwtSignatureAlgorithm: ptr("RS256")},
		"domains in another order":    {AllowedEmailDomains: ptr("@B.com,a.com")},
		"scopes in another order":     {AdditionalScopes: NullableStrings{Set: true, Value: []string{"offline_access", "groups", "openid"}}},
		"an empty string for a null":  {Issuer: ptr("")},
	}
	for name, patch := range unchanged {
		t.Run(name+" keeps the last use", func(t *testing.T) {
			c := used(base)
			if change := c.Reconfigure(patch, false); change.ConnectionChanged || !c.HasBeenUsed() || c.IsLastUsedReset() {
				t.Fatalf("got %+v", change)
			}
		})
	}

	changed := map[string]Patch{
		"the discovery URL":        {DiscoveryURL: ptr("https://other.example.com")},
		"the configuration type":   {ConfigurationType: ptr(ConfigurationCustom)},
		"the signature algorithm":  {JwtSignatureAlgorithm: ptr("RS512")},
		"the allowed domains":      {AllowedEmailDomains: ptr("a.com")},
		"the scopes":               {AdditionalScopes: NullableStrings{Set: true}},
		"turning it off":           {IsActive: ptr(false)},
		"an empty issuer for none": {Issuer: ptr("")},
	}
	for name, patch := range changed {
		t.Run(name+" clears the last use and turns enforcement off", func(t *testing.T) {
			c := used(base)
			if change := c.Reconfigure(patch, false); !change.EnforcementMustBeDisabled || c.HasBeenUsed() || !c.IsLastUsedReset() {
				t.Fatalf("got %+v", change)
			}
		})
	}

	t.Run("a changed secret on an inactive config changes the connection only", func(t *testing.T) {
		inactive := base
		inactive.IsActive = false
		c := used(inactive)
		change := c.Reconfigure(Patch{EncryptedOidcClientSecret: []byte("new")}, true)
		if !change.ConnectionChanged || change.EnforcementMustBeDisabled || string(c.Record().EncryptedOidcClientSecret) != "new" {
			t.Fatalf("got %+v", change)
		}
	})

	t.Run("group memberships are managed only while active", func(t *testing.T) {
		c := used(base)
		c.Reconfigure(Patch{ManageGroupMemberships: ptr(true)}, false)
		if !c.ManagesGroupMemberships() {
			t.Fatal("active config should manage memberships")
		}
		c.Reconfigure(Patch{IsActive: ptr(false)}, false)
		if c.ManagesGroupMemberships() || c.SendsVerificationCodes(false) {
			t.Fatal("inactive config manages nothing and sends no codes")
		}
	})
}
