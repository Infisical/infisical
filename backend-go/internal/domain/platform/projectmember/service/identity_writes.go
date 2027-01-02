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

type IdentityEffects interface {
	CleanProjectIdentity(ctx context.Context, tx *pgtx.Tx, removed *access.Membership) error
	RecordProjectIdentityChange(ctx context.Context, actor *auth.Identity, projectID string, identityID uuid.UUID, canonicalDelete bool)
}

type identityChange string

const (
	identityAdd    identityChange = "create"
	identityEdit   identityChange = "update"
	identityRemove identityChange = "delete"
)

func (s *Service) AddIdentityMembership(ctx context.Context, actor *auth.Identity, projectID, identityID string, roles []access.RoleInput) (*access.Membership, error) {
	return s.changeIdentity(ctx, actor, projectID, identityID, roles, identityAdd, false)
}
func (s *Service) UpdateIdentityMembership(ctx context.Context, actor *auth.Identity, projectID, identityID string, roles []access.RoleInput) (*access.Membership, error) {
	return s.changeIdentity(ctx, actor, projectID, identityID, roles, identityEdit, false)
}
func (s *Service) RemoveIdentityMembership(ctx context.Context, actor *auth.Identity, projectID, identityID string, canonical bool) (*access.Membership, error) {
	return s.changeIdentity(ctx, actor, projectID, identityID, nil, identityRemove, canonical)
}

func (s *Service) changeIdentity(ctx context.Context, actor *auth.Identity, projectID, identityID string, roles []access.RoleInput, change identityChange, canonical bool) (*access.Membership, error) {
	if change == identityAdd {
		if err := access.AssertValidRoles(access.ActorIdentity, roles); err != nil {
			return nil, err
		}
		if slices.ContainsFunc(roles, func(role access.RoleInput) bool { return role.IsTemporary }) {
			p, err := s.project(ctx, projectID)
			if err != nil {
				return nil, err
			}
			if err := s.checkIdentityTemporary(ctx, p, roles); err != nil {
				return nil, err
			}
		}
	}
	rules, err := s.deps.Update.Permission.GetProjectRules(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	action := project.IdentityActionCreate.Name()
	fields := identityFields(identityID)
	assertFields := fields
	switch change {
	case identityAdd:
		assertFields = nil
	case identityEdit:
		action = project.IdentityActionEdit.Name()
	case identityRemove:
		action = project.IdentityActionDelete.Name()
	}
	if err := rules.Assert(action, project.SubIdentity, assertFields); err != nil {
		return nil, err
	}
	p, err := s.project(ctx, projectID)
	if err != nil {
		return nil, err
	}
	if change != identityRemove {
		if err := p.AssertAllowsRoles(roles); err != nil {
			return nil, err
		}
	}
	id, parseErr := uuid.Parse(identityID)
	if change == identityAdd {
		if err := s.assertIdentityOrgAccess(ctx, actor.OrgID, id, identityID); err != nil {
			return nil, err
		}
	}
	var target *models.Identity
	if parseErr == nil {
		target, err = s.deps.Store.FindIdentity(ctx, id)
		if err != nil {
			return nil, err
		}
	}
	if target == nil {
		if change == identityRemove {
			return nil, errutil.NotFound("Machine identity with ID '%s' not found", identityID)
		}
		return nil, errutil.NotFound("Identity with ID '%s' not found", identityID)
	}
	if target.ProjectID != nil && (change != identityEdit || *target.ProjectID != p.ID) {
		return nil, errutil.BadRequest("Failed to %s project membership for a project scoped identity", change)
	}
	if change == identityEdit && target.ProjectID == nil {
		if err := s.assertIdentityOrgAccess(ctx, actor.OrgID, id, identityID); err != nil {
			return nil, err
		}
	}
	var current *access.Membership
	var heldSlugs []string
	now := time.Now().UTC()
	if change != identityAdd {
		current, err = s.deps.Store.IdentityMember(ctx, p.Scope(), id)
		if err != nil {
			return nil, err
		}
		if current != nil {
			heldSlugs = current.BoundedRoleSlugs(now)
		}
	}
	custom, err := s.authorizeIdentityRoles(ctx, p, rules, fields, heldSlugs, roles, change)
	if err != nil {
		return nil, err
	}
	if change != identityAdd && current == nil {
		return nil, errutil.BadRequest("Identity doesn't have membership")
	}
	if change == identityRemove && id == actor.ActorID {
		return nil, errutil.BadRequest("You can't delete your own membership")
	}
	var result *access.Membership
	err = s.deps.Update.Tx.Run(ctx, func(ctx context.Context, st store.Store, tx *pgtx.Tx) error {
		if change == identityAdd {
			root := actor.RootOrgID
			if root == uuid.Nil {
				root = actor.OrgID
			}
			if err := st.LockIdentityOrgAccess(ctx, root, id); err != nil {
				return err
			}
		}
		if err := st.LockProjectAdmin(ctx, p.ID); err != nil {
			return err
		}
		fresh, err := st.IdentityMember(ctx, p.Scope(), id)
		if err != nil {
			return err
		}
		if change == identityAdd {
			if fresh != nil {
				return errutil.BadRequest("Identity is already a member")
			}
			active, err := st.IdentityHasOrgAccess(ctx, p.OrgID, id)
			if err != nil {
				return err
			}
			if !active {
				return errutil.BadRequest("'%s' is no longer an active member of this organization, so access was not granted.", id)
			}
			result, err = access.NewMembership(access.NewMembershipInput{Scope: p.Scope(), Actor: access.Actor{Kind: access.ActorIdentity, ID: id}, Roles: roles, CustomRoleIDs: custom}, now)
			if err != nil {
				return err
			}
			return st.InsertMembership(ctx, result)
		}
		if fresh == nil || fresh.ID() != current.ID() {
			return errutil.BadRequest("Identity doesn't have membership")
		}
		if !slices.Equal(fresh.BoundedRoleSlugs(now), heldSlugs) {
			return errutil.Conflict("Identity membership changed. Retry the request.")
		}
		hadAdmin := hasAdmin(fresh, now)
		if change == identityEdit {
			if err := fresh.ChangeRoles(roles, custom, now); err != nil {
				return err
			}
		}
		if label := p.RetainedAdminLabel(); label != "" && hadAdmin && (change == identityRemove || !fresh.HoldsPermanently("admin")) {
			remaining, err := st.CountAdminHolders(ctx, p.Scope(), []uuid.UUID{fresh.ID()}, now)
			if err != nil {
				return err
			}
			if remaining == 0 {
				return errutil.BadRequest("%s must keep at least one admin", label)
			}
		}
		if change == identityEdit {
			result, err = st.SaveMembership(ctx, fresh)
			return err
		}
		if err := st.DeleteMembers(ctx, []uuid.UUID{fresh.ID()}); err != nil {
			return err
		}
		result = fresh
		return s.deps.Identity.CleanProjectIdentity(ctx, tx, fresh)
	})
	if err != nil {
		return nil, err
	}
	if change != identityEdit {
		s.deps.Identity.RecordProjectIdentityChange(ctx, actor, p.ID, id, canonical)
	}
	return result, nil
}

func (s *Service) assertIdentityOrgAccess(ctx context.Context, org, id uuid.UUID, input string) error {
	ok, err := s.deps.Store.IdentityHasOrgAccess(ctx, org, id)
	if err != nil {
		return err
	}
	if !ok {
		return errutil.BadRequest("Machine identity '%s' is not an active member of this organization", input)
	}
	return nil
}

func (s *Service) checkIdentityTemporary(ctx context.Context, p *models.Project, roles []access.RoleInput) error {
	if p.Type == "secret-manager" && slices.ContainsFunc(roles, func(role access.RoleInput) bool { return role.IsTemporary }) &&
		!s.deps.Update.Plan.ProjectPlan(ctx, p.OrgID).Allows(license.ProductSecretsTemporaryAccess) {
		return errutil.BadRequest("Temporary access is not available on your current plan. Please upgrade to continue.")
	}
	return nil
}

func (s *Service) authorizeIdentityRoles(ctx context.Context, p *models.Project, rules *casl.Ability, fields map[string]any, heldSlugs []string, roles []access.RoleInput, change identityChange) (access.CustomRoleIDs, error) {
	b := casl.NewActorPermission(rules, p.NewPrivilegeSystem)
	check := casl.BoundsCheck{Actions: []string{project.IdentityActionAssignRole.Name(), project.IdentityActionGrantPrivileges.Name()}, Subject: project.SubIdentity, Fields: fields}
	if change != identityAdd {
		held, _, err := s.deps.Update.Permission.ResolveMemberRoles(ctx, p, heldSlugs, true)
		if err != nil {
			return nil, err
		}
		check.Message = "Failed to change the roles of a more privileged identity"
		if change == identityRemove {
			check.Actions = []string{project.IdentityActionDelete.Name()}
			check.Message = "Failed to remove a more privileged identity from the project"
		}
		if err := b.AssertOutranks(check, held); err != nil {
			return nil, err
		}
		if change == identityRemove {
			return nil, nil
		}
	}
	slugs := make([]string, 0, len(roles))
	hasCustom := false
	for _, role := range roles {
		if role.Role != project.RoleNoAccess {
			slugs = append(slugs, role.Role)
		}
		hasCustom = hasCustom || !slices.Contains(builtInProjectRoles, role.Role)
	}
	requested, ids, err := s.deps.Update.Permission.ResolveMemberRoles(ctx, p, slugs, false)
	if err != nil {
		return nil, err
	}
	check.Message = "Failed to " + string(change) + " identity project membership"
	if err := b.AssertCanGrant(check, requested); err != nil {
		return nil, err
	}
	if err := access.AssertPlanAllowsRoles(access.ActorIdentity, roles, builtInProjectRoles, hasCustom && s.deps.Update.Plan.ProjectPlan(ctx, p.OrgID).Has(license.FeatureRbac)); err != nil {
		return nil, err
	}
	if change == identityEdit {
		if err := access.AssertValidRoles(access.ActorIdentity, roles); err != nil {
			return nil, err
		}
		if err := s.checkIdentityTemporary(ctx, p, roles); err != nil {
			return nil, err
		}
	}
	return ids, nil
}
