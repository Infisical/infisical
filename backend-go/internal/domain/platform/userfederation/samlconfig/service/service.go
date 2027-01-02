// Package service holds the rules for an org's SAML sign-in config.
// Spec: backend/src/domains/platform/user-federation/ee/services/saml/service.ts and
// services/helpers/sso-config-lifecycle.ts, whose check order decides which refusal a client sees.
package service

import (
	"context"
	"log/slog"
	"strings"
	"time"

	"github.com/google/uuid"

	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	ssomodels "github.com/infisical/api/internal/domain/platform/userfederation/orgssosettings/models"
	"github.com/infisical/api/internal/domain/platform/userfederation/samlconfig/models"
	"github.com/infisical/api/internal/domain/platform/userfederation/samlconfig/store"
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

type Deps struct {
	Store         store.Store
	Runner        pgtx.Runner[store.Store]
	Permission    Permission
	License       License
	Organizations Organizations
	Methods       Methods
	Enforcement   Enforcement
	Cipher        OrgCipher
	// SiteURL is where the identity provider posts assertions back to.
	SiteURL string
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger.With(slog.String("service", "saml-config")), deps: deps}
}

func configNotFound(orgID uuid.UUID) error {
	return errutil.NotFound("SAML configuration for organization with ID '%s' not found", orgID)
}

// View is what an admin sees: the decrypted settings and the values to enter in the identity provider.
type View struct {
	Record     *models.Record
	EntryPoint string
	Issuer     string
	Cert       string
	AcsURL     string
	SpEntityID string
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
		return nil, configNotFound(actor.OrgID)
	}
	if err := s.deps.Permission.AssertSso(ctx, actor, ActionRead); err != nil {
		return nil, err
	}
	rec := config.Record()
	view := &View{Record: rec, AcsURL: s.deps.SiteURL + "/api/v1/sso/saml2/" + rec.ID.String(), SpEntityID: s.deps.SiteURL}
	if view.EntryPoint, err = s.decrypt(ctx, rec.OrgID, rec.EncryptedSamlEntryPoint); err != nil {
		return nil, err
	}
	if view.Issuer, err = s.decrypt(ctx, rec.OrgID, rec.EncryptedSamlIssuer); err != nil {
		return nil, err
	}
	if view.Cert, err = s.decrypt(ctx, rec.OrgID, rec.EncryptedSamlCertificate); err != nil {
		return nil, err
	}
	return view, nil
}

// CreateInput is a new config's settings, in plaintext.
type CreateInput struct {
	AuthProvider       models.Provider
	IsActive           bool
	EntryPoint         string
	Issuer             string
	Cert               string
	EnableGroupSync    bool
	MfaSignalAttribute *string
	MfaAuthnContexts   []string
	MfaAttributeValues []string
}

func (s *Service) CreateConfig(ctx context.Context, actor *auth.Identity, in *CreateInput) (*Result, error) {
	orgID := actor.OrgID
	org, plan, err := s.authorizeChange(ctx, actor, ActionCreate,
		"Failed to create SAML SSO configuration due to plan restriction. Upgrade plan to create SSO configuration.")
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
	if in.IsActive {
		if err := org.Settings.AssertCanActivateConfig(ssomodels.ProviderSAML); err != nil {
			return nil, err
		}
	}
	// The certificate and active-method refusals come before the group sync ones.
	if err := models.AssertCertificateFor(in.IsActive, in.Cert != ""); err != nil {
		return nil, err
	}
	if in.IsActive {
		if err := s.assertNoOtherActiveMethod(ctx, orgID); err != nil {
			return nil, err
		}
	}
	settings := models.Settings{
		AuthProvider: in.AuthProvider, IsActive: in.IsActive, EnableGroupSync: in.EnableGroupSync,
		MfaSignalAttribute: in.MfaSignalAttribute, MfaAuthnContexts: in.MfaAuthnContexts, MfaAttributeValues: in.MfaAttributeValues,
	}
	if settings.EncryptedSamlEntryPoint, err = s.deps.Cipher.Encrypt(ctx, orgID, []byte(in.EntryPoint)); err != nil {
		return nil, err
	}
	if settings.EncryptedSamlIssuer, err = s.deps.Cipher.Encrypt(ctx, orgID, []byte(in.Issuer)); err != nil {
		return nil, err
	}
	if settings.EncryptedSamlCertificate, err = s.deps.Cipher.Encrypt(ctx, orgID, []byte(in.Cert)); err != nil {
		return nil, err
	}
	config, err := models.New(orgID, settings, in.Cert != "", time.Now())
	if err != nil {
		return nil, err
	}
	if err := assertGroupSyncInPlan(in.EnableGroupSync, plan); err != nil {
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
	AuthProvider       *models.Provider
	IsActive           *bool
	EntryPoint         *string
	Issuer             *string
	Cert               *string
	EnableGroupSync    *bool
	MfaSignalAttribute models.NullableString
	MfaAuthnContexts   models.NullableStrings
	MfaAttributeValues models.NullableStrings
}

func (s *Service) UpdateConfig(ctx context.Context, actor *auth.Identity, in *UpdateInput) (*Result, error) {
	orgID := actor.OrgID
	org, plan, err := s.authorizeChange(ctx, actor, ActionEdit,
		"Failed to update SAML SSO configuration due to plan restriction. Upgrade plan to update SSO configuration.")
	if err != nil {
		return nil, err
	}
	config, err := s.findForWrite(ctx, orgID)
	if err != nil {
		return nil, err
	}
	activating := in.IsActive != nil && *in.IsActive
	if activating {
		if err := org.Settings.AssertCanActivateConfig(ssomodels.ProviderSAML); err != nil {
			return nil, err
		}
		if !config.IsActive() {
			if err := s.assertNoOtherActiveMethod(ctx, orgID); err != nil {
				return nil, err
			}
		}
	}

	rec := config.Record()
	patch := models.Patch{
		AuthProvider: in.AuthProvider, IsActive: in.IsActive, EnableGroupSync: in.EnableGroupSync,
		MfaSignalAttribute: in.MfaSignalAttribute, MfaAuthnContexts: in.MfaAuthnContexts, MfaAttributeValues: in.MfaAttributeValues,
	}
	secretsChanged := false
	// reencrypt returns the ciphertext to store for a secret the patch sets, and notes whether it differs.
	reencrypt := func(next *string, stored []byte) (ciphertext []byte, current string, err error) {
		if current, err = s.decrypt(ctx, orgID, stored); err != nil || next == nil {
			return nil, current, err
		}
		secretsChanged = secretsChanged || *next != current
		ciphertext, err = s.deps.Cipher.Encrypt(ctx, orgID, []byte(*next))
		return ciphertext, *next, err
	}
	if patch.EncryptedSamlEntryPoint, _, err = reencrypt(in.EntryPoint, rec.EncryptedSamlEntryPoint); err != nil {
		return nil, err
	}
	if patch.EncryptedSamlIssuer, _, err = reencrypt(in.Issuer, rec.EncryptedSamlIssuer); err != nil {
		return nil, err
	}
	var cert string
	if patch.EncryptedSamlCertificate, cert, err = reencrypt(in.Cert, rec.EncryptedSamlCertificate); err != nil {
		return nil, err
	}
	change, err := config.Reconfigure(patch, secretsChanged, cert != "")
	if err != nil {
		return nil, err
	}
	if err := assertGroupSyncInPlan(in.EnableGroupSync != nil && *in.EnableGroupSync, plan); err != nil {
		return nil, err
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

// authorizeChange runs the checks a create and an update share, in the order SAML answers them:
// permission, plan, then the org.
func (s *Service) authorizeChange(ctx context.Context, actor *auth.Identity, action Action, planRestriction string) (*Org, *licensemodels.Plan, error) {
	if err := s.deps.Permission.AssertSso(ctx, actor, action); err != nil {
		return nil, nil, err
	}
	plan := s.deps.License.GetPlan(ctx, actor.OrgID)
	if err := plan.AssertWithMessage(licensemodels.FeatureSamlSso, planRestriction); err != nil {
		return nil, nil, err
	}
	org, err := s.deps.Organizations.FindOrg(ctx, actor.OrgID)
	if err != nil {
		return nil, nil, err
	}
	if org == nil {
		return nil, nil, errutil.NotFound(`Could not find organization with ID "%s"`, actor.OrgID)
	}
	return org, plan, nil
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

// assertNoOtherActiveMethod refuses while the org signs in through OIDC or LDAP: an org has one
// active SSO method at a time.
func (s *Service) assertNoOtherActiveMethod(ctx context.Context, orgID uuid.UUID) error {
	active, err := s.deps.Methods.ListActiveMethods(ctx, orgID, pgtx.Primary)
	if err != nil {
		return err
	}
	for _, other := range []ssomodels.Provider{ssomodels.ProviderOIDC, ssomodels.ProviderLDAP} {
		for _, method := range active {
			if method.Method == other {
				name := strings.ToUpper(string(other))
				return errutil.Conflict("Cannot activate SAML SSO because %s SSO is active for this organization. Deactivate %s SSO first.", name, name)
			}
		}
	}
	return nil
}

func assertGroupSyncInPlan(enableGroupSync bool, plan *licensemodels.Plan) error {
	if enableGroupSync && !plan.Has(licensemodels.FeatureGroups) {
		return errutil.BadRequest("Failed to enable SAML group sync due to plan restriction. Upgrade plan to enable group sync.")
	}
	return nil
}

// decrypt reads a column with nothing stored as an empty string.
func (s *Service) decrypt(ctx context.Context, orgID uuid.UUID, ciphertext []byte) (string, error) {
	if len(ciphertext) == 0 {
		return "", nil
	}
	plaintext, err := s.deps.Cipher.Decrypt(ctx, orgID, ciphertext)
	return string(plaintext), err
}
