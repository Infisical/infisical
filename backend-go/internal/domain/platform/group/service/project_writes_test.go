package service_test

import (
	"context"
	"io"
	"log/slog"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/group/models"
	"github.com/infisical/api/internal/domain/platform/group/service"
	"github.com/infisical/api/internal/domain/platform/group/store"
	grouptest "github.com/infisical/api/internal/domain/platform/group/testing"
	license "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type projectWriteTestDeps struct {
	t                *testing.T
	denied, approver bool
	effects          []service.Action
}

func (d *projectWriteTestDeps) GetProjectRules(context.Context, *auth.Identity, string) (*casl.Ability, error) {
	if d.denied {
		return nil, errutil.Forbidden("permission rejected")
	}
	return casl.NewAbility([]casl.Rule{{Action: casl.StringList{"manage"}, Subject: casl.StringList{"all"}}})
}

func (*projectWriteTestDeps) ResolveProjectRoles(_ context.Context, _ *models.ProjectScope, slugs []string, ignoreMissing bool) ([]casl.RolePermission, access.CustomRoleIDs, error) {
	if len(slugs) > 0 && slugs[0] == "unknown-role" && !ignoreMissing {
		return nil, nil, errutil.NotFound("role missing")
	}
	return make([]casl.RolePermission, 0, len(slugs)), nil, nil
}

func (d *projectWriteTestDeps) ProjectPlan(context.Context, uuid.UUID) *license.Plan {
	d.t.Fatal("test must not fetch a plan for permanent built-in roles")
	return nil
}

func (*projectWriteTestDeps) ProjectResourceLimits(context.Context, uuid.UUID) license.ResourceLimits {
	return license.NoResourceLimits()
}

func (d *projectWriteTestDeps) AssertNotApprover(context.Context, string, uuid.UUID) error {
	if d.approver {
		return errutil.BadRequest("group is an approver")
	}
	return nil
}

func (*projectWriteTestDeps) CleanupProjectGroup(context.Context, *pgtx.Tx, *access.Membership) error {
	return nil
}

func (d *projectWriteTestDeps) RecordProjectGroup(_ context.Context, _ *auth.Identity, action service.Action, _ string, _ *models.OrgGroup, _ []access.RoleInput, _ bool) {
	d.effects = append(d.effects, action)
}

func TestProjectGroupWrites(t *testing.T) {
	ctx := t.Context()
	f := grouptest.NewFakeStore()
	orgID, otherOrg := f.NewOrg(), f.NewOrg()
	projectID := f.NewProject(orgID, "operator-project")
	groupID := f.NewGroup(orgID, "operator-group")
	foreignGroup := f.NewGroup(otherOrg, "foreign-group")
	actor := &auth.Identity{OrgID: orgID, ActorID: uuid.New()}
	deps := &projectWriteTestDeps{t: t}
	usage := &identityEffects{}
	svc := service.New(ctx, slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
		Store: f, ProjectPermission: allowProjectGroups{},
		IdentityWrite: service.IdentityWriteDeps{Effects: usage},
		ProjectWrite: service.ProjectWriteDeps{
			Permission: deps, Policy: deps, Effects: deps, Tx: pgtx.NewInMemoryRunner[store.Store](f, func() func() { return func() {} }),
		},
	})
	in := service.ProjectGroupChange{ProjectID: projectID, Group: groupID.String(), Roles: []access.RoleInput{{Role: "member"}}}
	assertMember := func(want string) {
		t.Helper()
		member, err := f.FindGroupProjectMember(ctx, access.ProjectScope(orgID, projectID), groupID)
		require.NoError(t, err)
		if want == "" {
			require.Nil(t, member)
		} else {
			require.NotNil(t, member)
			require.Equal(t, []string{want}, member.BoundedRoleSlugs(member.CreatedAt()))
		}
	}
	empty := in
	empty.Roles = nil
	_, err := svc.CreateProjectGroup(ctx, actor, empty)
	require.ErrorContains(t, err, "at least one permanent role")
	deps.denied = true
	_, err = svc.CreateProjectGroup(ctx, actor, in)
	require.ErrorContains(t, err, "permission rejected")
	deps.denied = false
	foreign := in
	foreign.Group = foreignGroup.String()
	_, err = svc.CreateProjectGroup(ctx, actor, foreign)
	require.ErrorContains(t, err, "missing organization membership")
	assertMember("")
	require.Empty(t, deps.effects)

	added, err := svc.CreateProjectGroup(ctx, actor, in)
	require.NoError(t, err)
	require.Equal(t, added.Membership.ID(), added.Full.ID)
	assertMember("member")
	_, err = svc.CreateProjectGroup(ctx, actor, in)
	require.ErrorContains(t, err, "already a member")
	require.Len(t, deps.effects, 1)

	unknown := in
	unknown.Roles = []access.RoleInput{{Role: "unknown-role"}}
	_, err = svc.UpdateProjectGroup(ctx, actor, unknown)
	require.ErrorContains(t, err, "role missing")
	assertMember("member")
	require.Len(t, deps.effects, 1)
	in.Roles = []access.RoleInput{{Role: "viewer"}}
	updated, err := svc.UpdateProjectGroup(ctx, actor, in)
	require.NoError(t, err)
	require.Equal(t, added.Membership.ID(), updated.Membership.ID())
	assertMember("viewer")

	deps.approver = true
	_, err = svc.DeleteProjectGroup(ctx, actor, in)
	require.ErrorContains(t, err, "group is an approver")
	assertMember("viewer")
	require.Len(t, deps.effects, 2)
	deps.approver = false
	removed, err := svc.DeleteProjectGroup(ctx, actor, in)
	require.NoError(t, err)
	require.Equal(t, added.Membership.ID(), removed.Membership.ID())
	_, err = svc.DeleteProjectGroup(ctx, actor, in)
	require.ErrorContains(t, err, "doesn't have membership")
	_, err = svc.UpdateProjectGroup(ctx, actor, in)
	require.ErrorContains(t, err, "doesn't have membership")
	assertMember("")
	require.Equal(t, []service.Action{service.ProjectGroupCreate, service.ProjectGroupUpdate, service.ProjectGroupDelete}, deps.effects)
	require.Equal(t, 2, usage.usage)

	legacy := in
	legacy.Group, legacy.Legacy = "operator-group", true
	f.LinkGroupToOrg(f.NewGroup(otherOrg, "operator-group"), orgID)
	_, err = svc.CreateProjectGroup(ctx, actor, legacy)
	require.ErrorContains(t, err, "Multiple groups")
	legacy.Group = "nonexistent"
	_, err = svc.CreateProjectGroup(ctx, actor, legacy)
	require.ErrorContains(t, err, "Failed to find group with name nonexistent")
	legacy.Group = groupID.String()
	added, err = svc.CreateProjectGroup(ctx, actor, legacy)
	require.NoError(t, err)
	require.Nil(t, added.Full)
	assertMember("viewer")
}

type allowProjectGroups struct{}

func (allowProjectGroups) AssertGroups(context.Context, *auth.Identity, string, service.Action) error {
	return nil
}
