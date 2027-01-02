package service

import (
	"context"
	"fmt"
	"slices"
	"time"

	"github.com/google/uuid"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/group/models"
	"github.com/infisical/api/internal/domain/platform/group/store"
	license "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const (
	ProjectGroupCreate Action = "create"
	ProjectGroupUpdate Action = "edit"
	ProjectGroupDelete Action = "delete"
)

var builtInProjectRoles = []string{
	project.RoleAdmin, project.RoleMember, project.RoleViewer, project.RoleNoAccess, project.RoleKmsCryptographicOperator,
	project.RoleCustom, "iac-operator", "iac-planner",
}

type ProjectWritePermission interface {
	GetProjectRules(ctx context.Context, actor *auth.Identity, projectID string) (*casl.Ability, error)
	ResolveProjectRoles(ctx context.Context, scope *models.ProjectScope, slugs []string, ignoreMissing bool) ([]casl.RolePermission, access.CustomRoleIDs, error)
}

type ProjectWritePolicy interface {
	ProjectPlan(ctx context.Context, orgID uuid.UUID) *license.Plan
	ProjectResourceLimits(ctx context.Context, orgID uuid.UUID) license.ResourceLimits
}

type ProjectWriteEffects interface {
	AssertNotApprover(ctx context.Context, projectID string, groupID uuid.UUID) error
	CleanupProjectGroup(ctx context.Context, tx *pgtx.Tx, member *access.Membership) error
	RecordProjectGroup(ctx context.Context, actor *auth.Identity, action Action, projectID string, group *models.OrgGroup, roles []access.RoleInput, legacy bool)
}

type ProjectWriteDeps struct {
	Permission ProjectWritePermission
	Policy     ProjectWritePolicy
	Effects    ProjectWriteEffects
	Tx         pgtx.Runner[store.Store]
}

type ProjectGroupChange struct {
	ProjectID string
	Group     string
	Roles     []access.RoleInput
	Legacy    bool
}

type ProjectGroupResult struct {
	Membership *access.Membership
	Full       *models.ProjectMembership
}

func (s *Service) CreateProjectGroup(ctx context.Context, actor *auth.Identity, in ProjectGroupChange) (*ProjectGroupResult, error) {
	if in.Legacy {
		id, err := uuid.Parse(in.Group)
		if err != nil || id.Version() != 4 {
			ids, err := s.deps.Store.FindGroupNamesakes(ctx, actor.OrgID, in.Group)
			if err != nil {
				return nil, err
			}
			switch len(ids) {
			case 0:
				return nil, errutil.NotFound("Failed to find group with name %s", in.Group)
			case 1:
				in.Group = ids[0].String()
			default:
				return nil, errutil.BadRequest("Multiple groups with name '%s' are visible in this organization. Use the group ID instead.", in.Group)
			}
		}
	}
	if err := access.AssertValidRoles(access.ActorGroup, in.Roles); err != nil {
		return nil, err
	}
	if err := s.assertProjectTemporaryAccess(ctx, in.ProjectID, in.Roles); err != nil {
		return nil, err
	}
	return s.changeProjectGroup(ctx, actor, in, ProjectGroupCreate)
}

func (s *Service) UpdateProjectGroup(ctx context.Context, actor *auth.Identity, in ProjectGroupChange) (*ProjectGroupResult, error) {
	return s.changeProjectGroup(ctx, actor, in, ProjectGroupUpdate)
}

func (s *Service) DeleteProjectGroup(ctx context.Context, actor *auth.Identity, in ProjectGroupChange) (*ProjectGroupResult, error) {
	return s.changeProjectGroup(ctx, actor, in, ProjectGroupDelete)
}

func (s *Service) changeProjectGroup(ctx context.Context, actor *auth.Identity, in ProjectGroupChange, action Action) (*ProjectGroupResult, error) {
	deps := s.deps.ProjectWrite
	ability, err := deps.Permission.GetProjectRules(ctx, actor, in.ProjectID)
	if err != nil {
		return nil, err
	}
	if err := ability.Assert(string(action), project.SubGroups, nil); err != nil {
		return nil, err
	}
	scope, err := s.projectScope(ctx, in.ProjectID)
	if err != nil {
		return nil, err
	}
	if action != ProjectGroupDelete {
		if err := scope.AssertAllowsRoles(in.Roles); err != nil {
			return nil, err
		}
	}
	groupID, err := uuid.Parse(in.Group)
	if err != nil {
		return nil, errutil.BadRequest("Group details not found")
	}
	var group *models.OrgGroup
	if action == ProjectGroupDelete {
		group, err = s.deps.Store.FindGroupDetails(ctx, groupID)
	} else {
		group, _, err = s.deps.Store.FindOrgGroupWithRoles(ctx, actor.OrgID, groupID)
		if err == nil && group == nil {
			return nil, errutil.BadRequest("Group %s is missing organization membership", groupID)
		}
	}
	if err != nil {
		return nil, err
	}
	if group == nil {
		return nil, errutil.BadRequest("Group details not found")
	}

	checker := casl.NewActorPermission(ability, scope.NewPrivilegeSystem)
	bounds := casl.BoundsCheck{Actions: []string{"assign-role", "grant-privileges"}, Subject: project.SubGroups, Fields: map[string]any{"groupName": group.Name}}
	var current *access.Membership
	now := time.Now().UTC()
	if action != ProjectGroupCreate {
		current, err = s.deps.Store.FindGroupProjectMember(ctx, scope.Scope(), groupID)
		if err != nil {
			return nil, err
		}
		var heldSlugs []string
		if current != nil {
			heldSlugs = current.BoundedRoleSlugs(now)
		}
		held, _, err := deps.Permission.ResolveProjectRoles(ctx, scope, heldSlugs, true)
		if err != nil {
			return nil, err
		}
		bounds.Message = "Failed to change the roles of a more privileged group"
		if action == ProjectGroupDelete {
			bounds.Actions = []string{"delete"}
			bounds.Message = "Failed to remove a more privileged group from the project"
		}
		if err := checker.AssertOutranks(bounds, held); err != nil {
			return nil, err
		}
	}
	var customIDs access.CustomRoleIDs
	var limits license.ResourceLimits
	if action != ProjectGroupDelete {
		slugs := make([]string, 0, len(in.Roles))
		for _, role := range in.Roles {
			if role.Role != project.RoleNoAccess {
				slugs = append(slugs, role.Role)
			}
		}
		requested, ids, err := deps.Permission.ResolveProjectRoles(ctx, scope, slugs, false)
		if err != nil {
			return nil, err
		}
		customIDs = ids
		bounds.Message = "Failed to create group project membership"
		if action == ProjectGroupUpdate {
			bounds.Message = "Failed to update group project membership"
		}
		if err := checker.AssertCanGrant(bounds, requested); err != nil {
			return nil, err
		}
		if err := s.assertProjectRolePlan(ctx, scope.OrgID, in.Roles); err != nil {
			return nil, err
		}
		if action == ProjectGroupUpdate {
			if err := access.AssertValidRoles(access.ActorGroup, in.Roles); err != nil {
				return nil, err
			}
			if err := s.assertProjectTemporaryAccess(ctx, in.ProjectID, in.Roles); err != nil {
				return nil, err
			}
		} else {
			limits = deps.Policy.ProjectResourceLimits(ctx, actor.OrgID)
		}
	}
	if action != ProjectGroupCreate && current == nil {
		return nil, errutil.BadRequest("Group doesn't have membership")
	}
	if action == ProjectGroupDelete {
		if groupID == actor.ActorID {
			return nil, errutil.BadRequest("You can't delete your own membership")
		}
		if err := deps.Effects.AssertNotApprover(ctx, in.ProjectID, groupID); err != nil {
			return nil, err
		}
	}

	var result ProjectGroupResult
	err = deps.Tx.Run(ctx, func(ctx context.Context, st store.Store, tx *pgtx.Tx) error {
		var err error
		result.Membership, err = s.writeProjectGroup(ctx, st, tx, scope, action, groupID, current, in.Roles, customIDs, limits, now)
		return err
	})
	if err != nil {
		return nil, err
	}
	if action != ProjectGroupUpdate {
		s.deps.IdentityWrite.Effects.EmitIdentityUsage(ctx, actor.OrgID)
	}
	if action == ProjectGroupCreate && !in.Legacy {
		result.Full, err = s.GetProjectMembership(ctx, actor, in.ProjectID, in.Group)
		if err != nil {
			return nil, err
		}
	}
	deps.Effects.RecordProjectGroup(ctx, actor, action, in.ProjectID, group, in.Roles, in.Legacy)
	return &result, nil
}

func (s *Service) projectScope(ctx context.Context, projectID string) (*models.ProjectScope, error) {
	scope, err := s.deps.Store.FindProjectScope(ctx, projectID)
	if err == nil && scope == nil {
		return nil, errutil.NotFound("Project with ID '%s' not found", projectID)
	}
	return scope, err
}

func (s *Service) assertProjectTemporaryAccess(ctx context.Context, projectID string, roles []access.RoleInput) error {
	if !slices.ContainsFunc(roles, func(role access.RoleInput) bool { return role.IsTemporary }) {
		return nil
	}
	scope, err := s.projectScope(ctx, projectID)
	if err != nil {
		return err
	}
	if scope.Type == "secret-manager" && !s.deps.ProjectWrite.Policy.ProjectPlan(ctx, scope.OrgID).Allows(license.ProductSecretsTemporaryAccess) {
		return errutil.BadRequest("Temporary access is not available on your current plan. Please upgrade to continue.")
	}
	return nil
}

func (s *Service) assertProjectRolePlan(ctx context.Context, orgID uuid.UUID, roles []access.RoleInput) error {
	custom := slices.ContainsFunc(roles, func(role access.RoleInput) bool { return !slices.Contains(builtInProjectRoles, role.Role) })
	allowed := custom && s.deps.ProjectWrite.Policy.ProjectPlan(ctx, orgID).Has(license.FeatureRbac)
	return access.AssertPlanAllowsRoles(access.ActorGroup, roles, builtInProjectRoles, allowed)
}

func (s *Service) writeProjectGroup(ctx context.Context, st store.Store, tx *pgtx.Tx, scope *models.ProjectScope, action Action, groupID uuid.UUID, authorized *access.Membership, roles []access.RoleInput, customIDs access.CustomRoleIDs, limits license.ResourceLimits, now time.Time) (*access.Membership, error) {
	if err := st.LockProjectGroupWrites(ctx, scope.ID); err != nil {
		return nil, err
	}
	if action == ProjectGroupCreate && limits.Max(license.ResourceGroupMembershipsPerProject) != nil {
		used, err := st.CountProjectGroups(ctx, scope.ID)
		if err != nil {
			return nil, err
		}
		if err := limits.AssertWithin(license.ResourceGroupMembershipsPerProject, used, 1, func(max int) string {
			return fmt.Sprintf("This project already has the maximum of %d groups. Remove groups that no longer need access before adding another.", max)
		}); err != nil {
			return nil, err
		}
	}
	current, err := st.FindGroupProjectMember(ctx, scope.Scope(), groupID)
	if err != nil {
		return nil, err
	}
	if action == ProjectGroupCreate {
		if current != nil {
			return nil, errutil.BadRequest("Group is already a member")
		}
		member, err := access.NewMembership(access.NewMembershipInput{
			Scope: scope.Scope(), Actor: access.Actor{Kind: access.ActorGroup, ID: groupID}, Roles: roles, CustomRoleIDs: customIDs,
		}, now)
		if err != nil {
			return nil, err
		}
		if err := st.InsertGroupProjectMember(ctx, member); err != nil {
			return nil, err
		}
		return member, nil
	}
	if current == nil || authorized.ID() != current.ID() {
		return nil, errutil.BadRequest("Group doesn't have membership")
	}
	if !slices.Equal(current.BoundedRoleSlugs(now), authorized.BoundedRoleSlugs(now)) {
		return nil, errutil.Conflict("Group membership changed. Retry the request.")
	}
	_, retain := scope.LabelsForRestrictedRoles()
	if retain != "" && current.IsActive() && holdsProjectAdmin(current, now) {
		if action == ProjectGroupDelete || !slices.ContainsFunc(roles, func(role access.RoleInput) bool { return role.Role == project.RoleAdmin }) {
			others, err := st.CountOtherProjectAdmins(ctx, scope.Scope(), current.ID(), now)
			if err != nil {
				return nil, err
			}
			if others == 0 {
				return nil, errutil.BadRequest("%s must keep at least one admin", retain)
			}
		}
	}
	if action == ProjectGroupDelete {
		if deleted, err := st.RemoveGroupProjectMember(ctx, current); err != nil {
			return nil, err
		} else if !deleted {
			return nil, errutil.BadRequest("Group doesn't have membership")
		}
		if err := s.deps.ProjectWrite.Effects.CleanupProjectGroup(ctx, tx, current); err != nil {
			return nil, err
		}
		return current, nil
	}
	if err := current.ChangeRoles(roles, customIDs, now); err != nil {
		return nil, err
	}
	return st.UpdateGroupProjectMember(ctx, current)
}

func holdsProjectAdmin(member *access.Membership, now time.Time) bool {
	return slices.ContainsFunc(member.ActiveRoles(now), func(role access.RoleAssignment) bool {
		return role.Record().Role == project.RoleAdmin
	})
}
