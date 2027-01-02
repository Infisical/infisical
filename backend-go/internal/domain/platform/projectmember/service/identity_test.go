package service_test

import (
	"context"
	"log/slog"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/projectmember/models"
	"github.com/infisical/api/internal/domain/platform/projectmember/service"
	"github.com/infisical/api/internal/domain/platform/projectmember/store"
	projectmembertest "github.com/infisical/api/internal/domain/platform/projectmember/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type identityEffects struct{ fail bool }

func (e *identityEffects) CleanProjectIdentity(context.Context, *pgtx.Tx, *access.Membership) error {
	if e.fail {
		return errutil.BadRequest("cleanup failed")
	}
	return nil
}
func (*identityEffects) RecordProjectIdentityChange(context.Context, *auth.Identity, string, uuid.UUID, bool) {
}

func TestIdentityMembershipLifecycle(t *testing.T) {
	ctx := t.Context()
	f := projectmembertest.NewFakeStore()
	org := f.NewOrg()
	projectID := f.NewProject(org)
	id := f.NewIdentity(org, "deployment")
	a := &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: org}
	perm := &updateStubs{}
	effects := &identityEffects{}
	svc := service.New(ctx, slog.New(slog.DiscardHandler), &service.Deps{Store: f, Identity: effects, Update: service.UpdateDeps{
		Permission: perm, Tx: pgtx.NewInMemoryRunner[store.Store](f, f.SnapshotMutations),
	}})
	scope := access.ProjectScope(org, projectID)
	memberRole := []access.RoleInput{{Role: "member"}}
	rows, count, err := svc.ListIdentityMemberships(ctx, a, projectID, models.IdentityPage{})
	require.NoError(t, err)
	require.Empty(t, rows)
	require.Zero(t, count)
	_, err = svc.AddIdentityMembership(ctx, a, projectID, id.String(), memberRole)
	require.ErrorContains(t, err, "is not an active member")
	current, err := f.IdentityMember(ctx, scope, id)
	require.NoError(t, err)
	require.Nil(t, current)
	orgMembership, err := access.NewMembership(access.NewMembershipInput{
		Scope: access.OrgScope(org), Actor: access.Actor{Kind: access.ActorIdentity, ID: id}, Roles: memberRole}, time.Now())
	require.NoError(t, err)
	require.NoError(t, f.InsertMembership(ctx, orgMembership))
	_, err = svc.AddIdentityMembership(ctx, a, projectID, id.String(), nil)
	require.ErrorContains(t, err, "must have at least one permanent role")
	added, err := svc.AddIdentityMembership(ctx, a, projectID, id.String(), memberRole)
	require.NoError(t, err)
	got, err := svc.IdentityMembershipByMembership(ctx, a, added.ID().String())
	require.NoError(t, err)
	require.Equal(t, id, got.Identity.ID)
	gone, err := svc.IdentityMembershipByMembership(ctx, &auth.Identity{OrgID: uuid.New()}, added.ID().String())
	require.ErrorContains(t, err, "not found")
	require.Nil(t, gone)
	got, err = svc.IdentityMembershipByIdentity(ctx, a, projectID, id.String())
	require.NoError(t, err)
	require.Equal(t, added.ID(), got.Membership.ID)
	_, err = svc.AddIdentityMembership(ctx, a, projectID, id.String(), memberRole)
	require.ErrorContains(t, err, "already a member")
	perm.denied = true
	_, err = svc.UpdateIdentityMembership(ctx, a, projectID, id.String(), []access.RoleInput{{Role: "viewer"}})
	require.ErrorContains(t, err, "edit refused")
	current, err = f.IdentityMember(ctx, scope, id)
	require.NoError(t, err)
	require.Equal(t, added.Record(), current.Record())
	perm.denied = false
	updated, err := svc.UpdateIdentityMembership(ctx, a, projectID, id.String(), []access.RoleInput{{Role: "viewer"}})
	require.NoError(t, err)
	require.Equal(t, "viewer", updated.Roles()[0].Record().Role)
	effects.fail = true
	_, err = svc.RemoveIdentityMembership(ctx, a, projectID, id.String(), true)
	require.ErrorContains(t, err, "cleanup failed")
	current, err = f.IdentityMember(ctx, scope, id)
	require.NoError(t, err)
	require.Equal(t, updated.Record(), current.Record())
	effects.fail = false
	removed, err := svc.RemoveIdentityMembership(ctx, a, projectID, id.String(), false)
	require.NoError(t, err)
	require.Equal(t, added.ID(), removed.ID())
	_, err = svc.IdentityMembershipByIdentity(ctx, a, projectID, id.String())
	require.ErrorContains(t, err, "not found")
}
