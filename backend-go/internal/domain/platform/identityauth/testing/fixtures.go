package identityauthtest

import (
	"testing"
	"time"

	"github.com/infisical/api/internal/domain/platform/identityauth/models"
	"github.com/infisical/api/internal/domain/platform/identityauth/store"
	mi "github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func must[Model any](t *testing.T) func(*Model, error) *Model {
	return func(auth *Model, err error) *Model {
		t.Helper()
		if err != nil {
			t.Fatalf("new config: %v", err)
		}
		return auth
	}
}

func mustNot(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatalf("change config: %v", err)
	}
}

var AWSFixture = Fixture[models.AWSAuth]{
	New: func(t *testing.T, identityID string) *models.AWSAuth {
		return must[models.AWSAuth](t)(models.NewAWSAuth(identityID, NewPolicy(t), models.AWSSettings{
			STSEndpoint: "https://sts.amazonaws.com/", AllowedAccountIDs: "123456789012",
		}, time.Now()))
	},
	Change: func(t *testing.T, a *models.AWSAuth) {
		mustNot(t, a.Update(models.AWSChanges{AllowedPrincipalARNs: ptr("arn:aws:iam::123456789012:role/app")}, ChangedPolicy(t, a.Policy())))
	},
	Settings: func(a *models.AWSAuth) any {
		rec := a.Record()
		rec.AuthMethodConfigRecord = mi.AuthMethodConfigRecord{}
		return rec
	},
	Base: func(a *models.AWSAuth) mi.AuthMethodConfigRecord { return a.Record().AuthMethodConfigRecord },
}

var GCPFixture = Fixture[models.GCPAuth]{
	New: func(t *testing.T, identityID string) *models.GCPAuth {
		return must[models.GCPAuth](t)(models.NewGCPAuth(identityID, NewPolicy(t), models.GCPSettings{
			Type: models.GCPAuthTypeGCE, AllowedServiceAccounts: ptr("app@demo.iam.gserviceaccount.com"), AllowedProjects: ptr(""),
		}, time.Now()))
	},
	Change: func(t *testing.T, a *models.GCPAuth) {
		mustNot(t, a.Update(models.GCPChanges{AllowedZones: ptr("us-central1-a")}, ChangedPolicy(t, a.Policy())))
	},
	Settings: func(a *models.GCPAuth) any { return a.Record().GCPSettings },
	Base:     func(a *models.GCPAuth) mi.AuthMethodConfigRecord { return a.Record().AuthMethodConfigRecord },
}

var AzureFixture = Fixture[models.AzureAuth]{
	New: func(t *testing.T, identityID string) *models.AzureAuth {
		return models.NewAzureAuth(identityID, NewPolicy(t), models.AzureSettings{
			TenantID: "tenant-1", Resource: "https://management.azure.com/",
		}, time.Now())
	},
	Change: func(t *testing.T, a *models.AzureAuth) {
		a.Update(models.AzureChanges{AllowedServicePrincipalIDs: ptr("principal-1, principal-2")}, ChangedPolicy(t, a.Policy()))
	},
	Settings: func(a *models.AzureAuth) any { return a.Record().AzureSettings },
	Base:     func(a *models.AzureAuth) mi.AuthMethodConfigRecord { return a.Record().AuthMethodConfigRecord },
}

var AliCloudFixture = Fixture[models.AliCloudAuth]{
	New: func(t *testing.T, identityID string) *models.AliCloudAuth {
		return models.NewAliCloudAuth(identityID, NewPolicy(t), "acs:ram::1234567890123456:role/app", time.Now())
	},
	Change: func(t *testing.T, a *models.AliCloudAuth) {
		a.Update("acs:ram::1234567890123456:role/app, acs:ram::1234567890123456:user/dev", ChangedPolicy(t, a.Policy()))
	},
	Settings: func(a *models.AliCloudAuth) any {
		rec := a.Record()
		return [2]string{rec.Type, rec.AllowedARNs}
	},
	Base: func(a *models.AliCloudAuth) mi.AuthMethodConfigRecord { return a.Record().AuthMethodConfigRecord },
}

var OCIFixture = Fixture[models.OCIAuth]{
	New: func(t *testing.T, identityID string) *models.OCIAuth {
		usernames := "alice, bob"
		return models.NewOCIAuth(identityID, NewPolicy(t), models.OCISettings{TenancyOCID: "ocid1.tenancy.oc1..aaaa", AllowedUsernames: &usernames}, time.Now())
	},
	Change: func(t *testing.T, a *models.OCIAuth) {
		a.Update(models.OCISettings{TenancyOCID: "ocid1.tenancy.oc1..bbbb"}, ChangedPolicy(t, a.Policy()))
	},
	Settings: func(a *models.OCIAuth) any {
		rec := a.Record()
		usernames := "<nil>"
		if rec.AllowedUsernames != nil {
			usernames = *rec.AllowedUsernames
		}
		return [3]string{rec.Type, rec.TenancyOCID, usernames}
	},
	Base: func(a *models.OCIAuth) mi.AuthMethodConfigRecord { return a.Record().AuthMethodConfigRecord },
}

var JWTFixture = Fixture[models.JWTAuth]{
	New: func(t *testing.T, identityID string) *models.JWTAuth {
		return models.NewJWTAuth(identityID, NewPolicy(t), &models.JWTSettings{
			ConfigurationType: string(models.JWTConfigurationJWKS), JWKSURL: "https://issuer.example.com/jwks",
			EncryptedJWKSCACert: []byte("ca"), EncryptedPublicKeys: []byte("keys"),
			BoundIssuer: "https://issuer.example.com", BoundClaims: map[string]string{"repo": "org/*"},
		}, time.Now())
	},
	Change: func(t *testing.T, a *models.JWTAuth) {
		a.Update(&models.JWTChanges{
			BoundSubject: ptr("system:serviceaccount:*"), BoundClaims: map[string]string{"ref": "main"}, EncryptedPublicKeys: []byte("rotated"),
		}, ChangedPolicy(t, a.Policy()))
	},
	Settings: func(a *models.JWTAuth) any { return a.Record().JWTSettings },
	Base:     func(a *models.JWTAuth) mi.AuthMethodConfigRecord { return a.Record().AuthMethodConfigRecord },
}

// OIDCFixture starts without a subject or claim mapping, so the nullable columns are covered.
var OIDCFixture = Fixture[models.OIDCAuth]{
	New: func(t *testing.T, identityID string) *models.OIDCAuth {
		return models.NewOIDCAuth(identityID, NewPolicy(t), &models.OIDCSettings{
			DiscoveryURL: "https://token.actions.githubusercontent.com", EncryptedCACertificate: []byte("ca"),
			BoundIssuer: "https://token.actions.githubusercontent.com", BoundAudiences: "infisical",
			BoundClaims: map[string]string{"repository": "org/*"},
		}, time.Now())
	},
	Change: func(t *testing.T, a *models.OIDCAuth) {
		a.Update(&models.OIDCChanges{
			BoundSubject: ptr("repo:org/app:*"), ClaimMetadataMapping: map[string]string{"repo": "repository"},
			EncryptedCACertificate: []byte("rotated"),
		}, ChangedPolicy(t, a.Policy()))
	},
	Settings: func(a *models.OIDCAuth) any { return a.Record().OIDCSettings },
	Base:     func(a *models.OIDCAuth) mi.AuthMethodConfigRecord { return a.Record().AuthMethodConfigRecord },
}

// KubernetesFixture starts without a reviewer JWT, CA certificate or gateway, so the nullable
// columns are covered. Gateways are foreign keys to tables the contract does not seed.
var KubernetesFixture = Fixture[models.KubernetesAuth]{
	New: func(t *testing.T, identityID string) *models.KubernetesAuth {
		return models.NewKubernetesAuth(identityID, NewPolicy(t), &models.KubernetesSettings{
			KubernetesHost: ptr("https://kubernetes.example.com:6443"), TokenReviewMode: string(models.KubernetesReviewAPI),
			AllowedNamespaces: "default, prod-*", AllowedNames: "app",
		}, time.Now())
	},
	Change: func(t *testing.T, a *models.KubernetesAuth) {
		a.Update(&models.KubernetesChanges{
			SetKubernetesHost: true, AllowedAudience: ptr("infisical"), VerifyTLSCertificate: ptr(true),
			ReviewerJWT: &models.KubernetesReviewerJWTChange{Encrypted: []byte("reviewer")},
			CACert:      &models.KubernetesCACertChange{Encrypted: []byte("ca")},
		}, ChangedPolicy(t, a.Policy()))
	},
	Settings: func(a *models.KubernetesAuth) any { return a.Record().KubernetesSettings },
	Base:     func(a *models.KubernetesAuth) mi.AuthMethodConfigRecord { return a.Record().AuthMethodConfigRecord },
}

// TLSCertFixture starts without allow lists, so the nullable columns are covered.
var TLSCertFixture = Fixture[models.TLSCertAuth]{
	New: func(t *testing.T, identityID string) *models.TLSCertAuth {
		return models.NewTLSCertAuth(identityID, NewPolicy(t), models.TLSCertSettings{EncryptedCACertificate: []byte("ca")}, time.Now())
	},
	Change: func(t *testing.T, a *models.TLSCertAuth) {
		names, on := "web,worker", true
		a.Update(&models.TLSCertChanges{
			EncryptedCACertificate: []byte("next-ca"), AllowedCommonNames: &names,
			AllowedSubjectAltNames: []string{"DNS:web.example.com", "URI:spiffe://example.com/web"},
			VerifyChain:            &on, BindTokenToCertificate: &on,
		}, ChangedPolicy(t, a.Policy()))
	},
	Settings: func(a *models.TLSCertAuth) any { return a.Record().TLSCertSettings },
	Base:     func(a *models.TLSCertAuth) mi.AuthMethodConfigRecord { return a.Record().AuthMethodConfigRecord },
}

// SPIFFEFixture starts as a static bundle and changes to a remote one, so both profiles' columns are covered.
var SPIFFEFixture = Fixture[models.SPIFFEAuth]{
	New: func(t *testing.T, identityID string) *models.SPIFFEAuth {
		return models.NewSPIFFEAuth(identityID, NewPolicy(t), &models.SPIFFESettings{
			TrustDomain: "example.org", AllowedSPIFFEIDs: "spiffe://example.org/**", AllowedAudiences: "infisical",
			ConfigurationType: models.SPIFFEProfileStatic, EncryptedCABundleJWKS: []byte("bundle"),
			BundleRefreshHintSeconds: models.DefaultSPIFFEBundleRefreshHintSeconds,
		}, time.Now())
	},
	Change: func(t *testing.T, a *models.SPIFFEAuth) {
		domain, endpoint, hint := "prod.example.org", "https://spire.example.org/bundle", 60
		a.Update(models.SPIFFEChanges{TrustDomain: &domain, TrustBundle: &models.SPIFFETrustBundleChange{
			ConfigurationType: models.SPIFFEProfileHTTPSWebBundle, BundleEndpointURL: &endpoint,
			EncryptedBundleEndpointCACert: []byte("ca"), BundleRefreshHintSeconds: &hint,
		}}, ChangedPolicy(t, a.Policy()))
	},
	Settings: func(a *models.SPIFFEAuth) any { return a.Record().SPIFFESettings },
	Base:     func(a *models.SPIFFEAuth) mi.AuthMethodConfigRecord { return a.Record().AuthMethodConfigRecord },
}

// RunSPIFFECachedBundleContract is the one write only the SPIFFE store has.
func RunSPIFFECachedBundleContract(t *testing.T, s store.SPIFFEStore, newIdentity func(t *testing.T) string) {
	ctx := t.Context()
	read, err := s.Insert(ctx, SPIFFEFixture.New(t, newIdentity(t)))
	if err != nil {
		t.Fatalf("Insert: %v", err)
	}
	refreshedAt := time.Now().UTC().Truncate(time.Millisecond)
	if err := s.UpdateCachedBundle(ctx, read.ID(), []byte("fetched"), refreshedAt); err != nil {
		t.Fatalf("UpdateCachedBundle: %v", err)
	}
	stored, err := s.FindByIdentityID(ctx, read.IdentityID(), pgtx.Primary)
	if err != nil || stored == nil {
		t.Fatalf("FindByIdentityID: %v, %v", stored, err)
	}
	rec := stored.Record()
	if string(rec.EncryptedCachedBundleJWKS) != "fetched" || rec.CachedBundleLastRefreshedAt == nil || !rec.CachedBundleLastRefreshedAt.Equal(refreshedAt) {
		t.Fatalf("cached bundle = %q at %v", rec.EncryptedCachedBundleJWKS, rec.CachedBundleLastRefreshedAt)
	}
	if string(rec.EncryptedCABundleJWKS) != "bundle" || rec.TrustDomain != "example.org" {
		t.Fatalf("the config changed: %+v", rec.SPIFFESettings)
	}
	// An edit that read the config before the bundle was cached is refused rather than undoing it.
	SPIFFEFixture.Change(t, read)
	if _, err := s.Update(ctx, read); err == nil {
		t.Fatal("an edit over the version before the cached bundle was saved")
	}
}

// LDAPFixture starts without a CA certificate or allowed fields, so the nullable columns are covered.
var LDAPFixture = Fixture[models.LDAPAuth]{
	New: func(t *testing.T, identityID string) *models.LDAPAuth {
		return models.NewLDAPAuth(identityID, NewPolicy(t), &models.LDAPSettings{
			URL: "ldaps://ldap.example.com", SearchBase: "dc=example,dc=com", SearchFilter: "(uid={{username}})",
			EncryptedBindDN: []byte("bind-dn"), EncryptedBindPass: []byte("bind-pass"),
			Lockout: mi.LockoutPolicyRecord{Enabled: true, Threshold: 3, DurationSeconds: 300, CounterResetSeconds: 30},
		}, time.Now())
	},
	Change: func(t *testing.T, a *models.LDAPAuth) {
		url, threshold := "ldaps://other.example.com", 5
		a.Update(&models.LDAPChanges{
			URL: &url, EncryptedCACertificate: []byte("ca"), LockoutThreshold: &threshold,
			AllowedFields: []models.LDAPAllowedField{{Key: "memberOf", Value: "admins,devs"}},
		}, ChangedPolicy(t, a.Policy()))
	},
	Settings: func(a *models.LDAPAuth) any { return a.Record().LDAPSettings },
	Base:     func(a *models.LDAPAuth) mi.AuthMethodConfigRecord { return a.Record().AuthMethodConfigRecord },
}
