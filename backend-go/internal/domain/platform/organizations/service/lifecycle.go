package service

import (
	"context"
	"slices"
	"time"

	"github.com/google/uuid"

	license "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/domain/platform/organizations/models"
	"github.com/infisical/api/internal/domain/platform/organizations/orgpermission"
	"github.com/infisical/api/internal/domain/platform/organizations/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type OrganizationProvisioner interface {
	CheckCreatorLimit(context.Context, *pgtx.Tx, uuid.UUID) error
	Provision(context.Context, *pgtx.Tx, uuid.UUID, uuid.UUID) error
	OrganizationCreated(context.Context, uuid.UUID)
}

type SettingsPlans interface {
	GetPlan(context.Context, string) *license.Plan
}

type SettingsFederation interface {
	AuthorizeScimToggle(context.Context, *auth.Identity, uuid.UUID, bool) error
}

type SettingsRoles interface {
	FindCustomOrgRoleID(context.Context, uuid.UUID, string) (*uuid.UUID, error)
}

type SettingsCache interface {
	InvalidateOrgProjects(context.Context, uuid.UUID) error
}

type DeletionEffects interface {
	CleanupOrganization(context.Context, uuid.UUID) error
	OrganizationDeleted(context.Context, *pgtx.Tx, uuid.UUID, *uuid.UUID) error
}

type ReplacementSession struct {
	AccessToken  string
	RefreshToken string
}

type DeletionSessions interface {
	PrepareReplacementSession(ctx context.Context, actor *auth.Identity, authorization string, userAgent string) (func(context.Context) (ReplacementSession, error), error)
}

func (s *Service) CreateOrganization(ctx context.Context, actor *auth.Identity, name string) (*models.View, error) {
	org, err := models.NewRootOrganization(name, actor.ActorID, time.Now().UTC())
	if err != nil {
		return nil, err
	}
	var result *models.View
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Store, tx *pgtx.Tx) error {
		if s.deps.IsCloud {
			if err := s.deps.Provisioner.CheckCreatorLimit(ctx, tx, actor.ActorID); err != nil {
				return err
			}
		}
		var err error
		result, err = st.Create(ctx, org)
		if err != nil {
			return err
		}
		if err := s.deps.Provisioner.Provision(ctx, tx, org.ID(), actor.ActorID); err != nil {
			return err
		}
		tx.AfterCommit(func(ctx context.Context) { s.deps.Provisioner.OrganizationCreated(ctx, org.ID()) })
		return nil
	})
	if err != nil {
		return nil, err
	}
	return result, nil
}

func (s *Service) UpdateSettings(ctx context.Context, actor *auth.Identity, id uuid.UUID, patch *models.SettingsPatch) (*models.View, error) {
	if err := patch.Validate(); err != nil {
		return nil, err
	}
	permission, err := s.deps.Permission.GetOrgPermission(ctx, actor, id, orgpermission.ScopeParentOrganization)
	if err != nil {
		return nil, err
	}
	if err := permission.Assert(orgpermission.OrgActionEdit, orgpermission.SubjectSettings, nil); err != nil {
		return nil, err
	}
	if patch.AllowSecretSharingOutsideOrganization != nil || patch.SecretShareBrandConfig != nil {
		if err := permission.Assert(orgpermission.SecretShareActionManageSettings, orgpermission.SubjectSecretShare, nil); err != nil {
			return nil, err
		}
	}
	plan := s.deps.Plans.GetPlan(ctx, id.String())
	if err := s.checkSettingsPlan(ctx, id, patch, plan); err != nil {
		return nil, err
	}
	if patch.ScimEnabled != nil {
		if err := s.deps.Federation.AuthorizeScimToggle(ctx, actor, id, *patch.ScimEnabled); err != nil {
			return nil, err
		}
	}
	settings := *patch
	return s.saveSettings(ctx, id, &settings, plan)
}

func (s *Service) checkSettingsPlan(ctx context.Context, id uuid.UUID, patch *models.SettingsPatch, plan *license.Plan) error {
	if patch.SecretShareBrandConfig != nil && !plan.Has(license.FeatureSecretShareExternalBranding) {
		return errutil.BadRequest("Failed to update secret share branding due to plan restriction. Upgrade plan to configure custom branding.")
	}
	if patch.RequireGatewayPools != nil && *patch.RequireGatewayPools && !plan.Has(license.FeatureGatewayPool) {
		return errutil.BadRequest("Failed to require gateway pools due to plan restriction. Upgrade to Infisical Enterprise to use gateway pools.")
	}
	if patch.EnforceMfa == nil && patch.AllowedMfaMethods == nil {
		return nil
	}
	if !plan.Has(license.FeatureEnforceMfa) {
		return errutil.BadRequest("Failed to enforce user MFA due to plan restriction. Upgrade plan to enforce/un-enforce MFA.")
	}
	before, err := s.deps.Store.FindOrganizationSettings(ctx, id)
	if err != nil {
		return err
	}
	enforced := before != nil && before.EnforceMfa
	if patch.EnforceMfa != nil {
		enforced = *patch.EnforceMfa
	}
	methods := patch.AllowedMfaMethods
	if methods == nil && before != nil {
		methods = before.AllowedMfaMethods
	}
	allowsEmail := slices.Contains(methods, "email") || (!slices.Contains(methods, "totp") && !slices.Contains(methods, "webauthn"))
	if enforced && allowsEmail && !s.deps.SMTPConfigured {
		return errutil.BadRequest("Email MFA codes need SMTP, which is not configured for this instance. Remove Email from the allowed MFA methods or configure SMTP.")
	}
	return nil
}

func (s *Service) saveSettings(ctx context.Context, id uuid.UUID, patch *models.SettingsPatch, plan *license.Plan) (*models.View, error) {
	if patch.McpEnabled != nil {
		org, err := s.deps.Store.Find(ctx, id, pgtx.Replica)
		if err != nil {
			return nil, err
		}
		if org != nil && org.IsSubOrg() && org.RootID() != org.ID() {
			return nil, errutil.BadRequest("MCP access can only be turned on or off in the parent organization. Switch to the parent organization and try again.")
		}
	}
	if patch.Slug != nil {
		existing, err := s.deps.Store.FindRootOrganizationBySlug(ctx, *patch.Slug)
		if err != nil {
			return nil, err
		}
		if existing != nil && existing.ID() != id {
			return nil, errutil.BadRequest("Organization with slug %s already exists", *patch.Slug)
		}
	}
	if patch.DefaultMembershipRole != nil && !orgpermission.IsBuiltInRole(*patch.DefaultMembershipRole) {
		if !plan.Has(license.FeatureRbac) {
			return nil, errutil.BadRequest("Failed to set custom default role due to plan RBAC restriction. Upgrade plan to set custom default org membership role.")
		}
		roleID, err := s.deps.SettingsRoles.FindCustomOrgRoleID(ctx, id, *patch.DefaultMembershipRole)
		if err != nil {
			return nil, err
		}
		if roleID == nil {
			return nil, errutil.NotFound("Organization role with slug '%s' not found", *patch.DefaultMembershipRole).WithName("UpdateOrg")
		}
		resolved := roleID.String()
		patch.DefaultMembershipRole = &resolved
	}
	view, err := s.deps.Store.UpdateSettings(ctx, id, patch)
	if err != nil {
		return nil, err
	}
	if view == nil {
		return nil, errutil.NotFound("Organization with ID '%s' not found", id)
	}
	if patch.AllowCrossProjectSecretSharing != nil {
		if err := s.deps.SettingsCache.InvalidateOrgProjects(ctx, id); err != nil {
			return nil, err
		}
	}
	return view, nil
}

func (s *Service) DeleteOrganization(ctx context.Context, actor *auth.Identity, id uuid.UUID, authorization, userAgent string) (*models.View, ReplacementSession, error) {
	permission, err := s.deps.Permission.GetOrgPermission(ctx, actor, id, orgpermission.ScopeAny)
	if err != nil {
		return nil, ReplacementSession{}, err
	}
	if !permission.HasRole(orgpermission.RoleAdmin) {
		return nil, ReplacementSession{}, errutil.Forbidden("Insufficient privileges").WithName("DeleteOrganizationById")
	}
	if authorization == "" {
		return nil, ReplacementSession{}, errutil.Unauthorized("You are not allowed to access this resource").WithName("Authorization header not set on request.")
	}
	if userAgent == "" {
		return nil, ReplacementSession{}, errutil.BadRequest("The request was invalid").WithName("User agent not set on request.")
	}
	if s.deps.DeletionSessions == nil || s.deps.DeletionEffects == nil {
		return nil, ReplacementSession{}, errutil.NotImplemented("Organization deletion requires session issuance and deletion cleanup").WithShownMessage()
	}
	issue, err := s.deps.DeletionSessions.PrepareReplacementSession(ctx, actor, authorization, userAgent)
	if err != nil {
		return nil, ReplacementSession{}, err
	}
	view, err := s.deleteOrganization(ctx, id)
	if err != nil {
		return nil, ReplacementSession{}, err
	}
	session, err := issue(ctx)
	return view, session, err
}

func (s *Service) deleteOrganization(ctx context.Context, id uuid.UUID) (*models.View, error) {
	if err := s.deps.DeletionEffects.CleanupOrganization(ctx, id); err != nil {
		return nil, err
	}
	var view *models.View
	err := s.deps.Tx.Run(ctx, func(ctx context.Context, st store.Store, tx *pgtx.Tx) error {
		var err error
		view, err = st.Delete(ctx, id)
		if err != nil {
			return err
		}
		if view == nil {
			return errutil.NotFound("Organization with ID '%s' not found", id)
		}
		return s.deps.DeletionEffects.OrganizationDeleted(ctx, tx, id, view.RootOrgID)
	})
	return view, err
}
