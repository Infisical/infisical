package service

import (
	"context"
	"errors"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	accesscontroltest "github.com/infisical/api/internal/domain/platform/accesscontrol/testing"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type recordedLocks struct{ taken []string }

func (l *recordedLocks) OrgAccess(_ context.Context, _ uuid.UUID, actorIDs []uuid.UUID) error {
	for _, id := range actorIDs {
		l.taken = append(l.taken, "org-access-reconcile:"+id.String())
	}
	return nil
}

type recordedEvents struct{ emitted []Event }

func (e *recordedEvents) Emit(_ context.Context, _ *pgtx.Tx, events []Event) error {
	e.emitted = append(e.emitted, events...)
	return nil
}

type groupMembersFixture struct {
	svc         *GroupMembers
	members     *accesscontroltest.FakeGroupMembers
	memberships *accesscontroltest.FakeMemberships
	locks       *recordedLocks
	events      *recordedEvents
	runner      pgtx.Runner[GroupMemberStores]
	orgID       uuid.UUID
	group       models.GroupRef
}

func newGroupMembersFixture(t *testing.T) *groupMembersFixture {
	t.Helper()
	f := &groupMembersFixture{
		members: accesscontroltest.NewFakeGroupMembers(), memberships: accesscontroltest.NewFakeMemberships(),
		locks: &recordedLocks{}, events: &recordedEvents{}, orgID: uuid.New(),
	}
	f.runner = pgtx.NewInMemoryRunner(GroupMemberStores{GroupMembers: f.members, Memberships: f.memberships, Locks: f.locks}, f.members.Snapshot)
	f.svc = NewGroupMembers(GroupMembersDeps{GroupMembers: f.members, Runner: f.runner, Events: f.events})
	f.group = models.GroupRef{ID: f.members.NewGroup(f.orgID), OrgID: f.orgID, RootOrgID: f.orgID}
	return f
}

func (f *groupMembersFixture) orgMember(t *testing.T, kind models.ActorKind) models.Actor {
	t.Helper()
	actor := models.Actor{Kind: kind, ID: uuid.New()}
	membership, err := models.NewMembership(models.NewMembershipInput{Scope: models.OrgScope(f.orgID), Actor: actor, Roles: []models.RoleInput{{Role: "member"}}}, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if err := f.memberships.Insert(t.Context(), membership); err != nil {
		t.Fatal(err)
	}
	return actor
}

// inTx runs work in a caller-owned transaction, as every group-member write is.
func (f *groupMembersFixture) inTx(t *testing.T, work func(ctx context.Context, tx *GroupMembersTx) error) error {
	t.Helper()
	return f.runner.Run(t.Context(), func(ctx context.Context, _ GroupMemberStores, tx *pgtx.Tx) error {
		return work(ctx, f.svc.Within(tx))
	})
}

func (f *groupMembersFixture) add(t *testing.T, members ...GroupMemberToAdd) []models.GroupMember {
	t.Helper()
	var added []models.GroupMember
	err := f.inTx(t, func(ctx context.Context, tx *GroupMembersTx) (err error) {
		added, err = tx.AddMembers(ctx, f.group, members)
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	return added
}

func TestGroupMembers_AddMembers_AddsOrgMembersAndEmitsForAcceptedOnes(t *testing.T) {
	f := newGroupMembersFixture(t)
	accepted, pending, identity := f.orgMember(t, models.ActorUser), f.orgMember(t, models.ActorUser), f.orgMember(t, models.ActorIdentity)

	added := f.add(t, GroupMemberToAdd{Actor: accepted}, GroupMemberToAdd{Actor: pending, IsPending: true}, GroupMemberToAdd{Actor: identity})

	if len(added) != 3 || added[0].Actor != accepted || added[0].IsPending || added[1].Actor != pending || !added[1].IsPending || added[2].Actor != identity {
		t.Fatalf("added %+v", added)
	}
	if len(f.events.emitted) != 1 || f.events.emitted[0].Type != GroupMembershipAddedEvent {
		t.Fatalf("events %+v", f.events.emitted)
	}
	data := f.events.emitted[0].Data.(GroupMembershipAddedData)
	want := []EventActor{{ActorType: "user", ActorID: accepted.ID}, {ActorType: "identity", ActorID: identity.ID}}
	if data.GroupID != f.group.ID || data.OrgID != f.orgID || len(data.Members) != 2 || data.Members[0] != want[0] || data.Members[1] != want[1] {
		t.Fatalf("event data %+v", data)
	}
}

func TestGroupMembers_AddMembers_TakesEachActorsOrgAccessLock(t *testing.T) {
	f := newGroupMembersFixture(t)
	user := f.orgMember(t, models.ActorUser)
	f.add(t, GroupMemberToAdd{Actor: user})
	if len(f.locks.taken) != 1 || f.locks.taken[0] != "org-access-reconcile:"+user.ID.String() {
		t.Fatalf("locks %v", f.locks.taken)
	}
}

func TestGroupMembers_AddMembers_SkipsExistingAndEmitsNothingWhenNoneIsNew(t *testing.T) {
	f := newGroupMembersFixture(t)
	user := f.orgMember(t, models.ActorUser)
	f.add(t, GroupMemberToAdd{Actor: user})
	f.events.emitted = nil

	if added := f.add(t, GroupMemberToAdd{Actor: user}); len(added) != 0 {
		t.Fatalf("added %+v", added)
	}
	if len(f.events.emitted) != 0 || len(f.members.All()) != 1 {
		t.Fatalf("events %+v, rows %d", f.events.emitted, len(f.members.All()))
	}
}

func TestGroupMembers_AddMembers_AddsAnActorListedTwiceOnce(t *testing.T) {
	f := newGroupMembersFixture(t)
	user := f.orgMember(t, models.ActorUser)
	added := f.add(t, GroupMemberToAdd{Actor: user}, GroupMemberToAdd{Actor: user})
	if len(added) != 1 || len(f.members.All()) != 1 {
		t.Fatalf("added %+v", added)
	}
}

func TestGroupMembers_AddMembers_RefusesAnOutsiderAndAddsNobody(t *testing.T) {
	f := newGroupMembersFixture(t)
	member := f.orgMember(t, models.ActorUser)
	outsider := models.Actor{Kind: models.ActorIdentity, ID: uuid.New()}

	err := f.inTx(t, func(ctx context.Context, tx *GroupMembersTx) error {
		_, err := tx.AddMembers(ctx, f.group, []GroupMemberToAdd{{Actor: member}, {Actor: outsider}})
		return err
	})

	var apiErr *errutil.Error
	if !errors.As(err, &apiErr) || apiErr.Status != http.StatusForbidden ||
		apiErr.Message != "Identity with id "+outsider.ID.String()+" is not part of the organization" {
		t.Fatalf("got %v", err)
	}
	if len(f.members.All()) != 0 || len(f.events.emitted) != 0 {
		t.Fatalf("state changed: rows %d, events %d", len(f.members.All()), len(f.events.emitted))
	}
}

func TestGroupMembers_AddMembers_RollsBackWithTheCallersTransaction(t *testing.T) {
	f := newGroupMembersFixture(t)
	user := f.orgMember(t, models.ActorUser)
	failure := errors.New("caller failed")

	err := f.inTx(t, func(ctx context.Context, tx *GroupMembersTx) error {
		if _, err := tx.AddMembers(ctx, f.group, []GroupMemberToAdd{{Actor: user}}); err != nil {
			return err
		}
		return failure
	})

	if !errors.Is(err, failure) || len(f.members.All()) != 0 {
		t.Fatalf("got %v, rows %d", err, len(f.members.All()))
	}
}

func TestGroupMembers_RemoveMembers_RemovesPendingOnesAndEmitsInEveryOrgTheGroupReaches(t *testing.T) {
	f := newGroupMembersFixture(t)
	subOrg := uuid.New()
	f.members.LinkGroupToOrg(f.group.ID, subOrg)
	accepted, pending, kept := f.orgMember(t, models.ActorUser), f.orgMember(t, models.ActorUser), f.orgMember(t, models.ActorUser)
	f.add(t, GroupMemberToAdd{Actor: accepted}, GroupMemberToAdd{Actor: pending, IsPending: true}, GroupMemberToAdd{Actor: kept})
	f.events.emitted = nil

	var removed []models.GroupMember
	err := f.inTx(t, func(ctx context.Context, tx *GroupMembersTx) (err error) {
		removed, err = tx.RemoveMembers(ctx, f.group.ID, []models.Actor{accepted, pending})
		return err
	})
	if err != nil {
		t.Fatal(err)
	}

	if len(removed) != 2 || len(f.members.All()) != 1 || f.members.All()[0].Actor != kept {
		t.Fatalf("removed %+v, left %+v", removed, f.members.All())
	}
	if len(f.events.emitted) != 1 || f.events.emitted[0].Type != GroupMembershipRemovedEvent {
		t.Fatalf("events %+v", f.events.emitted)
	}
	data := f.events.emitted[0].Data.(GroupScopeData)
	if data.GroupID != f.group.ID || len(data.OrgIDs) != 2 || data.OrgIDs[0] != f.orgID || data.OrgIDs[1] != subOrg || len(data.Members) != 2 {
		t.Fatalf("event data %+v", data)
	}
}

func TestGroupMembers_RemoveMembers_EmitsNothingWhenNoActorIsInTheGroup(t *testing.T) {
	f := newGroupMembersFixture(t)
	err := f.inTx(t, func(ctx context.Context, tx *GroupMembersTx) error {
		removed, err := tx.RemoveMembers(ctx, f.group.ID, []models.Actor{{Kind: models.ActorUser, ID: uuid.New()}})
		if len(removed) != 0 {
			t.Fatalf("removed %+v", removed)
		}
		return err
	})
	if err != nil || len(f.events.emitted) != 0 {
		t.Fatalf("got %v, events %+v", err, f.events.emitted)
	}
}

func TestGroupMembers_ListsEachGroupsUsersPendingIncludedAndLeavesOutEmptyGroups(t *testing.T) {
	f := newGroupMembersFixture(t)
	empty := f.members.NewGroup(f.orgID)
	accepted, pending := f.orgMember(t, models.ActorUser), f.orgMember(t, models.ActorUser)
	f.add(t, GroupMemberToAdd{Actor: accepted}, GroupMemberToAdd{Actor: pending, IsPending: true}, GroupMemberToAdd{Actor: f.orgMember(t, models.ActorIdentity)})

	byGroup, err := f.svc.ListUserIDsByGroupIDs(t.Context(), []uuid.UUID{f.group.ID, empty}, pgtx.Replica)
	if err != nil {
		t.Fatal(err)
	}
	if _, listed := byGroup[empty]; listed || len(byGroup[f.group.ID]) != 2 {
		t.Fatalf("got %v", byGroup)
	}
}

func TestGroupMembers_Within_ReadsAMemberAddedInTheCallersTransaction(t *testing.T) {
	f := newGroupMembersFixture(t)
	user := f.orgMember(t, models.ActorUser)
	err := f.inTx(t, func(ctx context.Context, tx *GroupMembersTx) error {
		if _, err := tx.AddMembers(ctx, f.group, []GroupMemberToAdd{{Actor: user}}); err != nil {
			return err
		}
		found, err := tx.FindMembers(ctx, f.group.ID, []models.Actor{user})
		if err != nil {
			return err
		}
		ids, err := tx.ListUserIDs(ctx, f.group.ID)
		if len(found) != 1 || len(ids) != 1 || ids[0] != user.ID {
			t.Fatalf("found %+v, ids %v", found, ids)
		}
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
}
