package server

import (
	"context"

	"github.com/google/uuid"

	accesscontrolmodels "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	accesscontrolservice "github.com/infisical/api/internal/domain/platform/accesscontrol/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/permission/casl"
	orgpermission "github.com/infisical/api/internal/platform/permission/org"
)

// The org permission boundary of the identity routes, built as the TS OrgPermission builds it: built-in
// roles by their rule tables, a custom role or privilege by its own packed rules.
// TODO(port): organizations — replace with its org permission service (getOrgPermission, getGrantPermissions).

func orgGrantRules(grant orgRole) ([]casl.Rule, error) {
	if grant.Role != orgpermission.RoleCustom {
		return orgpermission.BuiltInRoleRules(grant.Role), nil
	}
	if grant.Permissions == nil {
		return nil, nil
	}
	return casl.UnpackRules([]byte(*grant.Permissions))
}

func orgAbility(rules []casl.Rule, identity casl.TemplateIdentity) (*casl.Ability, error) {
	interpolated, err := casl.Interpolate(rules, identity)
	if err != nil {
		return nil, errutil.InternalServer("Failed to load permission rules").WithErrf("orgAbility: %w", err)
	}
	ability, err := casl.NewAbility(interpolated)
	if err != nil {
		return nil, errutil.InternalServer("Failed to load permission rules").WithErrf("orgAbility: %w", err)
	}
	return ability, nil
}

// actorOrgPermission is the actor's org permission on the legacy privilege system: every active grant merged.
func actorOrgPermission(actor *auth.Identity, grants []orgRole) (*casl.ActorPermission, error) {
	sets := make([][]casl.Rule, 0, len(grants))
	for _, grant := range grants {
		rules, err := orgGrantRules(grant)
		if err != nil {
			return nil, errutil.InternalServer("Failed to load permission rules").WithErrf("actorOrgPermission: %w", err)
		}
		sets = append(sets, rules)
	}
	ability, err := orgAbility(casl.MergeRules(sets...), casl.TemplateIdentity{ID: actor.ActorID.String()})
	if err != nil {
		return nil, err
	}
	return casl.NewActorPermission(ability, false), nil
}

// identityOrgGrantPermissions is what each distinct active org grant of the identity gives, no-access left
// out, as getGrantPermissions returns it.
func identityOrgGrantPermissions(ctx context.Context, service *permission.Service, orgID uuid.UUID, identityID, identityName string) ([]casl.RolePermission, error) {
	identityUUID, err := uuid.Parse(identityID)
	if err != nil {
		return nil, nil
	}
	grants, _, err := service.ListOrgGrants(ctx, auth.ActorTypeIdentity, identityUUID, orgID)
	if err != nil {
		return nil, err
	}
	var out []casl.RolePermission
	seen := map[string]bool{}
	for _, grant := range grants {
		if grant.Role == orgpermission.RoleNoAccess {
			continue
		}
		key := grant.Role
		if grant.Permissions != nil {
			key += ":" + *grant.Permissions
		}
		if seen[key] {
			continue
		}
		seen[key] = true
		rules, err := orgGrantRules(grant)
		if err != nil {
			return nil, errutil.InternalServer("Failed to load permission rules").WithErrf("identityOrgGrantPermissions: %w", err)
		}
		interpolated, err := casl.InterpolateStored(rules, casl.TemplateIdentity{ID: identityID, Username: identityName})
		if err != nil {
			return nil, errutil.InternalServer("Failed to load permission rules").WithErrf("identityOrgGrantPermissions: %w", err)
		}
		ability, err := casl.NewAbility(interpolated)
		if err != nil {
			return nil, errutil.InternalServer("Failed to load permission rules").WithErrf("identityOrgGrantPermissions: %w", err)
		}
		slug := ""
		if grant.Role != orgpermission.RoleCustom {
			slug = grant.Role
		}
		out = append(out, casl.RolePermission{Permission: ability, RoleSlug: slug})
	}
	return out, nil
}

// orgRolePermission is what one org role slug grants: a built-in role by its rules, any other slug as one of
// the org's custom roles, which must exist.
func orgRolePermission(ctx context.Context, roles *accesscontrolservice.Roles, orgID uuid.UUID, slug string) (casl.RolePermission, error) {
	if orgpermission.IsBuiltInRole(slug) {
		ability, err := orgAbility(orgpermission.BuiltInRoleRules(slug), casl.TemplateIdentity{})
		return casl.RolePermission{Permission: ability, RoleSlug: slug}, err
	}
	resolved, err := roles.Resolve(ctx, accesscontrolmodels.OrgRoles(orgID), []string{slug}, builtInOrgRoles, false)
	if err != nil {
		return casl.RolePermission{}, err
	}
	rules, err := resolved[0].Role.Rules()
	if err != nil {
		return casl.RolePermission{}, errutil.InternalServer("Failed to load permission rules").WithErrf("orgRolePermission(slug=%s): %w", slug, err)
	}
	ability, err := orgAbility(rules, casl.TemplateIdentity{})
	return casl.RolePermission{Permission: ability, RoleSlug: slug}, err
}
