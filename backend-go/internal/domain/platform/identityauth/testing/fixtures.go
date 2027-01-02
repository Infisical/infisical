package identityauthtest

import (
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/identityauth/models"
	mi "github.com/infisical/api/internal/domain/platform/machineidentities/models"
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
	New: func(t *testing.T, identityID uuid.UUID) *models.AWSAuth {
		return must[models.AWSAuth](t)(models.NewAWSAuth(identityID, NewPolicy(t), models.AWSSettings{
			STSEndpoint: "https://sts.amazonaws.com/", AllowedAccountIDs: "123456789012",
		}, time.Now()))
	},
	Change: func(t *testing.T, a *models.AWSAuth) {
		mustNot(t, a.Update(models.AWSChanges{AllowedPrincipalARNs: ptr("arn:aws:iam::123456789012:role/app")}, ChangedPolicy(t, a.Policy())))
	},
	Settings: func(a *models.AWSAuth) any {
		rec := a.Record()
		rec.AuthMethodRecord = mi.AuthMethodRecord{}
		return rec
	},
	Base: func(a *models.AWSAuth) mi.AuthMethodRecord { return a.Record().AuthMethodRecord },
}

var GCPFixture = Fixture[models.GCPAuth]{
	New: func(t *testing.T, identityID uuid.UUID) *models.GCPAuth {
		return must[models.GCPAuth](t)(models.NewGCPAuth(identityID, NewPolicy(t), models.GCPSettings{
			Type: models.GCPAuthTypeGCE, AllowedServiceAccounts: ptr("app@demo.iam.gserviceaccount.com"), AllowedProjects: ptr(""),
		}, time.Now()))
	},
	Change: func(t *testing.T, a *models.GCPAuth) {
		mustNot(t, a.Update(models.GCPChanges{AllowedZones: ptr("us-central1-a")}, ChangedPolicy(t, a.Policy())))
	},
	Settings: func(a *models.GCPAuth) any { return a.Record().GCPSettings },
	Base:     func(a *models.GCPAuth) mi.AuthMethodRecord { return a.Record().AuthMethodRecord },
}

var AzureFixture = Fixture[models.AzureAuth]{
	New: func(t *testing.T, identityID uuid.UUID) *models.AzureAuth {
		return models.NewAzureAuth(identityID, NewPolicy(t), models.AzureSettings{
			TenantID: "tenant-1", Resource: "https://management.azure.com/",
		}, time.Now())
	},
	Change: func(t *testing.T, a *models.AzureAuth) {
		a.Update(models.AzureChanges{AllowedServicePrincipalIDs: ptr("principal-1, principal-2")}, ChangedPolicy(t, a.Policy()))
	},
	Settings: func(a *models.AzureAuth) any { return a.Record().AzureSettings },
	Base:     func(a *models.AzureAuth) mi.AuthMethodRecord { return a.Record().AuthMethodRecord },
}

var AliCloudFixture = Fixture[models.AliCloudAuth]{
	New: func(t *testing.T, identityID uuid.UUID) *models.AliCloudAuth {
		return models.NewAliCloudAuth(identityID, NewPolicy(t), "acs:ram::1234567890123456:role/app", time.Now())
	},
	Change: func(t *testing.T, a *models.AliCloudAuth) {
		a.Update("acs:ram::1234567890123456:role/app, acs:ram::1234567890123456:user/dev", ChangedPolicy(t, a.Policy()))
	},
	Settings: func(a *models.AliCloudAuth) any {
		rec := a.Record()
		return [2]string{rec.Type, rec.AllowedARNs}
	},
	Base: func(a *models.AliCloudAuth) mi.AuthMethodRecord { return a.Record().AuthMethodRecord },
}

var OCIFixture = Fixture[models.OCIAuth]{
	New: func(t *testing.T, identityID uuid.UUID) *models.OCIAuth {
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
	Base: func(a *models.OCIAuth) mi.AuthMethodRecord { return a.Record().AuthMethodRecord },
}

var JWTFixture = Fixture[models.JWTAuth]{
	New: func(t *testing.T, identityID uuid.UUID) *models.JWTAuth {
		return models.NewJWTAuth(identityID, NewPolicy(t), models.JWTSettings{
			ConfigurationType: string(models.JWTConfigurationJWKS), JWKSURL: "https://issuer.example.com/jwks",
			EncryptedJWKSCACert: []byte("ca"), EncryptedPublicKeys: []byte("keys"),
			BoundIssuer: "https://issuer.example.com", BoundClaims: map[string]string{"repo": "org/*"},
		}, time.Now())
	},
	Change: func(t *testing.T, a *models.JWTAuth) {
		a.Update(models.JWTChanges{
			BoundSubject: ptr("system:serviceaccount:*"), BoundClaims: map[string]string{"ref": "main"}, EncryptedPublicKeys: []byte("rotated"),
		}, ChangedPolicy(t, a.Policy()))
	},
	Settings: func(a *models.JWTAuth) any { return a.Record().JWTSettings },
	Base:     func(a *models.JWTAuth) mi.AuthMethodRecord { return a.Record().AuthMethodRecord },
}

// OIDCFixture starts without a subject or claim mapping, so the nullable columns are covered.
var OIDCFixture = Fixture[models.OIDCAuth]{
	New: func(t *testing.T, identityID uuid.UUID) *models.OIDCAuth {
		return models.NewOIDCAuth(identityID, NewPolicy(t), models.OIDCSettings{
			DiscoveryURL: "https://token.actions.githubusercontent.com", EncryptedCACertificate: []byte("ca"),
			BoundIssuer: "https://token.actions.githubusercontent.com", BoundAudiences: "infisical",
			BoundClaims: map[string]string{"repository": "org/*"},
		}, time.Now())
	},
	Change: func(t *testing.T, a *models.OIDCAuth) {
		a.Update(models.OIDCChanges{
			BoundSubject: ptr("repo:org/app:*"), ClaimMetadataMapping: map[string]string{"repo": "repository"},
			EncryptedCACertificate: []byte("rotated"),
		}, ChangedPolicy(t, a.Policy()))
	},
	Settings: func(a *models.OIDCAuth) any { return a.Record().OIDCSettings },
	Base:     func(a *models.OIDCAuth) mi.AuthMethodRecord { return a.Record().AuthMethodRecord },
}

// KubernetesFixture starts without a reviewer JWT, CA certificate or gateway, so the nullable
// columns are covered. Gateways are foreign keys to tables the contract does not seed.
var KubernetesFixture = Fixture[models.KubernetesAuth]{
	New: func(t *testing.T, identityID uuid.UUID) *models.KubernetesAuth {
		return models.NewKubernetesAuth(identityID, NewPolicy(t), models.KubernetesSettings{
			KubernetesHost: ptr("https://kubernetes.example.com:6443"), TokenReviewMode: string(models.KubernetesReviewAPI),
			AllowedNamespaces: "default, prod-*", AllowedNames: "app",
		}, time.Now())
	},
	Change: func(t *testing.T, a *models.KubernetesAuth) {
		a.Update(models.KubernetesChanges{
			SetKubernetesHost: true, AllowedAudience: ptr("infisical"), VerifyTLSCertificate: ptr(true),
			ReviewerJWT: &models.KubernetesReviewerJWTChange{Encrypted: []byte("reviewer")},
			CACert:      &models.KubernetesCACertChange{Encrypted: []byte("ca")},
		}, ChangedPolicy(t, a.Policy()))
	},
	Settings: func(a *models.KubernetesAuth) any { return a.Record().KubernetesSettings },
	Base:     func(a *models.KubernetesAuth) mi.AuthMethodRecord { return a.Record().AuthMethodRecord },
}

// TLSCertFixture starts without allow lists, so the nullable columns are covered.
var TLSCertFixture = Fixture[models.TLSCertAuth]{
	New: func(t *testing.T, identityID uuid.UUID) *models.TLSCertAuth {
		return models.NewTLSCertAuth(identityID, NewPolicy(t), models.TLSCertSettings{EncryptedCACertificate: []byte("ca")}, time.Now())
	},
	Change: func(t *testing.T, a *models.TLSCertAuth) {
		names, on := "web,worker", true
		a.Update(models.TLSCertChanges{
			EncryptedCACertificate: []byte("next-ca"), AllowedCommonNames: &names,
			AllowedSubjectAltNames: []string{"DNS:web.example.com", "URI:spiffe://example.com/web"},
			VerifyChain:            &on, BindTokenToCertificate: &on,
		}, ChangedPolicy(t, a.Policy()))
	},
	Settings: func(a *models.TLSCertAuth) any { return a.Record().TLSCertSettings },
	Base:     func(a *models.TLSCertAuth) mi.AuthMethodRecord { return a.Record().AuthMethodRecord },
}

// LDAPFixture starts without a CA certificate or allowed fields, so the nullable columns are covered.
var LDAPFixture = Fixture[models.LDAPAuth]{
	New: func(t *testing.T, identityID uuid.UUID) *models.LDAPAuth {
		return models.NewLDAPAuth(identityID, NewPolicy(t), models.LDAPSettings{
			URL: "ldaps://ldap.example.com", SearchBase: "dc=example,dc=com", SearchFilter: "(uid={{username}})",
			EncryptedBindDN: []byte("bind-dn"), EncryptedBindPass: []byte("bind-pass"),
			Lockout: mi.LockoutRecord{Enabled: true, Threshold: 3, DurationSeconds: 300, CounterResetSeconds: 30},
		}, time.Now())
	},
	Change: func(t *testing.T, a *models.LDAPAuth) {
		url, threshold := "ldaps://other.example.com", 5
		a.Update(models.LDAPChanges{
			URL: &url, EncryptedCACertificate: []byte("ca"), LockoutThreshold: &threshold,
			AllowedFields: []models.LDAPAllowedField{{Key: "memberOf", Value: "admins,devs"}},
		}, ChangedPolicy(t, a.Policy()))
	},
	Settings: func(a *models.LDAPAuth) any { return a.Record().LDAPSettings },
	Base:     func(a *models.LDAPAuth) mi.AuthMethodRecord { return a.Record().AuthMethodRecord },
}
