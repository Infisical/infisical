package service_test

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"

	eventmodels "github.com/infisical/api/internal/domain/platform/events/models"
	"github.com/infisical/api/internal/domain/platform/identityauth/models"
	"github.com/infisical/api/internal/domain/platform/identityauth/service"
	identityauthtest "github.com/infisical/api/internal/domain/platform/identityauth/testing"
	mi "github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// world is the fakes one service test runs against.
type world struct {
	svc           *service.Service
	aws           *identityauthtest.FakeStore[models.AWSAuth]
	gcp           *identityauthtest.FakeStore[models.GCPAuth]
	azure         *identityauthtest.FakeStore[models.AzureAuth]
	aliCloud      *identityauthtest.FakeStore[models.AliCloudAuth]
	oci           *identityauthtest.FakeStore[models.OCIAuth]
	jwt           *identityauthtest.FakeStore[models.JWTAuth]
	jwtClaims     map[string]any
	jwtErr        error
	oidc          *identityauthtest.FakeStore[models.OIDCAuth]
	kubernetes    *identityauthtest.FakeStore[models.KubernetesAuth]
	ldap          *identityauthtest.FakeStore[models.LDAPAuth]
	tlsCert       *identityauthtest.FakeStore[models.TLSCertAuth]
	spiffe        *identityauthtest.FakeSPIFFEStore
	spiffeBundles *spiffeBundles
	directory     *ldapDirectory
	lockouts      *lockouts
	oidcVerified  service.OIDCVerifyInput
	oidcTemplate  *service.OIDCTemplateFields
	templateLocks *identityauthtest.FakeTemplateLocks
	// templateRace runs right after a template is read, standing in for a concurrent request.
	templateRace      func(templateID uuid.UUID)
	oidcTemplateLoads int

	k8sCalls     []string
	k8sProbeErr  error
	k8sReview    *service.KubernetesReview
	k8sReviewErr error
	k8sReviewed  service.KubernetesReviewRequest
	k8sRoute     service.KubernetesGatewayRoute
	k8sHealthy   uuid.UUID
	k8sTemplate  *service.KubernetesTemplate
	verified     *service.VerifiedLogin
	actor        *auth.Identity
	identity     *mi.Identity

	// What the fakes answer.
	inOrg          bool
	denyAccess     error
	denyManage     error
	instanceAdmin  bool
	ipAllowlisting bool
	ldapPlan       bool
	caller         models.AWSCaller
	stsErr         error
	gcpCaller      models.GCPCaller
	gcpErr         error
	azureCaller    models.AzureCaller
	azureErr       error
	aliCloudCaller models.AliCloudCaller
	aliCloudErr    error
	aliCloudSigned service.AliCloudSignedRequest
	ociCaller      models.OCICaller
	ociErr         error
	ociCalls       int
	loginIdentity  bool

	// What the service did.
	events         []eventmodels.Input
	deletedTokens  []auth.IdentityAuthMethod
	revocations    []auth.IdentityAuthMethod
	versionBumps   int
	ipInvalidation int
	checks         []service.AuthAccessCheck
}

func (w *world) FindOrgMemberIdentity(ctx context.Context, identityID, _ string) (*service.ManagedIdentity, error) {
	if !w.inOrg || identityID != w.identity.ID() {
		return nil, nil //nolint:nilnil // see service.IdentityDirectory
	}
	found := &service.ManagedIdentity{Identity: w.identity}
	if attached, _ := w.aws.FindByIdentityID(ctx, identityID, pgtx.Primary); attached != nil {
		found.AuthMethods = append(found.AuthMethods, auth.IdentityAuthMethodAWS)
	}
	if attached, _ := w.gcp.FindByIdentityID(ctx, identityID, pgtx.Primary); attached != nil {
		found.AuthMethods = append(found.AuthMethods, auth.IdentityAuthMethodGCP)
	}
	if attached, _ := w.azure.FindByIdentityID(ctx, identityID, pgtx.Primary); attached != nil {
		found.AuthMethods = append(found.AuthMethods, auth.IdentityAuthMethodAzure)
	}
	if attached, _ := w.aliCloud.FindByIdentityID(ctx, identityID, pgtx.Primary); attached != nil {
		found.AuthMethods = append(found.AuthMethods, auth.IdentityAuthMethodAliCloud)
	}
	if attached, _ := w.oci.FindByIdentityID(ctx, identityID, pgtx.Primary); attached != nil {
		found.AuthMethods = append(found.AuthMethods, auth.IdentityAuthMethodOCI)
	}
	if attached, _ := w.jwt.FindByIdentityID(ctx, identityID, pgtx.Primary); attached != nil {
		found.AuthMethods = append(found.AuthMethods, auth.IdentityAuthMethodJWT)
	}
	if attached, _ := w.oidc.FindByIdentityID(ctx, identityID, pgtx.Primary); attached != nil {
		found.AuthMethods = append(found.AuthMethods, auth.IdentityAuthMethodOIDC)
	}
	if attached, _ := w.kubernetes.FindByIdentityID(ctx, identityID, pgtx.Primary); attached != nil {
		found.AuthMethods = append(found.AuthMethods, auth.IdentityAuthMethodKubernetes)
	}
	if attached, _ := w.tlsCert.FindByIdentityID(ctx, identityID, pgtx.Primary); attached != nil {
		found.AuthMethods = append(found.AuthMethods, auth.IdentityAuthMethodTLSCert)
	}
	if attached, _ := w.spiffe.FindByIdentityID(ctx, identityID, pgtx.Primary); attached != nil {
		found.AuthMethods = append(found.AuthMethods, auth.IdentityAuthMethodSPIFFE)
	}
	if attached, _ := w.ldap.FindByIdentityID(ctx, identityID, pgtx.Primary); attached != nil {
		found.AuthMethods = append(found.AuthMethods, auth.IdentityAuthMethodLDAP)
	}
	return found, nil
}

func (w *world) AssertManage(_ context.Context, _ *auth.Identity, check service.AuthAccessCheck) error {
	w.checks = append(w.checks, check)
	return w.denyManage
}

func (w *world) AssertAccess(_ context.Context, _ *auth.Identity, check service.AuthAccessCheck) error {
	w.checks = append(w.checks, check)
	return w.denyAccess
}

func (w *world) IsInstanceAdminIdentity(context.Context, string) (bool, error) {
	return w.instanceAdmin, nil
}

func (w *world) AllowsIPAllowlisting(context.Context, string) (bool, error) {
	return w.ipAllowlisting, nil
}

func (w *world) AllowsLDAP(context.Context, string) (bool, error) { return w.ldapPlan, nil }

func (w *world) FindIdentityOrg(_ context.Context, identityID string) (orgID string, found bool, err error) {
	if identityID != w.identity.ID() {
		return "", false, nil
	}
	return w.identity.OrgID(), true, nil
}

func (w *world) EmitIn(_ context.Context, _ *pgtx.Tx, events []eventmodels.Input) error {
	w.events = append(w.events, events...)
	return nil
}

func (w *world) DeleteForAuthMethod(_ context.Context, _ string, method auth.IdentityAuthMethod) error {
	w.deletedTokens = append(w.deletedTokens, method)
	return nil
}

func (w *world) InsertAuthMethodRevocation(_ context.Context, _ string, method auth.IdentityAuthMethod) error {
	w.revocations = append(w.revocations, method)
	return nil
}

func (w *world) BumpRevocationVersion(context.Context, string) error {
	w.versionBumps++
	return nil
}

func (w *world) InvalidateTrustedIPs(context.Context, string, auth.IdentityAuthMethod) error {
	w.ipInvalidation++
	return nil
}

func (w *world) GetCallerIdentity(context.Context, service.SignedSTSRequest) (models.AWSCaller, error) {
	return w.caller, w.stsErr
}

func (w *world) VerifyToken(context.Context, models.GCPAuthType, string, string) (models.GCPCaller, error) {
	return w.gcpCaller, w.gcpErr
}

// azureVerifier is its own type because GCP's verifier already takes the world's VerifyToken.
type azureVerifier struct{ w *world }

func (v azureVerifier) VerifyToken(context.Context, string, string, string) (models.AzureCaller, error) {
	return v.w.azureCaller, v.w.azureErr
}

func (w *world) snapshot() func() {
	restores := []func(){w.aws.Snapshot(), w.gcp.Snapshot(), w.azure.Snapshot(), w.aliCloud.Snapshot(), w.oci.Snapshot(), w.jwt.Snapshot(), w.oidc.Snapshot(), w.tlsCert.Snapshot(), w.spiffe.Snapshot(), w.kubernetes.Snapshot(), w.ldap.Snapshot()}
	return func() {
		for _, restore := range restores {
			restore()
		}
	}
}

// Login is the pipeline's contract: an unknown identity is refused before the credential is
// verified, and a verified login is issued a token.
func (w *world) Login(ctx context.Context, in *service.LoginInput) (*service.IssuedLogin, error) {
	if !w.loginIdentity {
		return nil, errutil.Unauthorized("Identity not found")
	}
	verified, err := in.Verify(ctx, w.identity)
	if err != nil {
		return nil, err
	}
	w.verified = verified
	ttl, _ := in.Policy.RequestedTTLs()
	return &service.IssuedLogin{AccessToken: "token", TokenID: uuid.NewString(), TokenTTL: ttl, Identity: w.identity}, nil
}

type aliCloudSTS struct{ w *world }

func (c aliCloudSTS) GetCallerIdentity(_ context.Context, _ string, signed *service.AliCloudSignedRequest) (models.AliCloudCaller, error) {
	c.w.aliCloudSigned = *signed
	return c.w.aliCloudCaller, c.w.aliCloudErr
}

type oidcVerifier struct{ w *world }

func (v oidcVerifier) Verify(_ context.Context, in *service.OIDCVerifyInput) (map[string]any, error) {
	v.w.oidcVerified = *in
	return v.w.jwtClaims, v.w.jwtErr
}

// oidcTemplates knows one template, w.oidcTemplate.
type oidcTemplates struct{ w *world }

func (t oidcTemplates) ResolveForLink(_ context.Context, _ *auth.Identity, _ string, templateID uuid.UUID) (*service.OIDCTemplateFields, error) {
	if t.w.oidcTemplate == nil || t.w.oidcTemplate.ID != templateID {
		return nil, errutil.NotFound("OIDC auth template not found")
	}
	t.w.oidcTemplateLoads++
	t.w.templateRead(templateID, t.w.oidcTemplate.UpdatedAt)
	return t.w.oidcTemplate, nil
}

func (t oidcTemplates) FindName(_ context.Context, _ string, templateID uuid.UUID) (string, error) {
	if t.w.oidcTemplate == nil || t.w.oidcTemplate.ID != templateID {
		return "", nil
	}
	return t.w.oidcTemplate.Name, nil
}

type jwtKeys struct{ w *world }

func (k jwtKeys) VerifyWithJWKS(context.Context, string, string, string, string) (map[string]any, error) {
	return k.w.jwtClaims, k.w.jwtErr
}

func (k jwtKeys) VerifyWithKeys([]string, string) (map[string]any, error) {
	return k.w.jwtClaims, k.w.jwtErr
}

// prefixCipher stands in for an organization's data key: its ciphertext is the plaintext behind a marker.
type prefixCipher struct{}

func (prefixCipher) Encrypt(plainText []byte) ([]byte, error) {
	return append([]byte("enc:"), plainText...), nil
}

func (prefixCipher) Decrypt(cipherText []byte) ([]byte, error) {
	return bytes.TrimPrefix(cipherText, []byte("enc:")), nil
}

type orgCipher struct{}

func (orgCipher) OrganizationCipher(context.Context, string) (service.Cipher, error) {
	return prefixCipher{}, nil
}

type ociIdentity struct{ w *world }

func (c ociIdentity) GetUser(context.Context, string, string, service.OCISignedHeaders) (models.OCICaller, error) {
	c.w.ociCalls++
	return c.w.ociCaller, c.w.ociErr
}

func newWorld(t *testing.T) *world {
	t.Helper()
	orgID := uuid.New()
	w := &world{
		aws:           identityauthtest.NewFakeAWSStore(),
		gcp:           identityauthtest.NewFakeGCPStore(),
		azure:         identityauthtest.NewFakeAzureStore(),
		aliCloud:      identityauthtest.NewFakeAliCloudStore(),
		oci:           identityauthtest.NewFakeOCIStore(),
		jwt:           identityauthtest.NewFakeJWTStore(),
		oidc:          identityauthtest.NewFakeOIDCStore(),
		kubernetes:    identityauthtest.NewFakeKubernetesStore(),
		ldap:          identityauthtest.NewFakeLDAPStore(),
		tlsCert:       identityauthtest.NewFakeTLSCertStore(),
		spiffe:        identityauthtest.NewFakeSPIFFEStore(),
		spiffeBundles: &spiffeBundles{claims: true},
		actor:         &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: orgID},
		identity: mi.RestoreIdentity(mi.IdentityRecord{
			ID: uuid.NewString(), Name: "ci", OrgID: orgID.String(), CreatedAt: time.Now(), UpdatedAt: time.Now(),
		}),
		inOrg: true, ipAllowlisting: true, ldapPlan: true, loginIdentity: true,
		caller: models.AWSCaller{AccountID: "123456789012", ARN: "arn:aws:sts::123456789012:assumed-role/app/session", UserID: "AROA:session"},
	}
	w.directory, w.lockouts = &ldapDirectory{connects: true, read: w.templateRead}, &lockouts{states: map[service.LockoutKey]mi.LockoutState{}}
	w.templateLocks = identityauthtest.NewFakeTemplateLocks()
	stores := service.Stores{AWS: w.aws, GCP: w.gcp, Azure: w.azure, AliCloud: w.aliCloud, OCI: w.oci, JWT: w.jwt, OIDC: w.oidc, Kubernetes: w.kubernetes, LDAP: w.ldap, TLSCert: w.tlsCert, SPIFFE: w.spiffe, Tokens: w, TemplateLocks: w.templateLocks}
	w.svc = service.New(t.Context(), slog.New(slog.DiscardHandler), &service.Deps{
		Tx:     pgtx.NewInMemoryRunner(stores, w.snapshot),
		Stores: stores, Directory: w, Permissions: w, InstanceAdmins: w, Plan: w, Events: w,
		TokenCaches: w, Login: w, AWSSTS: w, GCP: w, Azure: azureVerifier{w}, AliCloudSTS: aliCloudSTS{w}, OCIIdentity: ociIdentity{w}, JWTKeys: jwtKeys{w}, OIDC: oidcVerifier{w}, OIDCTemplates: oidcTemplates{w}, Kubernetes: kubernetesAPI{w}, KubernetesGateways: kubernetesGateways{w}, KubernetesTemplates: kubernetesTemplates{w}, OrgCipher: orgCipher{},
		LDAP: w.directory, LDAPTemplates: w.directory, Lockouts: w.lockouts,
		SPIFFEBundles: w.spiffeBundles, SPIFFEKeyMisses: w.spiffeBundles,
	})
	return w
}

func ptr[T any](v T) *T { return &v }

// templateRead records the template the service just read as stored, then lets a test change it.
func (w *world) templateRead(templateID uuid.UUID, updatedAt time.Time) {
	w.templateLocks.Put(templateID, updatedAt)
	if w.templateRace != nil {
		w.templateRace(templateID)
	}
}

func assertError(t *testing.T, err error, status int, message string) {
	t.Helper()
	var e *errutil.Error
	if !errors.As(err, &e) || e.Status != status || e.Message != message {
		t.Fatalf("error = %v, want %d %q", err, status, message)
	}
}

func attachInput(w *world) *service.AWSAttachInput {
	return &service.AWSAttachInput{
		IdentityID: w.identity.ID(),
		Settings:   models.AWSSettings{STSEndpoint: "https://sts.amazonaws.com/", AllowedAccountIDs: "123456789012"},
		Policy: service.PolicyInput{
			TTL: ptr(int64(3600)), MaxTTL: ptr(int64(7200)), NumUsesLimit: ptr(int64(0)), TrustedIPs: []string{"0.0.0.0/0", "::/0"},
		},
	}
}

func mustAttach(t *testing.T, w *world) *models.AWSAuth {
	t.Helper()
	config, err := w.svc.AttachAWS(t.Context(), w.actor, attachInput(w))
	if err != nil {
		t.Fatalf("AttachAWS: %v", err)
	}
	return config.Auth
}

func (w *world) stored(t *testing.T) *models.AWSAuth {
	t.Helper()
	found, err := w.aws.FindByIdentityID(t.Context(), w.identity.ID(), pgtx.Primary)
	if err != nil {
		t.Fatalf("FindByIdentityID: %v", err)
	}
	return found
}

func TestAttachAWS(t *testing.T) {
	t.Run("stores the config, emits the change and invalidates the trusted IP cache", func(t *testing.T) {
		w := newWorld(t)
		rec := mustAttach(t, w).Record()
		if rec.Type != "iam" || rec.AllowedAccountIDs != "123456789012" || rec.Policy.TTL != 3600 || len(rec.Policy.TrustedIPs) != 2 {
			t.Fatalf("attached = %+v", rec)
		}
		if w.stored(t) == nil || len(w.events) != 1 || w.events[0].Type != "identity.authentication.auth-method-changed" {
			t.Fatalf("stored = %v, events = %+v", w.stored(t), w.events)
		}
		if w.ipInvalidation != 1 || w.versionBumps != 0 || len(w.revocations) != 0 {
			t.Fatalf("caches: invalidations=%d bumps=%d revocations=%v", w.ipInvalidation, w.versionBumps, w.revocations)
		}
		if len(w.checks) != 1 || w.checks[0].Action != service.ActionEditAuth ||
			w.checks[0].BoundaryMessage != "Failed to add aws auth to identity with more privileged role" {
			t.Fatalf("checks = %+v", w.checks)
		}
	})

	rejections := []struct {
		name    string
		arrange func(w *world, in *service.AWSAttachInput)
		status  int
		message string
	}{
		{"an identity outside the organization is not found", func(w *world, _ *service.AWSAttachInput) { w.inOrg = false },
			http.StatusNotFound, ""},
		{"a sub organization may not manage a parent's identity", func(w *world, _ *service.AWSAttachInput) { w.actor.OrgID = uuid.New() },
			http.StatusForbidden, "Sub organization not authorized to access this identity"},
		{"the permission refusal is returned", func(w *world, _ *service.AWSAttachInput) { w.denyManage = errutil.Forbidden("no") },
			http.StatusForbidden, "no"},
		{"an instance admin identity needs an instance admin", func(w *world, _ *service.AWSAttachInput) { w.instanceAdmin = true },
			http.StatusForbidden, "You are attempting to modify an instance admin identity. This requires elevated instance admin privileges"},
		{"a TTL above the max TTL", func(_ *world, in *service.AWSAttachInput) { in.Policy.TTL = ptr(int64(9000)) },
			http.StatusBadRequest, "Access token TTL cannot be greater than max TTL"},
		{"no account or principal to bind to", func(_ *world, in *service.AWSAttachInput) { in.Settings.AllowedAccountIDs = "" },
			http.StatusBadRequest, "Configure at least one allowed AWS account ID or principal ARN."},
	}
	for _, tc := range rejections {
		t.Run(tc.name+" and nothing is stored", func(t *testing.T) {
			w := newWorld(t)
			in := attachInput(w)
			tc.arrange(w, in)
			message := tc.message
			if message == "" {
				message = "Failed to find identity with ID " + in.IdentityID
			}
			_, err := w.svc.AttachAWS(t.Context(), w.actor, in)
			assertError(t, err, tc.status, message)
			if w.stored(t) != nil || len(w.events) != 0 || w.ipInvalidation != 0 {
				t.Fatalf("state changed by a refused attach: stored=%v events=%d", w.stored(t), len(w.events))
			}
		})
	}

	t.Run("an instance admin may modify an instance admin identity", func(t *testing.T) {
		w := newWorld(t)
		w.instanceAdmin, w.actor.IsSuperAdmin = true, true
		mustAttach(t, w)
	})

	t.Run("a second attach is refused and the config is unchanged", func(t *testing.T) {
		w := newWorld(t)
		first := mustAttach(t, w)
		in := attachInput(w)
		in.Settings.AllowedAccountIDs = "999999999999"
		_, err := w.svc.AttachAWS(t.Context(), w.actor, in)
		assertError(t, err, http.StatusBadRequest, "Failed to add AWS Auth to already configured identity")
		if got := w.stored(t).Record(); got.AllowedAccountIDs != "123456789012" || got.Version != first.Record().Version {
			t.Fatalf("config changed: %+v", got)
		}
	})
}

func TestUpdateAWS(t *testing.T) {
	t.Run("changes only what was sent", func(t *testing.T) {
		w := newWorld(t)
		mustAttach(t, w)
		config, err := w.svc.UpdateAWS(t.Context(), w.actor, &service.AWSUpdateInput{
			IdentityID: w.identity.ID(),
			Changes:    models.AWSChanges{AllowedPrincipalARNs: ptr("arn:aws:iam::123456789012:role/app")},
			Policy:     service.PolicyInput{TTL: ptr(int64(60))},
		})
		if err != nil {
			t.Fatalf("UpdateAWS: %v", err)
		}
		rec := config.Auth.Record()
		if rec.AllowedPrincipalARNs != "arn:aws:iam::123456789012:role/app" || rec.AllowedAccountIDs != "123456789012" ||
			rec.Policy.TTL != 60 || rec.Policy.MaxTTL != 7200 || len(rec.Policy.TrustedIPs) != 2 {
			t.Fatalf("updated = %+v", rec)
		}
		if len(w.events) != 2 || w.ipInvalidation != 2 || w.versionBumps != 0 {
			t.Fatalf("events=%d invalidations=%d bumps=%d", len(w.events), w.ipInvalidation, w.versionBumps)
		}
	})

	t.Run("an identity without AWS Auth is not found", func(t *testing.T) {
		w := newWorld(t)
		_, err := w.svc.UpdateAWS(t.Context(), w.actor, &service.AWSUpdateInput{IdentityID: w.identity.ID()})
		assertError(t, err, http.StatusNotFound, "The identity does not have AWS Auth attached")
	})

	rejections := []struct {
		name    string
		in      service.AWSUpdateInput
		status  int
		message string
	}{
		{"a TTL above the stored max TTL", service.AWSUpdateInput{Policy: service.PolicyInput{TTL: ptr(int64(9000))}},
			http.StatusBadRequest, "Access token TTL cannot be greater than max TTL"},
		{"clearing the only binding", service.AWSUpdateInput{Changes: models.AWSChanges{AllowedAccountIDs: ptr("")}},
			http.StatusBadRequest, "Configure at least one allowed AWS account ID or principal ARN."},
	}
	for _, tc := range rejections {
		t.Run(tc.name+" is refused and the config is unchanged", func(t *testing.T) {
			w := newWorld(t)
			before := mustAttach(t, w).Record()
			tc.in.IdentityID = w.identity.ID()
			_, err := w.svc.UpdateAWS(t.Context(), w.actor, &tc.in)
			assertError(t, err, tc.status, tc.message)
			if got := w.stored(t).Record(); got.Version != before.Version || got.AllowedAccountIDs != before.AllowedAccountIDs || got.Policy.TTL != before.Policy.TTL {
				t.Fatalf("config changed: %+v", got)
			}
			if len(w.events) != 1 {
				t.Fatalf("events = %d, want only the attach", len(w.events))
			}
		})
	}
}

func TestGetAWS(t *testing.T) {
	w := newWorld(t)
	_, err := w.svc.GetAWS(t.Context(), w.actor, w.identity.ID())
	assertError(t, err, http.StatusBadRequest, "The identity does not have AWS Auth attached")

	mustAttach(t, w)
	config, err := w.svc.GetAWS(t.Context(), w.actor, w.identity.ID())
	if err != nil || config.Auth.IdentityID() != w.identity.ID() || config.OrgID != w.actor.OrgID.String() {
		t.Fatalf("GetAWS = %+v, %v", config, err)
	}
	if last := w.checks[len(w.checks)-1]; last.Action != service.ActionRead {
		t.Fatalf("read checked %q", last.Action)
	}

	w.denyAccess = errutil.Forbidden("no")
	_, err = w.svc.GetAWS(t.Context(), w.actor, w.identity.ID())
	assertError(t, err, http.StatusForbidden, "no")
}

func TestRevokeAWS(t *testing.T) {
	t.Run("removes the config, its tokens and marks them revoked", func(t *testing.T) {
		w := newWorld(t)
		mustAttach(t, w)
		config, err := w.svc.RevokeAWS(t.Context(), w.actor, w.identity.ID())
		if err != nil || config.Auth.IdentityID() != w.identity.ID() {
			t.Fatalf("RevokeAWS = %+v, %v", config, err)
		}
		if w.stored(t) != nil {
			t.Fatal("config still stored")
		}
		if len(w.deletedTokens) != 1 || len(w.revocations) != 1 || w.revocations[0] != auth.IdentityAuthMethodAWS || w.versionBumps != 1 {
			t.Fatalf("deleted=%v revocations=%v bumps=%d", w.deletedTokens, w.revocations, w.versionBumps)
		}
		if last := w.checks[len(w.checks)-1]; last.Action != service.ActionRevokeAuth {
			t.Fatalf("revoke checked %q", last.Action)
		}
	})

	t.Run("an identity without AWS Auth is refused", func(t *testing.T) {
		w := newWorld(t)
		_, err := w.svc.RevokeAWS(t.Context(), w.actor, w.identity.ID())
		assertError(t, err, http.StatusBadRequest, "The identity does not have aws auth")
		if len(w.revocations) != 0 || w.versionBumps != 0 {
			t.Fatal("tokens revoked by a refused revoke")
		}
	})

	t.Run("a refused permission leaves the config", func(t *testing.T) {
		w := newWorld(t)
		mustAttach(t, w)
		w.denyManage = errutil.Forbidden("no")
		_, err := w.svc.RevokeAWS(t.Context(), w.actor, w.identity.ID())
		assertError(t, err, http.StatusForbidden, "no")
		if w.stored(t) == nil || len(w.revocations) != 0 {
			t.Fatal("config removed by a refused revoke")
		}
	})
}

func TestLoginAWS(t *testing.T) {
	login := func(w *world) (*service.AWSLogin, error) {
		return w.svc.LoginAWS(context.Background(), &service.AWSLoginInput{IdentityID: w.identity.ID()})
	}

	t.Run("an allowed caller is issued a token", func(t *testing.T) {
		w := newWorld(t)
		mustAttach(t, w)
		got, err := login(w)
		if err != nil || got.AccessToken != "token" || got.TokenTTL != 3600 || got.Auth.IdentityID() != w.identity.ID() {
			t.Fatalf("LoginAWS = %+v, %v", got, err)
		}
	})

	t.Run("an identity without AWS Auth is not found", func(t *testing.T) {
		w := newWorld(t)
		_, err := login(w)
		assertError(t, err, http.StatusNotFound, "AWS auth method not found for identity, did you configure AWS auth?")
	})

	t.Run("a caller from another account is refused with a reason code", func(t *testing.T) {
		w := newWorld(t)
		mustAttach(t, w)
		w.caller.AccountID = "999999999999"
		_, err := login(w)
		assertError(t, err, http.StatusUnauthorized, "Access denied: AWS account ID not allowed.")
		if details := mi.LoginRefusalOf(err); details == nil || details.ReasonCode != "account_id_not_allowed" || details.IdentityID != w.identity.ID() {
			t.Fatalf("details = %+v", details)
		}
	})

	t.Run("a principal outside the allow list is refused", func(t *testing.T) {
		w := newWorld(t)
		in := attachInput(w)
		in.Settings.AllowedPrincipalARNs = "arn:aws:iam::123456789012:role/other"
		if _, err := w.svc.AttachAWS(t.Context(), w.actor, in); err != nil {
			t.Fatalf("AttachAWS: %v", err)
		}
		_, err := login(w)
		assertError(t, err, http.StatusUnauthorized,
			"Access denied: AWS principal ARN not allowed. [principal-arn=arn:aws:sts::123456789012:assumed-role/app]")
	})

	t.Run("an STS failure fails the login", func(t *testing.T) {
		w := newWorld(t)
		mustAttach(t, w)
		w.stsErr = errutil.BadRequest("Invalid AWS region")
		_, err := login(w)
		assertError(t, err, http.StatusBadRequest, "Invalid AWS region")
	})
}
