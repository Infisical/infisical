package permission

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	accesscontrol "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/permission/project"
)

// HeldProjectRolePermissions is what each role an actor holds in a project grants now, for a privilege
// boundary against that actor. No-access and roles whose rules do not parse are skipped, as the TS
// getProjectPermissionByRoles does with ignoreUnresolvedRoles.
func (p *Service) HeldProjectRolePermissions(ctx context.Context, actorType auth.ActorType, actorID, orgID uuid.UUID, projectID string) ([]casl.RolePermission, error) {
	grants, err := p.grants.GetCachedProjectGrants(ctx, grantHolder(actorType, actorID), orgID, projectID)
	if err != nil {
		return nil, errutil.DatabaseErr("getting project permission").WithErrf("HeldProjectRolePermissions(projectId=%s, actorId=%s): %w", projectID, actorID, err)
	}
	var held []casl.RolePermission
	for _, grant := range grants.DistinctActiveRoleGrants([]string{project.RoleNoAccess}, time.Now()) {
		rules, parseErrors := buildProjectPermissionRules(rolesFromGrants([]accesscontrol.Grant{grant}))
		if len(parseErrors) > 0 {
			continue
		}
		rulesJSON, err := json.Marshal(rules)
		if err != nil {
			return nil, errutil.InternalServer("Failed to marshal permission rules").WithErrf("HeldProjectRolePermissions: %w", err)
		}
		ability, err := faithfulAbility(rulesJSON, casl.TemplateIdentity{})
		if err != nil {
			return nil, errutil.InternalServer("Failed to load permission rules").WithErrf("HeldProjectRolePermissions: %w", err)
		}
		slug, _ := grant.BuiltInSlug()
		held = append(held, casl.RolePermission{Permission: ability, RoleSlug: slug})
	}
	return held, nil
}

// ProjectRolePermissionsBySlugs is what each named project role grants, for a privilege boundary against
// a role being given: a built-in slug by its rules, any other slug as one of the project's custom roles.
// Slugs that name no role are skipped.
func (p *Service) ProjectRolePermissionsBySlugs(ctx context.Context, projectID string, slugs []string) ([]casl.RolePermission, error) {
	var out []casl.RolePermission
	for _, slug := range slugs {
		role := roleWithPermissions{Role: slug}
		if !isBuiltInProjectRole(slug) {
			var permissions *string
			err := p.db.Replica().QueryRow(ctx, `SELECT permissions::text FROM roles WHERE "projectId" = @projectId AND slug = @slug`,
				pgx.NamedArgs{"projectId": projectID, "slug": slug}).Scan(&permissions)
			if errors.Is(err, pgx.ErrNoRows) {
				continue
			}
			if err != nil {
				return nil, errutil.DatabaseErr("Find project role").WithErrf("ProjectRolePermissionsBySlugs(projectId=%s, slug=%s): %w", projectID, slug, err)
			}
			role = roleWithPermissions{Role: project.RoleCustom, Permissions: permissions}
		}
		rules, parseErrors := buildProjectPermissionRules([]roleWithPermissions{role})
		if len(parseErrors) > 0 {
			continue
		}
		rulesJSON, err := json.Marshal(rules)
		if err != nil {
			return nil, errutil.InternalServer("Failed to marshal permission rules").WithErrf("ProjectRolePermissionsBySlugs: %w", err)
		}
		ability, err := faithfulAbility(rulesJSON, casl.TemplateIdentity{})
		if err != nil {
			return nil, errutil.InternalServer("Failed to load permission rules").WithErrf("ProjectRolePermissionsBySlugs: %w", err)
		}
		out = append(out, casl.RolePermission{Permission: ability, RoleSlug: slug})
	}
	return out, nil
}

func isBuiltInProjectRole(slug string) bool {
	switch slug {
	case project.RoleAdmin, project.RoleMember, project.RoleViewer, project.RoleNoAccess, project.RoleKmsCryptographicOperator:
		return true
	}
	return false
}
