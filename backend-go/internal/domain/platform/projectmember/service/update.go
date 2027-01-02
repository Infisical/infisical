package service

import (
	"context"
	"slices"
	"time"

	"github.com/google/uuid"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	license "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/domain/platform/projectmember/models"
	"github.com/infisical/api/internal/domain/platform/projectmember/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type UpdatePermission interface {
	GetProjectRules(ctx context.Context, actor *auth.Identity, projectID string) (*casl.Ability, error)
	ResolveMemberRoles(ctx context.Context, scope *models.Project, slugs []string, ignoreMissing bool) ([]casl.RolePermission, access.CustomRoleIDs, error)
}

type UpdatePlan interface {
	ProjectPlan(ctx context.Context, orgID uuid.UUID) *license.Plan
}

type UpdateEffects interface {
	RecordRoleUpdate(ctx context.Context, actor *auth.Identity, projectID string, userID uuid.UUID, slugs []string)
}

type UpdateDeps struct {
	Permission UpdatePermission
	Plan       UpdatePlan
	Effects    UpdateEffects
	Tx         pgtx.Runner[store.Store]
}

var builtInProjectRoles = []string{project.RoleAdmin, project.RoleMember, project.RoleViewer, project.RoleNoAccess,
	project.RoleKmsCryptographicOperator, project.RoleCustom, "iac-operator", "iac-planner"}

func (s *Service) UpdateRoles(ctx context.Context, actor *auth.Identity, projectID, membershipID string, roles []access.RoleInput, canonical bool) (*access.Membership, error) {
	userID, err := s.memberUserID(ctx, actor, membershipID)
	if err != nil {
		return nil, err
	}
	deps := s.deps.Update
	rules, err := deps.Permission.GetProjectRules(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	if err := rules.Assert(project.MemberActionEdit.Name(), project.SubMember, nil); err != nil {
		return nil, err
	}
	scope, err := s.deps.Store.FindProject(ctx, projectID)
	if err != nil {
		return nil, err
	}
	if scope == nil {
		return nil, errutil.NotFound("Project with ID '%s' not found", projectID)
	}
	if err := scope.AssertAllowsRoles(roles); err != nil {
		return nil, err
	}
	user, err := s.deps.Store.FindUser(ctx, userID)
	if err != nil {
		return nil, err
	}
	if user == nil {
		return nil, errutil.NotFound("User not found for project membership update")
	}
	current, err := s.deps.Store.FindDirectMembership(ctx, scope.Scope(), userID)
	if err != nil {
		return nil, err
	}
	now := time.Now().UTC()
	var heldSlugs []string
	if current != nil {
		heldSlugs = current.BoundedRoleSlugs(now)
	}
	held, _, err := deps.Permission.ResolveMemberRoles(ctx, scope, heldSlugs, true)
	if err != nil {
		return nil, err
	}
	bounds := casl.BoundsCheck{Actions: []string{project.MemberActionAssignRole.Name(), project.MemberActionGrantPrivileges.Name()},
		Subject: project.SubMember, Message: "Failed to change the roles of a more privileged user"}
	if user.Email != nil && *user.Email != "" {
		bounds.Fields = map[string]any{"userEmail": *user.Email}
	}
	checker := casl.NewActorPermission(rules, scope.NewPrivilegeSystem)
	if err := checker.AssertOutranks(bounds, held); err != nil {
		return nil, err
	}
	slugs := make([]string, 0, len(roles))
	bounded := make([]string, 0, len(roles))
	for _, role := range roles {
		slugs = append(slugs, role.Role)
		if role.Role != project.RoleNoAccess {
			bounded = append(bounded, role.Role)
		}
	}
	requested, customIDs, err := deps.Permission.ResolveMemberRoles(ctx, scope, bounded, false)
	if err != nil {
		return nil, err
	}
	bounds.Message = "Failed to update user project membership"
	if err := checker.AssertCanGrant(bounds, requested); err != nil {
		return nil, err
	}
	custom := slices.ContainsFunc(slugs, func(slug string) bool { return !slices.Contains(builtInProjectRoles, slug) })
	if err := access.AssertPlanAllowsRoles(access.ActorUser, roles, builtInProjectRoles, custom && deps.Plan.ProjectPlan(ctx, scope.OrgID).Has(license.FeatureRbac)); err != nil {
		return nil, err
	}
	if err := access.AssertValidRoles(access.ActorUser, roles); err != nil {
		return nil, err
	}
	if scope.Type == "secret-manager" && slices.ContainsFunc(roles, func(role access.RoleInput) bool { return role.IsTemporary }) &&
		!deps.Plan.ProjectPlan(ctx, scope.OrgID).Allows(license.ProductSecretsTemporaryAccess) {
		return nil, errutil.BadRequest("Temporary access is not available on your current plan. Please upgrade to continue.")
	}
	if current == nil {
		return nil, errutil.BadRequest("User doesn't have membership")
	}

	var updated *access.Membership
	err = deps.Tx.Run(ctx, func(ctx context.Context, st store.Store, _ *pgtx.Tx) error {
		if err := st.LockProjectAdmin(ctx, projectID); err != nil {
			return err
		}
		fresh, err := st.FindDirectMembership(ctx, scope.Scope(), userID)
		if err != nil {
			return err
		}
		if fresh == nil || fresh.ID() != current.ID() {
			return errutil.BadRequest("User doesn't have membership")
		}
		if !slices.Equal(fresh.BoundedRoleSlugs(now), heldSlugs) {
			return errutil.Conflict("User membership changed. Retry the request.")
		}
		hadAdmin := hasAdmin(fresh, now)
		if err := fresh.ChangeRoles(roles, customIDs, now); err != nil {
			return err
		}
		if label := scope.RetainedAdminLabel(); label != "" && hadAdmin && !hasAdmin(fresh, now) {
			others, err := st.CountAdminHolders(ctx, scope.Scope(), []uuid.UUID{fresh.ID()}, now)
			if err != nil {
				return err
			}
			if others == 0 {
				return errutil.BadRequest("%s must keep at least one admin", label)
			}
		}
		updated, err = st.SaveMembership(ctx, fresh)
		return err
	})
	if err != nil {
		return nil, err
	}
	if canonical {
		deps.Effects.RecordRoleUpdate(ctx, actor, projectID, userID, slugs)
	}
	return updated, nil
}

func hasAdmin(member *access.Membership, now time.Time) bool {
	return member.IsActive() && slices.ContainsFunc(member.Record().Roles, func(role access.RoleAssignmentRecord) bool {
		return role.Role == project.RoleAdmin && (!role.IsTemporary || role.TemporaryAccessEndTime != nil && role.TemporaryAccessEndTime.After(now))
	})
}
