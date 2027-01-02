package service_test

import (
	"context"
	"log/slog"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/projectmember/models"
	"github.com/infisical/api/internal/domain/platform/projectmember/service"
	"github.com/infisical/api/internal/domain/platform/projectmember/store"
	projectmembertest "github.com/infisical/api/internal/domain/platform/projectmember/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type updateStubs struct {
	denied   bool
	recorded []string
}

func (u *updateStubs) GetProjectRules(context.Context, *auth.Identity, string) (*casl.Ability, error) {
	if u.denied {
		return nil, errutil.Forbidden("edit refused")
	}
	return casl.NewAbility([]casl.Rule{{Action: casl.StringList{"manage"}, Subject: casl.StringList{"all"}}})
}

func (*updateStubs) ResolveMemberRoles(_ context.Context, _ *models.Project, slugs []string, _ bool) ([]casl.RolePermission, access.CustomRoleIDs, error) {
	for _, slug := range slugs {
		if slug == "unknown-role" {
			return nil, nil, errutil.NotFound("role not found")
		}
	}
	return nil, nil, nil
}

func (u *updateStubs) RecordRoleUpdate(_ context.Context, _ *auth.Identity, _ string, _ uuid.UUID, slugs []string) {
	u.recorded = slugs
}

func TestUpdateRoles(t *testing.T) {
	ctx := t.Context()
	f := projectmembertest.NewFakeStore()
	org := f.NewOrg()
	project := f.NewProject(org)
	user := f.NewUser("test@example.com")
	member := f.AddMember(project, user, "member")
	actor := &auth.Identity{OrgID: org, ActorID: uuid.New()}
	deps := &updateStubs{}
	svc := service.New(ctx, slog.New(slog.DiscardHandler), &service.Deps{Store: f, Update: service.UpdateDeps{
		Permission: deps, Effects: deps, Tx: pgtx.NewInMemoryRunner[store.Store](f, f.SnapshotMutations),
	}})
	assertRoles := func(want string) {
		t.Helper()
		m, err := f.FindByUser(ctx, org, project, user)
		require.NoError(t, err)
		require.Len(t, m.Roles, 1)
		require.Equal(t, want, m.Roles[0].Role)
	}
	deps.denied = true
	_, err := svc.UpdateRoles(ctx, actor, project, uuid.NewString(), []access.RoleInput{{Role: "viewer"}}, true)
	require.ErrorContains(t, err, "Membership with id")
	_, err = svc.UpdateRoles(ctx, actor, project, member.String(), []access.RoleInput{{Role: "viewer"}}, true)
	require.ErrorContains(t, err, "edit refused")
	deps.denied = false
	_, err = svc.UpdateRoles(ctx, actor, project, member.String(), nil, true)
	require.ErrorContains(t, err, "at least one permanent role")
	_, err = svc.UpdateRoles(ctx, actor, project, member.String(), []access.RoleInput{{Role: "unknown-role"}}, true)
	require.ErrorContains(t, err, "role not found")
	assertRoles("member")
	require.Empty(t, deps.recorded)
	got, err := svc.UpdateRoles(ctx, actor, project, member.String(), []access.RoleInput{{Role: "viewer"}}, true)
	require.NoError(t, err)
	require.Equal(t, member, got.ID())
	require.Equal(t, []string{"viewer"}, deps.recorded)
	assertRoles("viewer")
}
