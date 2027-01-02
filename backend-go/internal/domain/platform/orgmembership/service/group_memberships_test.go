package service_test

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	perm "github.com/infisical/api/internal/domain/platform/organizations/orgpermission"
	"github.com/infisical/api/internal/domain/platform/orgmembership/models"
	"github.com/infisical/api/internal/domain/platform/orgmembership/service"
	"github.com/infisical/api/internal/domain/platform/orgmembership/store"
	fake "github.com/infisical/api/internal/domain/platform/orgmembership/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type rulesPolicy []casl.Rule

func (p rulesPolicy) GetOrgPermission(context.Context, *auth.Identity, uuid.UUID, perm.ActionScope) (*perm.Permission, error) {
	return &perm.Permission{ActorPermission: casl.NewActorPermission(casl.MustAbility(p), false)}, nil
}
func (rulesPolicy) HeldRolePermissions(context.Context, uuid.UUID, []string) ([]perm.RolePermission, error) {
	return nil, nil
}

func groupMembershipService(t *testing.T, rules rulesPolicy) (*service.Service, fake.GroupMembershipFixture) {
	t.Helper()
	f := &fake.FakeStore{}
	fx := fake.NewGroupMembershipFixture()
	fx.Seed(f)
	return service.New(t.Context(), slog.New(slog.DiscardHandler), &service.Deps{
		Store: f, Tx: pgtx.NewInMemoryRunner[store.Store](f, f.Snapshot), Permissions: rules,
	}), fx
}

func requireStatus(t *testing.T, err error, status int, message string) {
	t.Helper()
	var e *errutil.Error
	require.True(t, errors.As(err, &e), "got %v", err)
	require.Equal(t, status, e.Status)
	if message != "" {
		require.Equal(t, message, e.Message)
	}
}

func TestGroupMembershipReads(t *testing.T) {
	readGroups := rulesPolicy{{Action: casl.StringList{perm.GroupActionRead}, Subject: casl.StringList{string(perm.SubjectGroups)}}}

	t.Run("refuses an actor who cannot read groups before looking up the group", func(t *testing.T) {
		s, fx := groupMembershipService(t, rulesPolicy{})
		actor := &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: fx.Org}
		_, _, err := s.ListGroupMemberships(t.Context(), actor, models.GroupMembershipFilter{})
		requireStatus(t, err, http.StatusForbidden, "")
		_, err = s.GetGroupMembership(t.Context(), actor, uuid.New())
		requireStatus(t, err, http.StatusForbidden, "")
	})
	t.Run("reads the actor's org", func(t *testing.T) {
		s, fx := groupMembershipService(t, readGroups)
		actor := &auth.Identity{Actor: auth.ActorTypeIdentity, ActorID: uuid.New(), OrgID: fx.Org}
		ms, total, err := s.ListGroupMemberships(t.Context(), actor, models.GroupMembershipFilter{Limit: 100})
		require.NoError(t, err)
		require.Equal(t, 2, total)
		require.Len(t, ms, 2)
		m, err := s.GetGroupMembership(t.Context(), actor, fx.Alpha)
		require.NoError(t, err)
		require.Equal(t, fx.Alpha, m.Group.ID)
		_, err = s.GetGroupMembership(t.Context(), actor, fx.Foreign)
		requireStatus(t, err, http.StatusNotFound, "Group membership not found")
	})
}
