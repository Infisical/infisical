package service

import (
	"context"
	"slices"
	"time"

	"github.com/google/uuid"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/projectmember/models"
	"github.com/infisical/api/internal/domain/platform/projectmember/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/permission/project"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type RemovalKind string

const (
	RemoveOne  RemovalKind = "single"
	RemoveMany RemovalKind = "bulk"
	Leave      RemovalKind = "leave"
)

type RemovalEffects interface {
	AssertNotApprovers(ctx context.Context, projectID string, users []uuid.UUID, action string) error
	CleanRemovedMembers(ctx context.Context, tx *pgtx.Tx, members []*access.Membership, kind RemovalKind) error
	RecordRemoval(ctx context.Context, actor *auth.Identity, kind RemovalKind, canonical bool, members []*access.Membership)
}

func (s *Service) RemoveMembership(ctx context.Context, actor *auth.Identity, projectID, membershipID string, canonical bool) (*access.Membership, error) {
	userID, err := s.memberUserID(ctx, actor, membershipID)
	if err != nil {
		return nil, err
	}
	p, rules, err := s.authorizeRemoval(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	target, err := s.deps.Store.FindUser(ctx, userID)
	if err != nil {
		return nil, err
	}
	current, err := s.checkRemovalTarget(ctx, actor, p, rules, userID, target)
	if err != nil {
		return nil, err
	}
	if err := s.remove(ctx, actor, p, []*access.Membership{current}, RemoveOne, canonical); err != nil {
		return nil, err
	}
	return current, nil
}

func (s *Service) RemoveMemberships(ctx context.Context, actor *auth.Identity, projectID string, identifiers []string, canonical bool) ([]*access.Membership, error) {
	p, rules, err := s.authorizeRemoval(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	targets := make([]models.User, 0, len(identifiers))
	seen := map[string]bool{}
	for _, identifier := range identifiers {
		username, err := s.deps.Usernames.Canonical(ctx, projectID, identifier)
		if err != nil {
			return nil, err
		}
		if seen[username] {
			continue
		}
		seen[username] = true
		member, err := s.deps.Store.FindByUsername(ctx, projectID, username)
		if err != nil {
			return nil, err
		}
		if member == nil {
			return nil, errutil.BadRequest("Some users are not part of project").WithName("Delete project membership")
		}
		targets = append(targets, member.User)
	}
	for _, user := range targets {
		if actor.Actor == auth.ActorTypeUser && user.ID == actor.ActorID {
			return nil, errutil.BadRequest("Cannot remove yourself from project").WithName("Delete project membership")
		}
	}
	current := make([]*access.Membership, 0, len(targets))
	ids := make([]uuid.UUID, 0, len(targets))
	for _, user := range targets {
		member, err := s.checkRemovalTarget(ctx, actor, p, rules, user.ID, &user)
		if err != nil {
			return nil, err
		}
		current = append(current, member)
		ids = append(ids, user.ID)
	}
	if len(current) == 0 {
		return current, nil
	}
	if err := s.deps.Removal.AssertNotApprovers(ctx, projectID, ids, "Cannot remove user from project"); err != nil {
		return nil, err
	}
	if err := s.remove(ctx, actor, p, current, RemoveMany, canonical); err != nil {
		return nil, err
	}
	return current, nil
}

func (s *Service) LeaveProject(ctx context.Context, actor *auth.Identity, projectID string) (*access.Membership, error) {
	if actor.Actor != auth.ActorTypeUser {
		return nil, errutil.BadRequest("Only users can leave projects")
	}
	p, err := s.project(ctx, projectID)
	if err != nil {
		return nil, err
	}
	if p.Version == 1 {
		return nil, errutil.BadRequest("Please ask your project administrator to upgrade the project before leaving.")
	}
	members, err := s.deps.Store.ListByProject(ctx, p.OrgID, projectID)
	if err != nil {
		return nil, err
	}
	if len(members) == 0 {
		return nil, errutil.NotFound("Project members not found for project with ID '%s'", projectID)
	}
	if !slices.ContainsFunc(members, func(member models.Membership) bool { return member.User.ID == actor.ActorID }) {
		viaGroup, err := s.deps.Store.HasGroupProjectAccess(ctx, projectID, actor.ActorID)
		if err != nil {
			return nil, err
		}
		if viaGroup {
			return nil, errutil.BadRequest("You have access to this project through a group rather than a direct membership.")
		}
		return nil, errutil.BadRequest("You are not a member of this project")
	}
	current, err := s.deps.Store.FindDirectMembership(ctx, p.Scope(), actor.ActorID)
	if err != nil {
		return nil, err
	}
	if current == nil {
		return nil, removalConflict(Leave)
	}
	if err := s.deps.Removal.AssertNotApprovers(ctx, projectID, []uuid.UUID{actor.ActorID},
		"Cannot leave project. Please ask a project admin to remove you from the following policies first"); err != nil {
		return nil, err
	}
	if err := s.remove(ctx, actor, p, []*access.Membership{current}, Leave, true); err != nil {
		return nil, err
	}
	return current, nil
}

func (s *Service) project(ctx context.Context, projectID string) (*models.Project, error) {
	p, err := s.deps.Store.FindProject(ctx, projectID)
	if err == nil && p == nil {
		return nil, errutil.NotFound("Project with ID '%s' not found", projectID)
	}
	return p, err
}

func (s *Service) authorizeRemoval(ctx context.Context, actor *auth.Identity, projectID string) (*models.Project, *casl.Ability, error) {
	rules, err := s.deps.Update.Permission.GetProjectRules(ctx, actor, projectID)
	if err != nil {
		return nil, nil, err
	}
	if err := rules.Assert(project.MemberActionDelete.Name(), project.SubMember, nil); err != nil {
		return nil, nil, err
	}
	p, err := s.project(ctx, projectID)
	return p, rules, err
}

func (s *Service) checkRemovalTarget(ctx context.Context, actor *auth.Identity, p *models.Project, rules *casl.Ability, userID uuid.UUID, target *models.User) (*access.Membership, error) {
	current, err := s.deps.Store.FindDirectMembership(ctx, p.Scope(), userID)
	if err != nil {
		return nil, err
	}
	var slugs []string
	if current != nil {
		slugs = current.BoundedRoleSlugs(time.Now())
	}
	held, _, err := s.deps.Update.Permission.ResolveMemberRoles(ctx, p, slugs, true)
	if err != nil {
		return nil, err
	}
	check := casl.BoundsCheck{Actions: []string{project.MemberActionDelete.Name()}, Subject: project.SubMember,
		Message: "Failed to remove a more privileged member from the project"}
	if target != nil && target.Email != nil && *target.Email != "" {
		check.Fields = map[string]any{"userEmail": *target.Email}
	}
	if err := casl.NewActorPermission(rules, p.NewPrivilegeSystem).AssertOutranks(check, held); err != nil {
		return nil, err
	}
	if current == nil {
		return nil, removalConflict(RemoveOne)
	}
	if userID == actor.ActorID {
		return nil, errutil.BadRequest("You can't delete your own membership")
	}
	return current, nil
}

func removalConflict(kind RemovalKind) error {
	if kind == Leave {
		return errutil.BadRequest("Your membership in this project changed before the leave completed. Leave the project again if you still want to remove it.")
	}
	return errutil.BadRequest("User doesn't have membership")
}

func (s *Service) remove(ctx context.Context, actor *auth.Identity, p *models.Project, targets []*access.Membership, kind RemovalKind, canonical bool) error {
	now := time.Now()
	err := s.deps.Update.Tx.Run(ctx, func(ctx context.Context, st store.Store, tx *pgtx.Tx) error {
		if err := st.LockProjectAdmin(ctx, p.ID); err != nil {
			return err
		}
		ids := make([]uuid.UUID, 0, len(targets))
		losesAdmin := false
		for _, target := range targets {
			fresh, err := st.FindDirectMembership(ctx, p.Scope(), target.Actor().ID)
			if err != nil {
				return err
			}
			if fresh == nil || fresh.ID() != target.ID() {
				return removalConflict(kind)
			}
			if kind != Leave && !slices.Equal(fresh.BoundedRoleSlugs(now), target.BoundedRoleSlugs(now)) {
				return errutil.Conflict("User membership changed. Retry the request.")
			}
			ids = append(ids, fresh.ID())
			losesAdmin = losesAdmin || hasAdmin(fresh, now)
		}
		if label := p.RetainedAdminLabel(); label != "" && losesAdmin {
			other, err := st.CountAdminHolders(ctx, p.Scope(), ids, now)
			if err != nil {
				return err
			}
			if other == 0 {
				return errutil.BadRequest("%s must keep at least one admin", label)
			}
		}
		if err := st.DeleteMembers(ctx, ids); err != nil {
			return err
		}
		return s.deps.Removal.CleanRemovedMembers(ctx, tx, targets, kind)
	})
	if err != nil {
		return err
	}
	s.deps.Removal.RecordRemoval(ctx, actor, kind, canonical, targets)
	return nil
}
