package service_test

import (
	"context"
	"log/slog"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	ac "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	perm "github.com/infisical/api/internal/domain/platform/organizations/orgpermission"
	"github.com/infisical/api/internal/domain/platform/orgmembership/service"
	"github.com/infisical/api/internal/domain/platform/orgmembership/store"
	fake "github.com/infisical/api/internal/domain/platform/orgmembership/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type policy struct{}

func (policy) GetOrgPermission(context.Context, *auth.Identity, uuid.UUID, perm.ActionScope) (*perm.Permission, error) {
	return &perm.Permission{ActorPermission: casl.NewActorPermission(casl.MustAbility([]casl.Rule{
		{Action: casl.StringList{"manage"}, Subject: casl.StringList{"all"}},
	}), false)}, nil
}
func (policy) HeldRolePermissions(context.Context, uuid.UUID, []string) ([]perm.RolePermission, error) {
	return nil, nil
}

type groups struct{ group *ac.Group }

func (g groups) FindOwnedByOrg(_ context.Context, org, id uuid.UUID) (*ac.Group, error) {
	if g.group.OrgID() == org && g.group.ID() == id {
		return g.group, nil
	}
	return nil, nil
}
func TestUnlinkRejectsApproverAndUnfinishedCleanup(t *testing.T) {
	org, root, group := uuid.New(), uuid.New(), uuid.New()
	link := ac.RestoreMembership(ac.MembershipRecord{ID: uuid.New(), Scope: ac.OrgScope(org), Actor: ac.Actor{ID: group, Kind: ac.ActorGroup}})
	f := &fake.FakeStore{Link: link, Policies: []string{"Policy"}}
	s := service.New(t.Context(), slog.New(slog.DiscardHandler), &service.Deps{
		Store: f, Tx: pgtx.NewInMemoryRunner[store.Store](f, f.Snapshot), Permissions: policy{}, Groups: groups{ac.RestoreGroup(ac.GroupRecord{ID: group, OrgID: root, Name: "Group"})},
	})
	actor := &auth.Identity{OrgID: org, RootOrgID: root}
	_, _, err := s.UnlinkGroup(t.Context(), actor, group)
	require.ErrorContains(t, err, "approver")
	require.Same(t, link, f.Link)
	f.Policies = nil
	f.Cleanup = true
	_, _, err = s.UnlinkGroup(t.Context(), actor, group)
	require.ErrorContains(t, err, "cleanup")
	require.Same(t, link, f.Link)
	f.Cleanup = false
	out, name, err := s.UnlinkGroup(t.Context(), actor, group)
	require.NoError(t, err)
	require.Equal(t, link.ID(), out.ID)
	require.Equal(t, "Group", name)
	require.Nil(t, f.Link)
	_, _, err = s.UnlinkGroup(t.Context(), actor, group)
	require.ErrorContains(t, err, "doesn't have membership")
}
