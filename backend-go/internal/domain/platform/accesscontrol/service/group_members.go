package service

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/accesscontrol/store"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// OrgMemberFinder reads memberships by actor in a scope.
type OrgMemberFinder interface {
	FindByActors(ctx context.Context, scope models.Scope, actors []models.Actor, from pgtx.ReadFrom) ([]*models.Membership, error)
}

// OrgAccessLocker takes the org-access locks of the actors.
type OrgAccessLocker interface {
	OrgAccess(ctx context.Context, rootOrgID uuid.UUID, actorIDs []uuid.UUID) error
}

// GroupMemberStores is what a group-member transaction works on.
type GroupMemberStores struct {
	GroupMembers store.GroupMembers
	Memberships  OrgMemberFinder
	Locks        OrgAccessLocker
}

type GroupMembersDeps struct {
	GroupMembers store.GroupMembers
	Runner       pgtx.Runner[GroupMemberStores]
	Events       EventEmitter
}

// GroupMembers is who is in a group. Writes join the caller's transaction only: a member add or removal is
// always part of a larger use case (a route that resolved the group and user, a SCIM replace, an IdP sync)
// that owns the transaction. It makes no permission checks.
type GroupMembers struct {
	deps GroupMembersDeps
}

func NewGroupMembers(deps GroupMembersDeps) *GroupMembers { return &GroupMembers{deps: deps} }

func (s *GroupMembers) FindMembers(ctx context.Context, groupID uuid.UUID, actors []models.Actor, from pgtx.ReadFrom) ([]models.GroupMember, error) {
	return s.deps.GroupMembers.FindMembers(ctx, groupID, actors, from)
}

func (s *GroupMembers) ListUserIDsByGroupIDs(ctx context.Context, groupIDs []uuid.UUID, from pgtx.ReadFrom) (map[uuid.UUID][]uuid.UUID, error) {
	return s.deps.GroupMembers.ListUserIDsByGroupIDs(ctx, groupIDs, from)
}

func (s *GroupMembers) FindGroupIDsOfUser(ctx context.Context, userID uuid.UUID, groupIDs []uuid.UUID, from pgtx.ReadFrom) (map[uuid.UUID]bool, error) {
	return s.deps.GroupMembers.FindGroupIDsOfUser(ctx, userID, groupIDs, from)
}

// Within is what a caller may do inside its own transaction. No network, no cache: cleanup after a removal
// and legacy keys after an add happen on the events, after commit.
func (s *GroupMembers) Within(tx *pgtx.Tx) *GroupMembersTx {
	return &GroupMembersTx{runner: s.deps.Runner.Within(tx), events: s.deps.Events}
}

type GroupMembersTx struct {
	runner pgtx.Runner[GroupMemberStores]
	events EventEmitter
}

// GroupMemberToAdd is an actor to add; IsPending marks a user whose account is not accepted yet.
type GroupMemberToAdd struct {
	Actor     models.Actor
	IsPending bool
}

func (t *GroupMembersTx) FindMembers(ctx context.Context, groupID uuid.UUID, actors []models.Actor) (members []models.GroupMember, err error) {
	err = t.runner.Run(ctx, func(ctx context.Context, st GroupMemberStores, _ *pgtx.Tx) error {
		members, err = st.GroupMembers.FindMembers(ctx, groupID, actors, pgtx.Primary)
		return err
	})
	return members, err
}

func (t *GroupMembersTx) ListUserIDs(ctx context.Context, groupID uuid.UUID) (ids []uuid.UUID, err error) {
	err = t.runner.Run(ctx, func(ctx context.Context, st GroupMemberStores, _ *pgtx.Tx) error {
		ids, err = st.GroupMembers.ListUserIDs(ctx, groupID, pgtx.Primary)
		return err
	})
	return ids, err
}

func (t *GroupMembersTx) ListUserIDsByGroupIDs(ctx context.Context, groupIDs []uuid.UUID) (byGroup map[uuid.UUID][]uuid.UUID, err error) {
	err = t.runner.Run(ctx, func(ctx context.Context, st GroupMemberStores, _ *pgtx.Tx) error {
		byGroup, err = st.GroupMembers.ListUserIDsByGroupIDs(ctx, groupIDs, pgtx.Primary)
		return err
	})
	return byGroup, err
}

// AddMembers takes the org-access locks, refuses an actor with no membership in the group's org, leaves out
// actors already in the group, inserts the rest and emits the added event for those not pending. It returns
// the inserted members.
func (t *GroupMembersTx) AddMembers(ctx context.Context, group models.GroupRef, members []GroupMemberToAdd) (added []models.GroupMember, err error) {
	if len(members) == 0 {
		return nil, nil
	}
	err = t.runner.Run(ctx, func(ctx context.Context, st GroupMemberStores, tx *pgtx.Tx) error {
		added = nil
		actors := make([]models.Actor, len(members))
		actorIDs := make([]uuid.UUID, len(members))
		for i, member := range members {
			actors[i], actorIDs[i] = member.Actor, member.Actor.ID
		}
		if err := st.Locks.OrgAccess(ctx, group.RootOrgID, actorIDs); err != nil {
			return err
		}
		orgMembers, err := st.Memberships.FindByActors(ctx, models.OrgScope(group.OrgID), actors, pgtx.Primary)
		if err != nil {
			return err
		}
		inOrg := map[models.Actor]bool{}
		for _, membership := range orgMembers {
			inOrg[membership.Actor()] = true
		}
		for _, actor := range actors {
			if !inOrg[actor] {
				return errutil.Forbidden("%s with id %s is not part of the organization", actor.Kind.Label(), actor.ID)
			}
		}

		existing, err := st.GroupMembers.FindMembers(ctx, group.ID, actors, pgtx.Primary)
		if err != nil {
			return err
		}
		seen := map[models.Actor]bool{}
		for _, member := range existing {
			seen[member.Actor] = true
		}
		var accepted []models.GroupMember
		for _, member := range members {
			if seen[member.Actor] {
				continue
			}
			seen[member.Actor] = true
			created, err := models.NewGroupMember(group.ID, member.Actor, member.IsPending)
			if err != nil {
				return err
			}
			added = append(added, created)
			if !created.IsPending {
				accepted = append(accepted, created)
			}
		}
		if len(added) == 0 {
			return nil
		}
		if err := st.GroupMembers.Insert(ctx, added); err != nil {
			return err
		}
		return t.events.Emit(ctx, tx, groupMembershipAddedEvents(group.ID, group.OrgID, toEventActors(accepted)))
	})
	if err != nil {
		return nil, err
	}
	return added, nil
}

// RemoveMembers deletes the actors' rows, pending ones included, and emits the removed event for what it
// deleted. It returns the deleted members.
func (t *GroupMembersTx) RemoveMembers(ctx context.Context, groupID uuid.UUID, actors []models.Actor) (removed []models.GroupMember, err error) {
	if len(actors) == 0 {
		return nil, nil
	}
	err = t.runner.Run(ctx, func(ctx context.Context, st GroupMemberStores, tx *pgtx.Tx) error {
		removed, err = st.GroupMembers.RemoveMembers(ctx, groupID, actors)
		if err != nil || len(removed) == 0 {
			return err
		}
		// Read after the delete, in the transaction: the group's org links are what the cleanup consumers recheck in.
		orgIDs, err := st.GroupMembers.FindGroupOrgIDs(ctx, groupID, pgtx.Primary)
		if err != nil {
			return err
		}
		return t.events.Emit(ctx, tx, groupMembershipRemovedEvents(groupID, orgIDs, toEventActors(removed)))
	})
	if err != nil {
		return nil, err
	}
	return removed, nil
}
