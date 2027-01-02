package service_test

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"slices"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/group/models"
	"github.com/infisical/api/internal/domain/platform/group/service"
	"github.com/infisical/api/internal/domain/platform/group/store"
	grouptest "github.com/infisical/api/internal/domain/platform/group/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

type identityPermission struct {
	edit, boundary error
	actions        []string
}

func (p *identityPermission) AssertGroupEdit(context.Context, *auth.Identity) error {
	p.actions = append(p.actions, "edit")
	return p.edit
}

func (p *identityPermission) AssertIdentityBoundary(_ context.Context, _ *auth.Identity, _ []string, removing bool) error {
	action := "add-identities"
	if removing {
		action = "remove-identities"
	}
	p.actions = append(p.actions, action)
	return p.boundary
}

type identityMembers struct{ store *grouptest.FakeStore }

func (m identityMembers) AddIdentity(_ context.Context, group *models.OrgGroup, _, identityID uuid.UUID) (bool, error) {
	return m.store.InsertIdentityMember(group.ID, identityID), nil
}

func (m identityMembers) RemoveIdentity(_ context.Context, groupID, identityID uuid.UUID) (bool, error) {
	return m.store.DeleteIdentityMember(groupID, identityID), nil
}

type identityEffects struct {
	usage, bump, recorded int
}

func (e *identityEffects) EmitIdentityUsage(context.Context, uuid.UUID) { e.usage++ }
func (e *identityEffects) BumpRevocationVersion(context.Context, uuid.UUID) error {
	e.bump++
	return nil
}

func (e *identityEffects) RecordIdentityChange(context.Context, *auth.Identity, *models.OrgGroup, uuid.UUID, bool) {
	e.recorded++
}

func TestAddMachineIdentity(t *testing.T) {
	ctx := t.Context()
	denied := errutil.Forbidden("denied")
	for _, tc := range []struct {
		name                                    string
		removing                                bool
		initiallyMember, linked                 bool
		foreignGroup, foreignIdentity, subActor bool
		edit, boundary                          error
		wantName                                string
		wantBoundary                            bool
		wantBump                                int
	}{
		{name: "add", wantBoundary: true},
		{name: "add with sub-org access", linked: true, wantBoundary: true, wantBump: 1},
		{name: "add duplicate", initiallyMember: true, wantName: "BadRequest", wantBoundary: true},
		{name: "add denies edit before lookup", foreignGroup: true, edit: denied, wantName: "ForbiddenError"},
		{name: "add missing group", foreignGroup: true, wantName: "NotFound"},
		{name: "add rejects a linked group", linked: true, subActor: true, wantName: "ForbiddenError"},
		{name: "add denies boundary before identity lookup", foreignIdentity: true, boundary: denied, wantName: "ForbiddenError", wantBoundary: true},
		{name: "add missing identity", foreignIdentity: true, wantName: "NotFound", wantBoundary: true},
		{name: "remove", removing: true, initiallyMember: true, wantBoundary: true},
		{name: "remove with sub-org access", removing: true, initiallyMember: true, linked: true, wantBoundary: true, wantBump: 1},
		{name: "remove non-member", removing: true, wantName: "ForbiddenError", wantBoundary: true},
		{name: "remove denies edit before lookup", removing: true, foreignGroup: true, edit: denied, wantName: "ForbiddenError"},
		{name: "remove missing group", removing: true, foreignGroup: true, wantName: "NotFound"},
		{name: "remove rejects linked group", removing: true, initiallyMember: true, linked: true, subActor: true, wantName: "ForbiddenError"},
		{name: "remove denies boundary before identity lookup", removing: true, foreignIdentity: true, boundary: denied, wantName: "ForbiddenError", wantBoundary: true},
		{name: "remove missing identity", removing: true, foreignIdentity: true, wantName: "NotFound", wantBoundary: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := grouptest.NewFakeStore()
			root, sub := f.NewOrg(), f.NewOrg()
			groupID := f.NewGroup(root, "operators")
			if tc.linked {
				f.LinkGroupToOrg(groupID, sub)
			}
			orgID := root
			if tc.subActor {
				orgID = sub
			}
			identityID := uuid.New()
			if !tc.foreignIdentity {
				identityID = f.NewIdentity(root, "worker")
			}
			if tc.initiallyMember {
				f.AddIdentityToGroup(groupID, identityID)
			}
			target := groupID
			if tc.foreignGroup {
				target = uuid.New()
			}
			actor := &auth.Identity{OrgID: orgID, RootOrgID: root}
			permission := &identityPermission{edit: tc.edit, boundary: tc.boundary}
			effects := &identityEffects{}
			svc := service.New(ctx, slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
				Store: f,
				IdentityWrite: service.IdentityWriteDeps{
					Permission: permission, Members: identityMembers{store: f}, Effects: effects,
				},
			})

			change := svc.AddMachineIdentity
			boundaryAction := "add-identities"
			if tc.removing {
				change = svc.RemoveMachineIdentity
				boundaryAction = "remove-identities"
			}
			err := change(ctx, actor, target, identityID)
			wantMember := !tc.removing
			if tc.wantName == "" {
				if err != nil || effects.usage != 1 || effects.bump != tc.wantBump || effects.recorded != 1 {
					t.Fatalf("identity change: err=%v, effects=%+v", err, effects)
				}
			} else {
				var e *errutil.Error
				if !errors.As(err, &e) || e.Name != tc.wantName {
					t.Fatalf("got %v, want %s", err, tc.wantName)
				}
				wantMember = tc.initiallyMember
				if effects.usage != 0 || effects.bump != 0 || effects.recorded != 0 {
					t.Fatalf("rejection published effects: %+v", effects)
				}
			}
			wantActions := []string{"edit"}
			if tc.wantBoundary {
				wantActions = append(wantActions, boundaryAction)
			}
			if !slices.Equal(permission.actions, wantActions) {
				t.Fatalf("permission checks = %v, want %v", permission.actions, wantActions)
			}
			_, members, err := f.ListPossibleMachineIdentities(ctx, &store.MachineIdentitiesQuery{
				OrgID: root, GroupID: groupID, Filter: models.MachineIdentityFilterAssigned,
			})
			if err != nil || (members == 1) != wantMember {
				t.Fatalf("assigned count = %d, %v; want member=%v", members, err, wantMember)
			}
		})
	}
}
