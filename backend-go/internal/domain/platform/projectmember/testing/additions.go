package projectmembertest

import (
	"context"
	"slices"

	"github.com/google/uuid"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/projectmember/models"
)

func (f *FakeStore) FindInviteTargets(_ context.Context, org uuid.UUID, ids []string) ([]models.InviteTarget, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]models.InviteTarget, 0, len(ids))
	for _, id := range ids {
		target := models.InviteTarget{Identifier: id}
		var userID uuid.UUID
		for _, u := range f.users {
			if u.Username == id && !f.ghosts[u.ID] {
				userID = u.ID
			}
		}
		if userID == uuid.Nil && id != "" {
			matched := map[uuid.UUID]bool{}
			for _, alias := range f.aliases {
				if alias.org == org && alias.identifier == id && !f.ghosts[alias.user] && slices.Contains([]string{"oidc", "ldap", "saml"}, alias.kind) {
					matched[alias.user] = true
				}
			}
			target.Ambiguous = len(matched) > 1
			if len(matched) == 1 {
				for key := range matched {
					userID = key
				}
			}
		}
		if user, ok := f.users[userID]; ok && !f.ghosts[userID] {
			target.User = &user
			if active, direct := f.orgMembers[org][userID]; direct {
				status := access.OrgMembershipAccepted
				target.DirectActive, target.DirectStatus, target.ActiveAccess = &active, &status, active
			} else {
				target.ActiveAccess = f.groupMembers[org][userID]
			}
		}
		out = append(out, target)
	}
	return out, nil
}

func (f *FakeStore) OrgMemberID(org, user uuid.UUID) uuid.UUID {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.orgMemberIDs[org] == nil {
		f.orgMemberIDs[org] = map[uuid.UUID]uuid.UUID{}
	}
	if f.orgMemberIDs[org][user] == uuid.Nil {
		f.orgMemberIDs[org][user] = uuid.New()
	}
	return f.orgMemberIDs[org][user]
}

func (f *FakeStore) FindOrgMembers(_ context.Context, org uuid.UUID, ids []uuid.UUID) ([]*access.Membership, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []*access.Membership
	for user, id := range f.orgMemberIDs[org] {
		if active, exists := f.orgMembers[org][user]; exists && slices.Contains(ids, id) {
			out = append(out, access.RestoreMembership(access.MembershipRecord{
				ID: id, Scope: access.OrgScope(org), Actor: access.Actor{Kind: access.ActorUser, ID: user},
				IsActive: active, Status: access.OrgMembershipAccepted, CreatedAt: f.clock, UpdatedAt: f.clock,
			}))
		}
	}
	return out, nil
}

func (f *FakeStore) FindProjectMembers(_ context.Context, scope access.Scope, ids []uuid.UUID) ([]*access.Membership, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []*access.Membership
	for _, member := range f.memberships {
		if member.orgID == scope.OrgID && member.ProjectID == scope.ProjectID && slices.Contains(ids, member.User.ID) {
			out = append(out, member.restored())
		}
	}
	return out, nil
}

func (f *FakeStore) InsertMembership(ctx context.Context, member *access.Membership) error {
	f.mu.Lock()
	if member.Actor().Kind == access.ActorIdentity {
		if f.identityMembers == nil {
			f.identityMembers = make(map[uuid.UUID]access.MembershipRecord)
		}
		f.identityMembers[member.ID()] = member.Record()
		f.mu.Unlock()
		return nil
	}
	user := f.users[member.Actor().ID]
	f.memberships = append(f.memberships, &fakeMembership{
		Membership: models.Membership{ID: member.ID(), ProjectID: member.ProjectID(), CreatedAt: member.CreatedAt(), User: user},
		orgID:      member.OrgID(), ghost: f.ghosts[user.ID],
	})
	f.mu.Unlock()
	_, err := f.SaveMembership(ctx, member)
	return err
}

func (f *FakeStore) InsertLegacyProjectKey(_ context.Context, projectID string, _, receiver uuid.UUID, key models.LegacyProjectKey) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.projectGroupUsers[projectID][receiver] {
		return nil
	}
	if f.projectKeys[projectID] == nil {
		f.projectKeys[projectID] = map[uuid.UUID]models.LegacyProjectKey{}
	}
	f.projectKeys[projectID][receiver] = key
	return nil
}
