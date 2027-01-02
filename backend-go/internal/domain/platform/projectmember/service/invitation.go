package service

import (
	"context"
	"fmt"
	"net/mail"
	"slices"
	"strings"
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

type InvitationEffects interface {
	EnsureOrganizationInvitations(ctx context.Context, actor *auth.Identity, identifiers []string) error
	CompleteInvitation(ctx context.Context, actor *auth.Identity, project *models.Project, added []*access.Membership, targets []models.InviteTarget, roles []string, legacy, canonical bool) error
}

func (s *Service) InviteMembers(ctx context.Context, actor *auth.Identity, projectID string, identifiers, slugs []string, canonical bool) ([]*access.Membership, error) {
	ids := make([]string, 0, len(identifiers))
	seen := map[string]bool{}
	for _, raw := range identifiers {
		id := strings.TrimSpace(raw)
		if !seen[id] {
			seen[id] = true
			ids = append(ids, id)
		}
	}
	targets, err := s.deps.Store.FindInviteTargets(ctx, actor.OrgID, ids)
	if err != nil {
		return nil, err
	}
	var ambiguous, invalid, orgInvitations []string
	for _, target := range targets {
		switch {
		case target.Ambiguous:
			ambiguous = append(ambiguous, "'"+target.Identifier+"'")
		case target.User == nil:
			if address, err := mail.ParseAddress(target.Identifier); err != nil || address.Address != target.Identifier {
				invalid = append(invalid, target.Identifier)
			} else {
				orgInvitations = append(orgInvitations, target.Identifier)
			}
		case !target.ActiveAccess && target.DirectActive == nil:
			orgInvitations = append(orgInvitations, target.Identifier)
		}
	}
	if len(ambiguous) > 0 {
		return nil, errutil.BadRequest("Identifier(s) %s match more than one SSO account in this organization. Invite the user by their email address instead, or contact support to resolve the duplicate.", strings.Join(ambiguous, ", "))
	}
	if len(invalid) > 0 {
		return nil, errutil.BadRequest("Invalid emails: %s", strings.Join(invalid, ", "))
	}
	if len(orgInvitations) > 0 {
		if err := s.deps.Invitation.EnsureOrganizationInvitations(ctx, actor, orgInvitations); err != nil {
			return nil, err
		}
		targets, err = s.deps.Store.FindInviteTargets(ctx, actor.OrgID, ids)
		if err != nil {
			return nil, err
		}
	}
	p, err := s.project(ctx, projectID)
	if err != nil {
		return nil, err
	}
	if p.OrgID != actor.OrgID {
		return nil, errutil.NotFound("Project with ID '%s' not found", projectID)
	}
	if len(slugs) == 0 {
		role := p.DefaultRole
		if !slices.Contains(builtInProjectRoles, role) {
			if p.DefaultCustomRole == nil {
				return nil, errutil.NotFound("The project's default role no longer exists. Set a new default role under Access Control > Roles, or choose a role for the new member.")
			}
			role = *p.DefaultCustomRole
		}
		slugs = []string{role}
	}
	userIDs := make([]uuid.UUID, 0, len(targets))
	for _, target := range targets {
		if target.User != nil {
			userIDs = append(userIDs, target.User.ID)
		}
	}
	existing, err := s.deps.Store.FindProjectMembers(ctx, p.Scope(), userIDs)
	if err != nil {
		return nil, err
	}
	exclude := make(map[uuid.UUID]bool, len(existing))
	for _, member := range existing {
		exclude[member.Actor().ID] = true
	}
	candidates := make([]models.InviteTarget, 0, len(targets))
	for _, target := range targets {
		if target.User == nil || !exclude[target.User.ID] {
			candidates = append(candidates, target)
			if target.User != nil {
				exclude[target.User.ID] = true
			}
		}
	}
	if len(candidates) == 0 {
		return nil, s.deps.Invitation.CompleteInvitation(ctx, actor, p, nil, nil, slugs, false, canonical)
	}
	rules, err := s.projectAddRules(ctx, actor, p.ID)
	if err != nil {
		return nil, err
	}
	var inactive, outside []string
	for _, target := range candidates {
		if target.ActiveAccess {
			continue
		}
		if target.DirectActive != nil {
			inactive = append(inactive, fmt.Sprintf("'%s'", inviteEmail(target)))
		} else {
			outside = append(outside, inviteEmail(target))
		}
	}
	if len(inactive) > 0 {
		return nil, deactivated(inactive)
	}
	if len(outside) > 0 {
		return nil, errutil.BadRequest("Users %s not part of organization", strings.Join(outside, ","))
	}
	added, err := s.addMembers(ctx, actor, p, rules, candidates, slugs, nil)
	if err != nil {
		return nil, err
	}
	return added, s.deps.Invitation.CompleteInvitation(ctx, actor, p, added, candidates, slugs, false, canonical)
}

func (s *Service) AddLegacyMembers(ctx context.Context, actor *auth.Identity, projectID string, keys []models.LegacyProjectKey) ([]*access.Membership, error) {
	rules, err := s.projectAddRules(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	p, err := s.project(ctx, projectID)
	if err != nil {
		return nil, err
	}
	slugs := []string{project.RoleMember}
	if err := p.AssertAllowsRoles([]access.RoleInput{{Role: project.RoleMember}}); err != nil {
		return nil, err
	}
	ids := make([]uuid.UUID, 0, len(keys))
	for _, key := range keys {
		ids = append(ids, key.OrgMembershipID)
	}
	orgMembers, err := s.deps.Store.FindOrgMembers(ctx, actor.OrgID, ids)
	if err != nil {
		return nil, err
	}
	if len(orgMembers) != len(keys) {
		return nil, errutil.BadRequest("Some users are not part of org")
	}
	userIDs := make([]uuid.UUID, 0, len(orgMembers))
	for _, member := range orgMembers {
		userIDs = append(userIDs, member.Actor().ID)
	}
	existing, err := s.deps.Store.FindProjectMembers(ctx, p.Scope(), userIDs)
	if err != nil {
		return nil, err
	}
	if len(existing) > 0 {
		return nil, errutil.BadRequest("Some users are already part of project")
	}
	targets := make([]models.InviteTarget, 0, len(orgMembers))
	keyByUser := make(map[uuid.UUID]models.LegacyProjectKey, len(keys))
	var inactive []string
	for _, member := range orgMembers {
		user, err := s.deps.Store.FindUser(ctx, member.Actor().ID)
		if err != nil {
			return nil, err
		}
		if user == nil {
			return nil, errutil.BadRequest("Some users are not part of org")
		}
		target := models.InviteTarget{User: user}
		if !member.IsActive() {
			inactive = append(inactive, fmt.Sprintf("'%s'", inviteEmail(target)))
		}
		targets = append(targets, target)
		keyByUser[user.ID] = keys[slices.Index(ids, member.ID())]
	}
	if len(inactive) > 0 {
		return nil, deactivated(inactive)
	}
	added, err := s.addMembers(ctx, actor, p, rules, targets, slugs, keyByUser)
	if err != nil {
		return nil, err
	}
	if err := s.deps.Invitation.CompleteInvitation(ctx, actor, p, added, targets, slugs, true, false); err != nil {
		return nil, err
	}
	return orgMembers, nil
}

func inviteEmail(target models.InviteTarget) string {
	if target.User == nil {
		return target.Identifier
	}
	if target.User.Email != nil && *target.User.Email != "" {
		return *target.User.Email
	}
	return target.User.Username
}

func deactivated(users []string) error {
	verb := "are"
	if len(users) == 1 {
		verb = "is"
	}
	return errutil.BadRequest("%s %s deactivated in this organization. Reactivate them before adding them to this project.", strings.Join(users, ", "), verb)
}

func (s *Service) projectAddRules(ctx context.Context, actor *auth.Identity, projectID string) (*casl.Ability, error) {
	rules, err := s.deps.Update.Permission.GetProjectRules(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	return rules, rules.Assert(project.MemberActionCreate.Name(), project.SubMember, nil)
}

func (s *Service) addMembers(ctx context.Context, actor *auth.Identity, p *models.Project, rules *casl.Ability, targets []models.InviteTarget, slugs []string, keys map[uuid.UUID]models.LegacyProjectKey) ([]*access.Membership, error) {
	roles := make([]access.RoleInput, 0, len(slugs))
	bounded := make([]string, 0, len(slugs))
	for _, slug := range slugs {
		roles = append(roles, access.RoleInput{Role: slug})
		if slug != project.RoleNoAccess {
			bounded = append(bounded, slug)
		}
	}
	if err := p.AssertAllowsRoles(roles); err != nil {
		return nil, err
	}
	requested, ids, err := s.deps.Update.Permission.ResolveMemberRoles(ctx, p, bounded, false)
	if err != nil {
		return nil, err
	}
	checker := casl.NewActorPermission(rules, p.NewPrivilegeSystem)
	for _, target := range targets {
		check := casl.BoundsCheck{Actions: []string{project.MemberActionAssignRole.Name(), project.MemberActionGrantPrivileges.Name()},
			Subject: project.SubMember, Message: "Failed to create user project membership"}
		if target.User.Email != nil && *target.User.Email != "" {
			check.Fields = map[string]any{"userEmail": *target.User.Email}
		}
		if err := checker.AssertCanGrant(check, requested); err != nil {
			return nil, err
		}
	}
	custom := slices.ContainsFunc(slugs, func(slug string) bool { return !slices.Contains(builtInProjectRoles, slug) })
	if err := access.AssertPlanAllowsRoles(access.ActorUser, roles, builtInProjectRoles, custom && s.deps.Update.Plan.ProjectPlan(ctx, p.OrgID).Has(license.FeatureRbac)); err != nil {
		return nil, err
	}
	added := make([]*access.Membership, 0, len(targets))
	now := time.Now().UTC()
	err = s.deps.Update.Tx.Run(ctx, func(ctx context.Context, st store.Store, _ *pgtx.Tx) error {
		if err := st.LockProjectAdmin(ctx, p.ID); err != nil {
			return err
		}
		userIDs := make([]uuid.UUID, 0, len(targets))
		for _, target := range targets {
			userIDs = append(userIDs, target.User.ID)
		}
		existing, err := st.FindProjectMembers(ctx, p.Scope(), userIDs)
		if err != nil {
			return err
		}
		if len(existing) > 0 && keys != nil {
			return errutil.BadRequest("Some users are already part of project")
		}
		skip := make(map[uuid.UUID]bool, len(existing))
		for _, member := range existing {
			skip[member.Actor().ID] = true
		}
		for _, target := range targets {
			id := target.User.ID
			if skip[id] {
				continue
			}
			member, err := access.NewMembership(access.NewMembershipInput{
				Scope: p.Scope(), Actor: access.Actor{Kind: access.ActorUser, ID: id}, Roles: roles, CustomRoleIDs: ids,
			}, now)
			if err != nil {
				return err
			}
			if err := st.InsertMembership(ctx, member); err != nil {
				return err
			}
			if key, ok := keys[id]; ok {
				if err := st.InsertLegacyProjectKey(ctx, p.ID, actor.ActorID, id, key); err != nil {
					return err
				}
			}
			added = append(added, member)
		}
		return nil
	})
	return added, err
}
