package service_test

import (
	"context"
	"encoding/json"
	"log/slog"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	license "github.com/infisical/api/internal/domain/platform/license/models"
	projectmodels "github.com/infisical/api/internal/domain/platform/projects/models"
	"github.com/infisical/api/internal/domain/platform/projecttemplate/models"
	"github.com/infisical/api/internal/domain/platform/projecttemplate/service"
	projecttemplatetest "github.com/infisical/api/internal/domain/platform/projecttemplate/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/limits"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type permissions struct{ denied map[string]bool }

func (p permissions) AssertProjectTemplates(_ context.Context, _ *auth.Identity, _ uuid.UUID, action string) error {
	if p.denied[action] {
		return errutil.Forbidden("You are not allowed to %s on project-templates", action)
	}
	return nil
}

type plans struct{ plan *license.Plan }

func (p plans) Plan(context.Context, uuid.UUID) *license.Plan      { return p.plan }
func (p plans) Resources(context.Context, uuid.UUID) limits.Limits { return limits.None() }

func plan(t *testing.T, features string) *license.Plan {
	t.Helper()
	p, err := license.PlanFromJSON([]byte(features))
	require.NoError(t, err)
	return p
}

type fixture struct {
	svc   *service.Service
	store *projecttemplatetest.FakeStore
	perm  *permissions
	plans *plans
	actor *auth.Identity
}

func setup(t *testing.T) *fixture {
	t.Helper()
	st := projecttemplatetest.NewFakeStore()
	f := &fixture{store: st, perm: &permissions{denied: map[string]bool{}},
		plans: &plans{plan: plan(t, `{"projectTemplates": true}`)},
		actor: &auth.Identity{ActorID: uuid.New(), OrgID: uuid.New()}}
	f.svc = service.New(context.Background(), slog.Default(), &service.Deps{
		Store: st, Tx: pgtx.NewInMemoryRunner(service.Stores{Templates: st}, st.Snapshot),
		OrgPermission: f.perm, Plans: f.plans,
		IsBuiltInRole: func(s string) bool { return s == "admin" || s == "member" || s == "viewer" || s == "no-access" },
	})
	return f
}

func role(slug string) service.RoleInput {
	return service.RoleInput{Role: models.PackedRole{Slug: slug, Name: slug, Permissions: json.RawMessage(`[["read","secrets"]]`)},
		RawPermissions: `[{"subject":"secrets","action":["read"]}]`}
}

func create(t *testing.T, f *fixture, in service.CreateInput) *service.View {
	t.Helper()
	v, err := f.svc.Create(context.Background(), f.actor, in)
	require.NoError(t, err)
	return v
}

func count(t *testing.T, f *fixture) int {
	t.Helper()
	list, err := f.store.ListByOrg(context.Background(), f.actor.OrgID, "")
	require.NoError(t, err)
	return len(list)
}

func TestCreate_SecretManagerGetsDefaultEnvironmentsAndMembers(t *testing.T) {
	f := setup(t)
	f.store.AddOrgUser(f.actor.OrgID, "ada@example.com")
	v := create(t, f, service.CreateInput{Name: "base", Type: projectmodels.TypeSecretManager, Roles: []service.RoleInput{role("deployer")},
		Members: service.MembersInput{UsersSet: true, Users: []service.UserInput{{Username: "ada@example.com", Roles: []string{"deployer"}}}}})
	require.Len(t, v.Template.Environments(), 3)
	require.Equal(t, "ada@example.com", v.Members.Users[0].Username)
	require.Equal(t, []string{"deployer"}, v.Members.Users[0].Roles)
}

func TestCreate_Rejections(t *testing.T) {
	cases := []struct {
		name    string
		arrange func(f *fixture)
		in      service.CreateInput
		message string
	}{
		{"plan without templates", func(f *fixture) { f.plans.plan = plan(t, `{}`) },
			service.CreateInput{Name: "a", Type: projectmodels.TypeSecretManager},
			"Failed to create project template due to plan restriction. Upgrade plan to access project templates."},
		{"permission", func(f *fixture) { f.perm.denied["create"] = true },
			service.CreateInput{Name: "a", Type: projectmodels.TypeSecretManager}, "You are not allowed to create on project-templates"},
		{"cert manager", nil, service.CreateInput{Name: "a", Type: projectmodels.TypeCertificateManager},
			"Certificate Manager project templates are not supported"},
		{"environments on kms", nil, service.CreateInput{Name: "a", Type: projectmodels.TypeKMS, EnvironmentsSet: true,
			Environments: []models.Environment{{Name: "Dev", Slug: "dev", Position: 1}}},
			"Cannot configure environments for non-SecretManager project templates"},
		{"unknown user", nil, service.CreateInput{Name: "a", Type: projectmodels.TypeSecretManager,
			Members: service.MembersInput{UsersSet: true, Users: []service.UserInput{{Username: "ghost@example.com", Roles: []string{"admin"}}}}},
			"The following users are not members of this organization: ghost@example.com"},
		{"unknown group", nil, service.CreateInput{Name: "a", Type: projectmodels.TypeSecretManager,
			Members: service.MembersInput{GroupsSet: true, Groups: []service.GroupInput{{GroupSlug: "ops", Roles: []string{"admin"}}}}},
			"The following groups do not exist in this organization: ops"},
		{"group with unknown role", func(f *fixture) { f.store.AddOrgGroup(f.actor.OrgID, "ops") },
			service.CreateInput{Name: "a", Type: projectmodels.TypeSecretManager,
				Members: service.MembersInput{GroupsSet: true, Groups: []service.GroupInput{{GroupSlug: "ops", Roles: []string{"nope"}}}}},
			`Group "ops" references invalid role slug "nope". Role must be a predefined role or defined in the template roles.`},
		{"duplicate managed identity names", nil, service.CreateInput{Name: "a", Type: projectmodels.TypeSecretManager,
			ManagedIdentities: []models.ManagedIdentity{{Name: "ci", Roles: []string{"admin"}}, {Name: "ci", Roles: []string{"admin"}}}},
			"Project-managed identity names must be unique within the template"},
		{"unsafe role template", nil, service.CreateInput{Name: "a", Type: projectmodels.TypeSecretManager,
			Roles: []service.RoleInput{{Role: role("r").Role, RawPermissions: `[{"conditions":{"secretPath":"{{{identity.id}}}"}}]`}}},
			"Template sanitization failed: Project Template Role"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := setup(t)
			if tc.arrange != nil {
				tc.arrange(f)
			}
			_, err := f.svc.Create(context.Background(), f.actor, tc.in)
			require.ErrorContains(t, err, tc.message)
			require.Zero(t, count(t, f))
		})
	}
}

func TestCreate_DuplicateNameLeavesOriginal(t *testing.T) {
	f := setup(t)
	create(t, f, service.CreateInput{Name: "base", Type: projectmodels.TypeSecretManager})
	_, err := f.svc.Create(context.Background(), f.actor, service.CreateInput{Name: "base", Type: projectmodels.TypeKMS})
	require.ErrorContains(t, err, `A project template with the name "base" already exists.`)
	require.Equal(t, 1, count(t, f))
}

func TestCreate_FailedMemberWriteRollsBack(t *testing.T) {
	f := setup(t)
	f.store.FailWrites()
	_, err := f.svc.Create(context.Background(), f.actor, service.CreateInput{Name: "base", Type: projectmodels.TypeSecretManager})
	require.Error(t, err)
	require.Zero(t, count(t, f))
}

func TestList_DefaultsFirstThenStored(t *testing.T) {
	f := setup(t)
	create(t, f, service.CreateInput{Name: "base", Type: projectmodels.TypeSecretManager})
	all, err := f.svc.List(context.Background(), f.actor, "")
	require.NoError(t, err)
	require.Len(t, all, len(service.AllTypes)+1)
	require.True(t, all[0].Template.IsDefault())
	require.Nil(t, all[0].Members)
	require.Equal(t, "base", all[len(all)-1].Template.Name())

	kms, err := f.svc.List(context.Background(), f.actor, projectmodels.TypeKMS)
	require.NoError(t, err)
	require.Len(t, kms, 1)
	require.Nil(t, kms[0].Template.Environments())

	f.perm.denied["read"] = true
	_, err = f.svc.List(context.Background(), f.actor, "")
	require.ErrorContains(t, err, "You are not allowed to read on project-templates")
}

func TestGetAndDelete_NotFound(t *testing.T) {
	f := setup(t)
	id := uuid.New()
	_, err := f.svc.GetByID(context.Background(), f.actor, id)
	require.ErrorContains(t, err, "Could not find project template with ID "+id.String())
	_, err = f.svc.Delete(context.Background(), f.actor, id)
	require.ErrorContains(t, err, "Could not find project template with ID "+id.String())
}

func TestDelete_NeedsPermissionNotPlan(t *testing.T) {
	f := setup(t)
	v := create(t, f, service.CreateInput{Name: "base", Type: projectmodels.TypeSecretManager})
	f.perm.denied["delete"] = true
	_, err := f.svc.Delete(context.Background(), f.actor, v.Template.ID())
	require.ErrorContains(t, err, "You are not allowed to delete on project-templates")
	require.Equal(t, 1, count(t, f))

	f.perm.denied["delete"] = false
	f.plans.plan = plan(t, `{}`)
	deleted, err := f.svc.Delete(context.Background(), f.actor, v.Template.ID())
	require.NoError(t, err)
	require.Equal(t, "base", deleted.Template.Name())
	require.Zero(t, count(t, f))
}

func TestUpdate(t *testing.T) {
	f := setup(t)
	f.store.AddOrgUser(f.actor.OrgID, "ada@example.com")
	v := create(t, f, service.CreateInput{Name: "base", Type: projectmodels.TypeSecretManager, Roles: []service.RoleInput{role("deployer")},
		Members: service.MembersInput{UsersSet: true, Users: []service.UserInput{{Username: "ada@example.com", Roles: []string{"deployer"}}}}})
	id := v.Template.ID()
	ctx := context.Background()

	t.Run("refuses removing a role a member holds", func(t *testing.T) {
		_, err := f.svc.Update(ctx, f.actor, id, service.UpdateInput{RolesSet: true, Roles: []service.RoleInput{}})
		require.ErrorContains(t, err, `Cannot remove role "deployer" because it is assigned to`)
		got, _ := f.store.FindByID(ctx, id, pgtx.Primary)
		require.Equal(t, []string{"deployer"}, got.RoleSlugs())
	})
	t.Run("refuses clearing Secret Manager environments", func(t *testing.T) {
		_, err := f.svc.Update(ctx, f.actor, id, service.UpdateInput{EnvironmentsSet: true})
		require.ErrorContains(t, err, "Environments cannot be removed for SecretManager project templates")
	})
	t.Run("refuses a taken name", func(t *testing.T) {
		create(t, f, service.CreateInput{Name: "other", Type: projectmodels.TypeKMS})
		taken := "other"
		_, err := f.svc.Update(ctx, f.actor, id, service.UpdateInput{Name: &taken})
		require.ErrorContains(t, err, `A project template with the name "other" already exists.`)
		got, _ := f.store.FindByID(ctx, id, pgtx.Primary)
		require.Equal(t, "base", got.Name())
	})
	t.Run("plan refusal", func(t *testing.T) {
		saved := f.plans.plan
		f.plans.plan = plan(t, `{}`)
		defer func() { f.plans.plan = saved }()
		_, err := f.svc.Update(ctx, f.actor, id, service.UpdateInput{})
		require.ErrorContains(t, err, "Failed to update project template due to plan restriction.")
	})
	t.Run("renames and clears users", func(t *testing.T) {
		name := "renamed"
		updated, err := f.svc.Update(ctx, f.actor, id, service.UpdateInput{Name: &name, Members: service.MembersInput{UsersSet: true}})
		require.NoError(t, err)
		require.Equal(t, "renamed", updated.Template.Name())
		require.Empty(t, updated.Members.Users)
	})
}
