// Package service manages an organization's custom roles and answers which permissions the actor holds
// there. Access Control stores the roles; this package decides who may manage them, what the plan
// allows, and what a sub-organization's roles may grant. Built-in roles are not stored: they come from
// orgpermission with fixed placeholder ids.
package service

import (
	"context"
	"fmt"
	"log/slog"
	"time"

	"github.com/google/uuid"

	accesscontrol "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	accesscontrolservice "github.com/infisical/api/internal/domain/platform/accesscontrol/service"
	license "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/domain/platform/organizations/orgpermission"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
)

type Permissions interface {
	GetOrgPermission(ctx context.Context, actor *auth.Identity, orgID uuid.UUID, scope orgpermission.ActionScope) (*orgpermission.Permission, error)
}

type Roles interface {
	Create(ctx context.Context, in accesscontrolservice.CreateRoleInput) (*accesscontrol.Role, error)
	Update(ctx context.Context, owner accesscontrol.RoleOwner, roleID uuid.UUID, changes accesscontrol.RoleChanges) (*accesscontrol.Role, error)
	Delete(ctx context.Context, owner accesscontrol.RoleOwner, roleID uuid.UUID) (*accesscontrol.Role, error)
	List(ctx context.Context, owner accesscontrol.RoleOwner) ([]*accesscontrol.Role, error)
	FindByID(ctx context.Context, owner accesscontrol.RoleOwner, roleID uuid.UUID) (*accesscontrol.Role, error)
	FindBySlug(ctx context.Context, owner accesscontrol.RoleOwner, slug string) (*accesscontrol.Role, error)
}

type Plans interface {
	GetPlan(ctx context.Context, orgID string) *license.Plan
	GetResourceLimits(ctx context.Context, rootOrgID string) license.ResourceLimits
}

// ExternalGroupRoleMappings reports whether a User Federation group mapping assigns the role.
type ExternalGroupRoleMappings interface {
	IsRoleMapped(ctx context.Context, orgID, roleID uuid.UUID) (bool, error)
}

type Deps struct {
	Permissions Permissions
	Roles       Roles
	Plans       Plans
	Mappings    ExternalGroupRoleMappings
	Now         func() time.Time
}

type Service struct {
	deps   *Deps
	logger *slog.Logger
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	if deps.Now == nil {
		deps.Now = time.Now
	}
	return &Service{deps: deps, logger: logger}
}

// View is a role as the role routes return it, custom or built-in.
type View struct {
	ID          uuid.UUID
	Name        string
	Slug        string
	Description *string
	OrgID       uuid.UUID
	Permissions []casl.Rule
	CreatedAt   time.Time
	UpdatedAt   time.Time
}

func customView(role *accesscontrol.Role) (*View, error) {
	rules, err := role.Rules()
	if err != nil {
		return nil, errutil.InternalServer("Failed to read role permissions").WithErrf("orgrole.customView(roleId=%s): %w", role.ID(), err)
	}
	rec := role.Record()
	return &View{
		ID: rec.ID, Name: rec.Name, Slug: rec.Slug, Description: rec.Description, OrgID: rec.Owner.OrgID,
		Permissions: rules, CreatedAt: rec.CreatedAt, UpdatedAt: rec.UpdatedAt,
	}, nil
}

func builtInView(role orgpermission.BuiltInRole) *View {
	description := role.Description
	return &View{
		ID: role.ID, Name: role.Name, Slug: role.Slug, Description: &description, OrgID: role.OrgID,
		Permissions: role.Permissions, CreatedAt: role.CreatedAt, UpdatedAt: role.UpdatedAt,
	}
}

func isSubOrg(actor *auth.Identity) bool {
	return orgpermission.Level{OrgID: actor.OrgID, RootOrgID: actor.RootOrgID}.IsSubOrg()
}

func (s *Service) assertAllowed(ctx context.Context, actor *auth.Identity, action string) error {
	permission, err := s.deps.Permissions.GetOrgPermission(ctx, actor, actor.OrgID, orgpermission.ScopeAny)
	if err != nil {
		return err
	}
	return permission.Assert(action, orgpermission.SubjectRole, nil)
}

type CreateInput struct {
	Slug        string
	Name        string
	Description *string
	Rules       []casl.Rule
}

func (s *Service) CreateRole(ctx context.Context, actor *auth.Identity, in CreateInput) (*View, error) {
	if isSubOrg(actor) {
		if err := orgpermission.AssertAllowedInSubOrg(in.Rules); err != nil {
			return nil, err
		}
	}
	if err := s.assertAllowed(ctx, actor, orgpermission.OrgActionCreate); err != nil {
		return nil, err
	}
	err := s.deps.Plans.GetPlan(ctx, actor.OrgID.String()).AssertWithMessage(license.FeatureRbac,
		"Failed to create custom role due to plan RBAC restriction. Upgrade to Infisical Enterprise plan to create custom roles.")
	if err != nil {
		return nil, err
	}
	limits := s.deps.Plans.GetResourceLimits(ctx, actor.RootOrgID.String())
	var countCap *accesscontrolservice.RoleCountCap
	if limits.Max(license.ResourceOrgRolesPerOrg) != nil {
		countCap = &accesscontrolservice.RoleCountCap{
			RootOrgID: actor.RootOrgID,
			AssertWithin: func(used int) error {
				return limits.AssertWithin(license.ResourceOrgRolesPerOrg, used, 1, func(limitMax int) string {
					return fmt.Sprintf("Your organization and its sub-organizations already have the maximum of %d custom organization roles. Delete roles you no longer use before creating another.", limitMax)
				})
			},
		}
	}
	role, err := s.deps.Roles.Create(ctx, accesscontrolservice.CreateRoleInput{
		Owner: accesscontrol.OrgRoles(actor.OrgID), Name: in.Name, Slug: in.Slug, Description: in.Description,
		Rules: in.Rules, CountCap: countCap,
	})
	if err != nil {
		return nil, err
	}
	return customView(role)
}

// UpdateInput leaves a nil field unchanged. ClearDescription sets the description to null.
type UpdateInput struct {
	Slug             *string
	Name             *string
	Description      *string
	ClearDescription bool
	Rules            []casl.Rule
	ReplaceRules     bool
}

func (s *Service) UpdateRole(ctx context.Context, actor *auth.Identity, roleID string, in UpdateInput) (*View, error) {
	if isSubOrg(actor) && in.ReplaceRules {
		if err := orgpermission.AssertAllowedInSubOrg(in.Rules); err != nil {
			return nil, err
		}
	}
	if err := s.assertAllowed(ctx, actor, orgpermission.OrgActionEdit); err != nil {
		return nil, err
	}
	err := s.deps.Plans.GetPlan(ctx, actor.OrgID.String()).AssertWithMessage(license.FeatureRbac,
		"Failed to update custom role due to plan RBAC restriction. Upgrade to Infisical Enterprise plan to update custom roles.")
	if err != nil {
		return nil, err
	}
	id, err := uuid.Parse(roleID)
	if err != nil {
		return nil, errutil.NotFound("Role with %s not found", roleID)
	}
	changes := accesscontrol.RoleChanges{Name: in.Name, Slug: in.Slug, Description: in.Description, ClearDescription: in.ClearDescription}
	if in.ReplaceRules {
		changes.Rules = in.Rules
		if changes.Rules == nil {
			changes.Rules = []casl.Rule{}
		}
	}
	role, err := s.deps.Roles.Update(ctx, accesscontrol.OrgRoles(actor.OrgID), id, changes)
	if err != nil {
		return nil, err
	}
	return customView(role)
}

// DeleteRole returns the role as it was.
func (s *Service) DeleteRole(ctx context.Context, actor *auth.Identity, roleID string) (*View, error) {
	if err := s.assertAllowed(ctx, actor, orgpermission.OrgActionDelete); err != nil {
		return nil, err
	}
	id, err := uuid.Parse(roleID)
	if err != nil {
		return nil, errutil.NotFound("Role with %s not found", roleID)
	}
	mapped, err := s.deps.Mappings.IsRoleMapped(ctx, actor.OrgID, id)
	if err != nil {
		return nil, err
	}
	if mapped {
		return nil, errutil.BadRequest("Cannot delete role assigned to external group organization role mapping. Please re-assign external mapping and try again.")
	}
	role, err := s.deps.Roles.Delete(ctx, accesscontrol.OrgRoles(actor.OrgID), id)
	if err != nil {
		return nil, err
	}
	return customView(role)
}

// ListRoles lists the built-in roles first, then the org's custom roles.
func (s *Service) ListRoles(ctx context.Context, actor *auth.Identity) ([]*View, error) {
	if err := s.assertAllowed(ctx, actor, orgpermission.OrgActionRead); err != nil {
		return nil, err
	}
	custom, err := s.deps.Roles.List(ctx, accesscontrol.OrgRoles(actor.OrgID))
	if err != nil {
		return nil, err
	}
	var views []*View
	for _, role := range orgpermission.BuiltInRoles(actor.OrgID, s.deps.Now()) {
		views = append(views, builtInView(role))
	}
	for _, role := range custom {
		view, err := customView(role)
		if err != nil {
			return nil, err
		}
		views = append(views, view)
	}
	return views, nil
}

func (s *Service) GetRoleByID(ctx context.Context, actor *auth.Identity, roleID string) (*View, error) {
	if err := s.assertAllowed(ctx, actor, orgpermission.OrgActionRead); err != nil {
		return nil, err
	}
	for _, role := range orgpermission.BuiltInRoles(actor.OrgID, s.deps.Now()) {
		if role.ID.String() == roleID {
			return builtInView(role), nil
		}
	}
	id, err := uuid.Parse(roleID)
	if err != nil {
		return nil, errutil.NotFound("Role with id %s not found", roleID)
	}
	role, err := s.deps.Roles.FindByID(ctx, accesscontrol.OrgRoles(actor.OrgID), id)
	if err != nil {
		return nil, err
	}
	if role == nil {
		return nil, errutil.NotFound("Role with id %s not found", roleID)
	}
	return customView(role)
}

func (s *Service) GetRoleBySlug(ctx context.Context, actor *auth.Identity, slug string) (*View, error) {
	if err := s.assertAllowed(ctx, actor, orgpermission.OrgActionRead); err != nil {
		return nil, err
	}
	if orgpermission.IsBuiltInRole(slug) {
		for _, role := range orgpermission.BuiltInRoles(actor.OrgID, s.deps.Now()) {
			if role.Slug == slug {
				return builtInView(role), nil
			}
		}
	}
	role, err := s.deps.Roles.FindBySlug(ctx, accesscontrol.OrgRoles(actor.OrgID), slug)
	if err != nil {
		return nil, err
	}
	if role == nil {
		return nil, errutil.NotFound("Role with slug %s not found", slug)
	}
	return customView(role)
}

// HeldMembership is one membership the actor's org permission was built from, with its active roles.
type HeldMembership struct {
	ID    uuid.UUID
	Roles []string
}

// HeldPermissions is what the actor may do at its organization.
type HeldPermissions struct {
	// Packed are the actor's rules in the packed form clients unpack.
	Packed      []byte
	Memberships []HeldMembership
}

func (s *Service) GetPermissions(ctx context.Context, actor *auth.Identity) (*HeldPermissions, error) {
	permission, err := s.deps.Permissions.GetOrgPermission(ctx, actor, actor.OrgID, orgpermission.ScopeAny)
	if err != nil {
		return nil, err
	}
	packed, err := casl.PackRules(permission.Rules())
	if err != nil {
		return nil, errutil.InternalServer("Failed to pack permissions").WithErrf("orgrole.GetPermissions(orgId=%s): %w", actor.OrgID, err)
	}
	now := s.deps.Now()
	held := &HeldPermissions{Packed: packed, Memberships: []HeldMembership{}}
	for _, membership := range permission.Memberships() {
		roles := []string{}
		for _, role := range membership.ActiveRoles(now) {
			roles = append(roles, role.Record().Role)
		}
		held.Memberships = append(held.Memberships, HeldMembership{ID: membership.ID(), Roles: roles})
	}
	return held, nil
}
