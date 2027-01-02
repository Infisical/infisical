// Package service holds the rules for an org's OpenID Connect sign-in config.
// Spec: backend/src/domains/platform/user-federation/ee/services/oidc/service.ts and
// services/helpers/sso-config-lifecycle.ts, whose check order decides which refusal a client sees.
package service

import (
	"context"
	"log/slog"
	"strings"
	"time"

	"github.com/google/uuid"

	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/domain/platform/userfederation/oidcconfig/models"
	"github.com/infisical/api/internal/domain/platform/userfederation/oidcconfig/store"
	ssomodels "github.com/infisical/api/internal/domain/platform/userfederation/orgssosettings/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Action is an org permission action on the SSO subject.
type Action string

const (
	ActionRead   Action = "read"
	ActionCreate Action = "create"
	ActionEdit   Action = "edit"
	ActionDelete Action = "delete"
)

type Permission interface {
	// AssertSso returns a Forbidden error unless the actor's org is a root org that grants the
	// actor action on SSO.
	AssertSso(ctx context.Context, actor *auth.Identity, action Action) error
}

type License interface {
	GetPlan(ctx context.Context, orgID uuid.UUID) *licensemodels.Plan
}

// Org is what a config change needs to know about its organization.
type Org struct {
	Name     string
	Settings *ssomodels.Settings
}

type Organizations interface {
	// FindOrg returns (nil, nil) when the org does not exist. The SSO settings come from the
	// primary: a lagging replica could miss Google enforcement just turned on.
	FindOrg(ctx context.Context, orgID uuid.UUID) (*Org, error)
	HasVerifiedEmailDomain(ctx context.Context, orgID uuid.UUID) (bool, error)
}

type Methods interface {
	// ListActiveMethods returns the org's active SAML, OIDC and LDAP configs.
	ListActiveMethods(ctx context.Context, orgID uuid.UUID, from pgtx.ReadFrom) ([]ssomodels.ActiveMethod, error)
}

type Enforcement interface {
	// DisableEnforcement joins tx to turn SSO enforcement and SCIM off, and reports whether either was on.
	DisableEnforcement(ctx context.Context, tx *pgtx.Tx, orgID uuid.UUID) (bool, error)
}

// OrgCipher encrypts under the org's data key.
type OrgCipher interface {
	Encrypt(ctx context.Context, orgID uuid.UUID, plaintext []byte) ([]byte, error)
	Decrypt(ctx context.Context, orgID uuid.UUID, ciphertext []byte) ([]byte, error)
}

type URLChecker interface {
	// AssertURLAllowed refuses, with a message for the admin, a URL that points at a local or
	// private address.
	AssertURLAllowed(ctx context.Context, url string) error
}

type SMTPHealth interface {
	Verify(ctx context.Context) bool
}

type Deps struct {
	Store         store.Store
	Runner        pgtx.Runner[store.Store]
	Permission    Permission
	License       License
	Organizations Organizations
	Methods       Methods
	Enforcement   Enforcement
	Cipher        OrgCipher
	URLs          URLChecker
	SMTP          SMTPHealth
	// IsCloud turns the org setting that trusts SSO emails off: it is refused and ignored on Infisical Cloud.
	IsCloud bool
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger.With(slog.String("service", "oidc-config")), deps: deps}
}

const (
	createPlanRestriction = "Failed to create OIDC SSO configuration due to plan restriction. Upgrade plan to update SSO configuration."
	updatePlanRestriction = "Failed to update OIDC SSO configuration due to plan restriction. Upgrade plan to update SSO configuration."

	noConfigForTokenExchange = "Token exchange verifies user tokens against your organization's OIDC SSO issuer, and your organization has no OIDC SSO configuration. Set one up under Settings > SSO & Provisioning first."
	disabledForTokenExchange = "Token exchange verifies user tokens against your organization's OIDC SSO issuer, and your organization's OIDC SSO is disabled. Enable it under Settings > SSO & Provisioning first."
)

func configNotFound(orgID uuid.UUID) error {
	return errutil.NotFound("OIDC configuration for organization with ID '%s' not found", orgID)
}

// ManagesGroupMemberships is whether the org's active config syncs group memberships from the
// identity provider, in which case members are added to and removed from its groups only there.
func (s *Service) ManagesGroupMemberships(ctx context.Context, orgID uuid.UUID) (bool, error) {
	config, err := s.deps.Store.FindActiveByOrgID(ctx, orgID, pgtx.Replica)
	if err != nil || config == nil {
		return false, err
	}
	return config.ManagesGroupMemberships(), nil
}

// FindEmailsRefusedByOidc returns the emails the org's active config would refuse by its allowed email domains.
func (s *Service) FindEmailsRefusedByOidc(ctx context.Context, orgID uuid.UUID, emails []string) ([]string, error) {
	config, err := s.deps.Store.FindActiveByOrgID(ctx, orgID, pgtx.Replica)
	if err != nil || config == nil {
		return nil, err
	}
	var refused []string
	for _, email := range emails {
		if !config.AllowsEmail(email) {
			refused = append(refused, email)
		}
	}
	return refused, nil
}

// FindSubjectTokenVerificationBlocker says why the org's config cannot verify the tokens an
// application exchanges (none, or turned off), for the admin setting the application up. Empty when it can.
func (s *Service) FindSubjectTokenVerificationBlocker(ctx context.Context, orgID uuid.UUID) (string, error) {
	config, err := s.deps.Store.FindByOrgID(ctx, orgID, pgtx.Replica)
	if err != nil {
		return "", err
	}
	switch {
	case config == nil:
		return noConfigForTokenExchange, nil
	case !config.IsActive():
		return disabledForTokenExchange, nil
	}
	return "", nil
}

// View is what an admin sees: the settings with the client credentials decrypted.
type View struct {
	Record       *models.Record
	ClientID     string
	ClientSecret string
}

// Result is a stored config with the org's name, for the audit log.
type Result struct {
	Config           *models.Config
	OrganizationName string
	// SsoEnforcementDisabled is whether an update turned the org's SSO enforcement off.
	SsoEnforcementDisabled bool
}

func (s *Service) GetConfig(ctx context.Context, actor *auth.Identity) (*View, error) {
	config, err := s.deps.Store.FindByOrgID(ctx, actor.OrgID, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	if config == nil {
		return nil, errutil.NotFound("Failed to find OIDC SSO data")
	}
	if err := s.deps.Permission.AssertSso(ctx, actor, ActionRead); err != nil {
		return nil, err
	}
	rec := config.Record()
	view := &View{Record: rec}
	if view.ClientID, err = s.decrypt(ctx, rec.OrgID, rec.EncryptedOidcClientID); err != nil {
		return nil, err
	}
	if view.ClientSecret, err = s.decrypt(ctx, rec.OrgID, rec.EncryptedOidcClientSecret); err != nil {
		return nil, err
	}
	return view, nil
}

// CreateInput is a new config's settings, with the client credentials in plaintext.
type CreateInput struct {
	Settings     models.Settings
	ClientID     string
	ClientSecret string
}

func (s *Service) CreateConfig(ctx context.Context, actor *auth.Identity, in *CreateInput) (*Result, error) {
	orgID := actor.OrgID
	org, err := s.authorizeChange(ctx, actor, ActionCreate, createPlanRestriction)
	if err != nil {
		return nil, err
	}
	verified, err := s.deps.Organizations.HasVerifiedEmailDomain(ctx, orgID)
	if err != nil {
		return nil, err
	}
	if !verified {
		return nil, errutil.BadRequest("Verify an email domain for this organization before adding an SSO configuration.").
			WithName("SSO_EMAIL_DOMAIN_NOT_VERIFIED")
	}
	settings := in.Settings
	if settings.IsActive {
		if err := org.Settings.AssertCanActivateConfig(ssomodels.ProviderOIDC); err != nil {
			return nil, err
		}
		if err := s.assertNoOtherActiveMethod(ctx, orgID); err != nil {
			return nil, err
		}
	}
	if err := s.assertEndpointsAllowed(ctx, settings.DiscoveryURL, settings.JwksURI, settings.TokenEndpoint, settings.UserinfoEndpoint); err != nil {
		return nil, err
	}
	if settings.EncryptedOidcClientID, err = s.deps.Cipher.Encrypt(ctx, orgID, []byte(in.ClientID)); err != nil {
		return nil, err
	}
	if settings.EncryptedOidcClientSecret, err = s.deps.Cipher.Encrypt(ctx, orgID, []byte(in.ClientSecret)); err != nil {
		return nil, err
	}
	config := models.New(orgID, settings, time.Now())
	if err := s.assertCanSendVerificationCodes(ctx, config, org.Settings); err != nil {
		return nil, err
	}
	created, err := s.deps.Store.Insert(ctx, config)
	if err != nil {
		return nil, err
	}
	return &Result{Config: created, OrganizationName: org.Name}, nil
}

// UpdateInput changes a config; nil and unset fields keep their value.
type UpdateInput struct {
	Patch        models.Patch
	ClientID     *string
	ClientSecret *string
}

func (s *Service) UpdateConfig(ctx context.Context, actor *auth.Identity, in *UpdateInput) (*Result, error) {
	orgID := actor.OrgID
	org, err := s.authorizeChange(ctx, actor, ActionEdit, updatePlanRestriction)
	if err != nil {
		return nil, err
	}
	config, err := s.findForWrite(ctx, orgID)
	if err != nil {
		return nil, err
	}
	patch := in.Patch
	if patch.IsActive != nil && *patch.IsActive {
		if err := org.Settings.AssertCanActivateConfig(ssomodels.ProviderOIDC); err != nil {
			return nil, err
		}
		if !config.IsActive() {
			if err := s.assertNoOtherActiveMethod(ctx, orgID); err != nil {
				return nil, err
			}
		}
	}
	if err := s.assertEndpointsAllowed(ctx, patch.DiscoveryURL, patch.JwksURI, patch.TokenEndpoint, patch.UserinfoEndpoint); err != nil {
		return nil, err
	}

	rec := config.Record()
	secretsChanged := false
	// reencrypt returns the ciphertext to store for a credential the patch sets, and notes whether it differs.
	reencrypt := func(next *string, stored []byte) ([]byte, error) {
		if next == nil {
			return nil, nil
		}
		current, err := s.decrypt(ctx, orgID, stored)
		if err != nil {
			return nil, err
		}
		secretsChanged = secretsChanged || *next != current
		return s.deps.Cipher.Encrypt(ctx, orgID, []byte(*next))
	}
	if patch.EncryptedOidcClientID, err = reencrypt(in.ClientID, rec.EncryptedOidcClientID); err != nil {
		return nil, err
	}
	if patch.EncryptedOidcClientSecret, err = reencrypt(in.ClientSecret, rec.EncryptedOidcClientSecret); err != nil {
		return nil, err
	}
	sentVerificationCodes := config.SendsVerificationCodes(org.Settings.TrustsSsoEmails(!s.deps.IsCloud))
	change := config.Reconfigure(patch, secretsChanged)
	// SMTP is checked only when this change makes the config start sending codes, so a broken
	// mailer never blocks editing one that already does.
	if !sentVerificationCodes {
		if err := s.assertCanSendVerificationCodes(ctx, config, org.Settings); err != nil {
			return nil, err
		}
	}

	result := &Result{OrganizationName: org.Name}
	// The config and the org's enforcement change together, so enforcement is never left on without
	// the config it needs.
	err = s.deps.Runner.Run(ctx, func(ctx context.Context, configs store.Store, tx *pgtx.Tx) error {
		saved, err := configs.SaveConfiguration(ctx, config)
		if err != nil {
			return err
		}
		if saved == nil {
			return configNotFound(orgID)
		}
		result.Config = saved
		if change.EnforcementMustBeDisabled {
			result.SsoEnforcementDisabled, err = s.deps.Enforcement.DisableEnforcement(ctx, tx, orgID)
		}
		return err
	})
	if err != nil {
		return nil, err
	}
	return result, nil
}

func (s *Service) DeleteConfig(ctx context.Context, actor *auth.Identity) (*Result, error) {
	orgID := actor.OrgID
	if err := s.deps.Permission.AssertSso(ctx, actor, ActionDelete); err != nil {
		return nil, err
	}
	config, err := s.findForWrite(ctx, orgID)
	if err != nil {
		return nil, err
	}
	org, err := s.deps.Organizations.FindOrg(ctx, orgID)
	if err != nil {
		return nil, err
	}
	result := &Result{}
	if org != nil {
		result.OrganizationName = org.Name
	}
	// Enforcement and SCIM need an active SSO config, so deleting the active one turns them off. An
	// inactive one may sit beside another method's active config, whose enforcement must stay.
	err = s.deps.Runner.Run(ctx, func(ctx context.Context, configs store.Store, tx *pgtx.Tx) error {
		deleted, err := configs.Delete(ctx, config.ID())
		if err != nil {
			return err
		}
		if deleted == nil {
			return configNotFound(orgID)
		}
		result.Config = deleted
		if config.IsActive() {
			_, err = s.deps.Enforcement.DisableEnforcement(ctx, tx, orgID)
		}
		return err
	})
	if err != nil {
		return nil, err
	}
	return result, nil
}

// authorizeChange runs the checks a create and an update share, in the order OIDC answers them:
// the org, plan, then permission.
func (s *Service) authorizeChange(ctx context.Context, actor *auth.Identity, action Action, planRestriction string) (*Org, error) {
	org, err := s.deps.Organizations.FindOrg(ctx, actor.OrgID)
	if err != nil {
		return nil, err
	}
	if org == nil {
		return nil, errutil.NotFound("Organization with ID '%s' not found", actor.OrgID)
	}
	plan := s.deps.License.GetPlan(ctx, actor.OrgID)
	if err := plan.AssertWithMessage(licensemodels.FeatureOidcSso, planRestriction); err != nil {
		return nil, err
	}
	if err := s.deps.Permission.AssertSso(ctx, actor, action); err != nil {
		return nil, err
	}
	return org, nil
}

// findForWrite reads the primary: the write is built from this read, and a replica may lag the last write.
func (s *Service) findForWrite(ctx context.Context, orgID uuid.UUID) (*models.Config, error) {
	config, err := s.deps.Store.FindByOrgID(ctx, orgID, pgtx.Primary)
	if err != nil {
		return nil, err
	}
	if config == nil {
		return nil, configNotFound(orgID)
	}
	return config, nil
}

// assertNoOtherActiveMethod refuses while the org signs in through SAML or LDAP: an org has one
// active SSO method at a time.
func (s *Service) assertNoOtherActiveMethod(ctx context.Context, orgID uuid.UUID) error {
	active, err := s.deps.Methods.ListActiveMethods(ctx, orgID, pgtx.Primary)
	if err != nil {
		return err
	}
	for _, other := range []ssomodels.Provider{ssomodels.ProviderSAML, ssomodels.ProviderLDAP} {
		for _, method := range active {
			if method.Method == other {
				name := strings.ToUpper(string(other))
				return errutil.Conflict("Cannot activate OIDC SSO because %s SSO is active for this organization. Deactivate %s SSO first.", name, name)
			}
		}
	}
	return nil
}

func (s *Service) assertEndpointsAllowed(ctx context.Context, urls ...*string) error {
	for _, url := range urls {
		if url == nil || *url == "" {
			continue
		}
		if err := s.deps.URLs.AssertURLAllowed(ctx, *url); err != nil {
			return err
		}
	}
	return nil
}

func (s *Service) assertCanSendVerificationCodes(ctx context.Context, config *models.Config, settings *ssomodels.Settings) error {
	emailTrustAllowed := !s.deps.IsCloud
	if !config.SendsVerificationCodes(settings.TrustsSsoEmails(emailTrustAllowed)) || s.deps.SMTP.Verify(ctx) {
		return nil
	}
	if emailTrustAllowed {
		return errutil.BadRequest("Cannot enable OIDC while the instance can't send email: new members signing in through OIDC are sent a verification code. Fix the instance's SMTP settings, or turn on Skip email verification under SSO & Provisioning > SSO.")
	}
	return errutil.BadRequest("Cannot enable OIDC when there are issues with the instance's SMTP configuration. Verify the instance's SMTP settings and try again.")
}

// decrypt reads a column with nothing stored as an empty string.
func (s *Service) decrypt(ctx context.Context, orgID uuid.UUID, ciphertext []byte) (string, error) {
	if len(ciphertext) == 0 {
		return "", nil
	}
	plaintext, err := s.deps.Cipher.Decrypt(ctx, orgID, ciphertext)
	return string(plaintext), err
}
