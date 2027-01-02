// Package service holds the rules for reading and changing an organization's SSO settings.
// Spec: backend/src/domains/platform/user-federation/ce/services/org-sso-settings/service.ts.
package service

import (
	"context"
	"log/slog"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/userfederation/orgssosettings/models"
	"github.com/infisical/api/internal/domain/platform/userfederation/orgssosettings/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Access is an org permission this service checks.
type Access string

const (
	AccessReadSso  Access = "read sso"
	AccessEditSso  Access = "edit sso"
	AccessEditScim Access = "edit scim"
)

// Permission is what this service needs from the org permission engine.
type Permission interface {
	// AssertRootOrg returns a Forbidden error unless the actor's org is orgID, is a root org, and
	// grants the actor access.
	AssertRootOrg(ctx context.Context, actor *auth.Identity, orgID uuid.UUID, access Access) error
}

// Plan is the subset of an org's plan this service reads.
type Plan struct {
	SamlSSO, OidcSSO, LDAP, EnforceGoogleSSO, EnforceMFA, SCIM bool
}

type License interface {
	GetPlan(ctx context.Context, orgID uuid.UUID) (*Plan, error)
}

// MethodDirectory lists the org's active SAML, OIDC and LDAP configs.
type MethodDirectory interface {
	ListActiveMethods(ctx context.Context, orgID uuid.UUID, from pgtx.ReadFrom) ([]models.ActiveMethod, error)
}

// SMTPHealth reports whether the instance can send email right now.
type SMTPHealth interface {
	Verify(ctx context.Context) bool
}

// Stores is what a transaction binds.
type Stores struct {
	Settings store.Store
}

type Deps struct {
	Store      store.Store
	Runner     pgtx.Runner[Stores]
	Permission Permission
	License    License
	Methods    MethodDirectory
	SMTP       SMTPHealth
	// IsCloud turns trusting the IdP's emails off: on Infisical Cloud an org must verify its domains instead.
	IsCloud bool
	Now     func() time.Time
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	if deps.Now == nil {
		deps.Now = time.Now
	}
	return &Service{logger: logger.With(slog.String("service", "org-sso-settings")), deps: deps}
}

const (
	emailTrustUnavailableOnCloud = "Skip email verification isn't available on Infisical Cloud. Enforce SSO for your verified email domains instead, which also skips email verification."
	ssoSettingsChanged           = "The organization's SSO settings changed while yours were being saved. Reload the page and try again."
	smtpRequiredToStopTrusting   = "Cannot turn off Skip email verification while the instance can't send email: new members signing in through OIDC would be sent a verification code. Fix the instance's SMTP settings and try again."
	scimPlanRestriction          = "Failed to enable/disable SCIM provisioning due to plan restriction. Upgrade plan to enable/disable SCIM provisioning."
)

func orgNotFound(orgID uuid.UUID) error {
	return errutil.NotFound("Organization with ID '%s' not found", orgID)
}

// View is what the API shows of the settings.
type View struct {
	OrgID                 uuid.UUID
	AuthEnforced          bool
	GoogleSsoAuthEnforced bool
	BypassOrgAuthEnabled  bool
	SsoMfaTrust           models.MFATrust
	TrustSsoEmails        bool
}

func (s *Service) emailTrustAllowed() bool { return !s.deps.IsCloud }

func (s *Service) toView(settings *models.Settings) *View {
	return &View{
		OrgID: settings.OrgID(), AuthEnforced: settings.IsSsoEnforced(), GoogleSsoAuthEnforced: settings.IsGoogleSsoEnforced(),
		BypassOrgAuthEnabled: settings.AllowsAdminBypass(), SsoMfaTrust: settings.MFATrust(),
		TrustSsoEmails: settings.TrustsSsoEmails(s.emailTrustAllowed()),
	}
}

func (s *Service) GetSettings(ctx context.Context, actor *auth.Identity) (*View, error) {
	if err := s.deps.Permission.AssertRootOrg(ctx, actor, actor.OrgID, AccessReadSso); err != nil {
		return nil, err
	}
	settings, err := s.deps.Store.FindByOrgID(ctx, actor.OrgID, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	if settings == nil {
		return nil, orgNotFound(actor.OrgID)
	}
	return s.toView(settings), nil
}

// FindSettings is for other domains; it checks no permission and returns nil for a missing org.
func (s *Service) FindSettings(ctx context.Context, orgID uuid.UUID) (*models.Settings, error) {
	return s.deps.Store.FindByOrgID(ctx, orgID, pgtx.Replica)
}

func isTrue(b *bool) bool { return b != nil && *b }

func (s *Service) UpdateSignInSettings(ctx context.Context, actor *auth.Identity, change models.SignInChange) (*View, error) {
	orgID := actor.OrgID
	if err := s.deps.Permission.AssertRootOrg(ctx, actor, orgID, AccessEditSso); err != nil {
		return nil, err
	}

	// Turning trust off guards a write on what these reads say, so they must see every commit.
	turnsTrustOff := change.TrustSsoEmails != nil && !*change.TrustSsoEmails
	from := pgtx.Replica
	if turnsTrustOff {
		from = pgtx.Primary
	}
	current, err := s.deps.Store.FindByOrgID(ctx, orgID, from)
	if err != nil {
		return nil, err
	}
	if current == nil {
		return nil, orgNotFound(orgID)
	}
	if isTrue(change.TrustSsoEmails) && !s.emailTrustAllowed() {
		return nil, errutil.BadRequest(emailTrustUnavailableOnCloud)
	}

	plan, err := s.deps.License.GetPlan(ctx, orgID)
	if err != nil {
		return nil, err
	}
	if change.SsoMfaTrust != nil && *change.SsoMfaTrust != models.MFATrustNone && !plan.EnforceMFA {
		return nil, errutil.BadRequest("Failed to update MFA for SSO logins due to plan restriction. Upgrade plan to trust identity provider MFA.")
	}
	if isTrue(change.AuthEnforced) && !plan.SamlSSO && !plan.OidcSSO && !plan.LDAP {
		return nil, errutil.BadRequest("Failed to enforce SSO due to plan restriction. Upgrade plan to enforce SSO.")
	}
	if isTrue(change.GoogleSsoAuthEnforced) && !plan.EnforceGoogleSSO {
		return nil, errutil.BadRequest("Failed to enforce Google SSO due to plan restriction. Upgrade plan to enforce Google SSO.")
	}

	stopsTrustingEmails := turnsTrustOff && current.TrustsSsoEmails(s.emailTrustAllowed())
	var activeMethods []models.ActiveMethod
	if isTrue(change.AuthEnforced) || isTrue(change.GoogleSsoAuthEnforced) || stopsTrustingEmails {
		if activeMethods, err = s.deps.Methods.ListActiveMethods(ctx, orgID, from); err != nil {
			return nil, err
		}
	}
	if stopsTrustingEmails && hasMethod(activeMethods, models.ProviderOIDC) && !s.deps.SMTP.Verify(ctx) {
		return nil, errutil.BadRequest(smtpRequiredToStopTrusting)
	}

	var saved *models.Settings
	err = s.deps.Runner.Run(ctx, func(ctx context.Context, stores Stores, _ *pgtx.Tx) error {
		settings, err := stores.Settings.FindByOrgIDForUpdate(ctx, orgID)
		if err != nil {
			return err
		}
		if settings == nil {
			return orgNotFound(orgID)
		}
		// Trust was turned on after the read above, so the SMTP check that guards turning it off never ran.
		if turnsTrustOff && !stopsTrustingEmails && settings.TrustsSsoEmails(s.emailTrustAllowed()) {
			return errutil.Conflict(ssoSettingsChanged)
		}
		if err := settings.ChangeSignInSettings(change, activeMethods); err != nil {
			return err
		}
		saved, err = stores.Settings.SaveSignInSettings(ctx, settings)
		return err
	})
	if err != nil {
		return nil, err
	}
	if saved == nil {
		return nil, orgNotFound(orgID)
	}
	return s.toView(saved), nil
}

func hasMethod(methods []models.ActiveMethod, provider models.Provider) bool {
	for _, m := range methods {
		if m.Method == provider {
			return true
		}
	}
	return false
}

// AuthorizeScimToggle decides whether actor may turn SCIM on or off for the org. The plan is
// checked before the permission. It writes nothing: the org update that carries the toggle does.
func (s *Service) AuthorizeScimToggle(ctx context.Context, actor *auth.Identity, orgID uuid.UUID, enabled bool) error {
	plan, err := s.deps.License.GetPlan(ctx, orgID)
	if err != nil {
		return err
	}
	if !plan.SCIM {
		return errutil.BadRequest(scimPlanRestriction)
	}
	if err := s.deps.Permission.AssertRootOrg(ctx, actor, orgID, AccessEditScim); err != nil {
		return err
	}
	settings, err := s.deps.Store.FindByOrgID(ctx, orgID, pgtx.Replica)
	if err != nil {
		return err
	}
	if settings == nil {
		return orgNotFound(orgID)
	}
	var activeMethods []models.ActiveMethod
	if enabled {
		if activeMethods, err = s.deps.Methods.ListActiveMethods(ctx, orgID, pgtx.Replica); err != nil {
			return err
		}
	}
	return settings.ChangeScim(enabled, activeMethods)
}

// RecordGoogleSsoLogin stamps the root org with a Google sign-in; a missing org is ignored.
func (s *Service) RecordGoogleSsoLogin(ctx context.Context, rootOrgID uuid.UUID) error {
	settings, err := s.deps.Store.FindByOrgID(ctx, rootOrgID, pgtx.Primary)
	if err != nil || settings == nil {
		return err
	}
	settings.RecordGoogleSsoUse(s.deps.Now())
	return s.deps.Store.SaveGoogleSsoLastUsed(ctx, settings)
}

// DisableEnforcement joins tx to turn SSO enforcement and SCIM off after the org's active SSO
// config changed or was deleted, and reports whether either was on.
func (s *Service) DisableEnforcement(ctx context.Context, tx *pgtx.Tx, orgID uuid.UUID) (bool, error) {
	wasOn := false
	err := s.deps.Runner.Within(tx).Run(ctx, func(ctx context.Context, stores Stores, _ *pgtx.Tx) error {
		settings, err := stores.Settings.FindByOrgIDForUpdate(ctx, orgID)
		if err != nil || settings == nil {
			return err
		}
		if wasOn = settings.DisableEnforcement(); !wasOn {
			return nil
		}
		return stores.Settings.SaveEnforcementDisabled(ctx, settings)
	})
	return wasOn, err
}
