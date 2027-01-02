package service_test

import (
	"context"
	"io"
	"log/slog"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/group/models"
	"github.com/infisical/api/internal/domain/platform/group/service"
	"github.com/infisical/api/internal/domain/platform/group/store"
	grouptest "github.com/infisical/api/internal/domain/platform/group/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type deletePermission struct{ delete, boundary error }

func (p deletePermission) AssertGroupDelete(context.Context, *auth.Identity) error { return p.delete }
func (p deletePermission) AssertDeleteBoundary(context.Context, *auth.Identity, []string) error {
	return p.boundary
}

type deletePlan bool

func (p deletePlan) AllowsGroups(context.Context, uuid.UUID) bool { return bool(p) }

type deleteEffects struct {
	emitted, recorded int
	unlinked          bool
}

func (e *deleteEffects) EmitGroupRemoval(_ context.Context, _ *pgtx.Tx, _, _ uuid.UUID, unlink bool, _ []models.GroupActor) error {
	e.emitted++
	e.unlinked = unlink
	return nil
}

func (e *deleteEffects) RecordGroupRemoval(context.Context, *auth.Identity, *models.OrgGroup, bool) {
	e.recorded++
}

func (*deleteEffects) CleanupGroupRemoval(context.Context, *pgtx.Tx, uuid.UUID, uuid.UUID, bool, []models.GroupActor) error {
	return nil
}

func TestDeleteGroup(t *testing.T) {
	denied := errutil.Forbidden("denied")
	for _, tc := range []struct {
		name                      string
		linked, subActor, missing bool
		blockPlan                 bool
		permission                deletePermission
		wantError                 string
		wantBumps                 int
	}{
		{name: "delete owned"},
		{name: "unlink in sub-organization", linked: true, subActor: true, wantBumps: 1},
		{name: "protect linked group", linked: true, wantError: "linked by sub-organizations"},
		{name: "edit before plan or lookup", missing: true, blockPlan: true, permission: deletePermission{delete: denied}, wantError: "denied"},
		{name: "plan before lookup", missing: true, blockPlan: true, wantError: "plan restriction"},
		{name: "group absent", missing: true, wantError: "Cannot find group"},
		{name: "boundary before links", linked: true, permission: deletePermission{boundary: denied}, wantError: "denied"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := t.Context()
			f := grouptest.NewFakeStore()
			root, sub := f.NewOrg(), f.NewOrg()
			groupID := f.NewGroup(root, "operators")
			f.AddIdentityToGroup(groupID, f.NewIdentity(root, "worker"))
			if tc.linked {
				f.LinkGroupToOrg(groupID, sub)
			}
			orgID, target := root, groupID
			if tc.subActor {
				orgID = sub
			}
			if tc.missing {
				target = uuid.New()
			}
			identity := &identityEffects{}
			effects := &deleteEffects{}
			svc := service.New(ctx, slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
				Store: f, IdentityWrite: service.IdentityWriteDeps{Effects: identity},
				GroupDelete: service.GroupDeleteDeps{
					Permission: tc.permission, Plan: deletePlan(!tc.blockPlan), Effects: effects, Cleanup: effects,
					Tx: pgtx.NewInMemoryRunner[store.Store](f, func() func() { return func() {} }),
				},
			})
			group, err := svc.DeleteGroup(ctx, &auth.Identity{OrgID: orgID}, target)
			owned, findErr := f.FindInOrg(ctx, root, groupID)
			require.NoError(t, findErr)
			link, findErr := f.FindInOrg(ctx, sub, groupID)
			require.NoError(t, findErr)
			if tc.wantError != "" {
				require.ErrorContains(t, err, tc.wantError)
				require.Nil(t, group)
				require.NotNil(t, owned)
				require.Equal(t, tc.linked, link != nil)
				require.Zero(t, effects.emitted)
				require.Zero(t, effects.recorded)
				require.Zero(t, identity.usage)
				require.Zero(t, identity.bump)
				return
			}
			require.NoError(t, err)
			require.Equal(t, groupID, group.ID)
			require.Nil(t, link)
			require.Equal(t, tc.subActor, owned != nil)
			require.Equal(t, 1, effects.emitted)
			require.Equal(t, 1, effects.recorded)
			require.Equal(t, tc.subActor, effects.unlinked)
			require.Equal(t, 1, identity.usage)
			require.Equal(t, tc.wantBumps, identity.bump)
		})
	}
}
