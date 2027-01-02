package service_test

import (
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	ac "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	accessservice "github.com/infisical/api/internal/domain/platform/accesscontrol/service"
	pmtest "github.com/infisical/api/internal/domain/platform/projectmanagement/testing"
	"github.com/infisical/api/internal/platform/permission/casl"
)

func TestCustomProjectRoles(t *testing.T) {
	f := pmtest.NewRoleFixture(t)
	s, ctx, pid := f.Management, t.Context(), f.Project.ID()
	owner := ac.ProjectRoles(pid)
	in := accessservice.CreateRoleInput{Name: "Extra permissions", Slug: "extra", Rules: []casl.Rule{}}
	list, err := s.ListProjectRoles(ctx, f.Actor, pid)
	require.NoError(t, err)
	require.Len(t, list, 4)
	require.Equal(t, "admin", list[0].Slug)

	f.MembershipRole, f.RBAC = "no-access", false
	_, err = s.CreateProjectRole(ctx, f.Actor, pid, in)
	require.ErrorContains(t, err, "You are not allowed to create on role")
	f.MembershipRole = "admin"
	_, err = s.CreateProjectRole(ctx, f.Actor, pid, in)
	require.ErrorContains(t, err, "plan RBAC restriction")
	rows, err := f.Roles.List(ctx, owner)
	require.NoError(t, err)
	require.Empty(t, rows)
	f.RBAC = true

	role, err := s.CreateProjectRole(ctx, f.Actor, pid, in)
	require.NoError(t, err)
	require.JSONEq(t, "[]", string(role.Permissions))
	list, err = s.ListProjectRoles(ctx, f.Actor, pid)
	require.NoError(t, err)
	require.Len(t, list, 5)
	require.Equal(t, role.ID, list[4].ID)
	_, err = s.CreateProjectRole(ctx, f.Actor, pid, in)
	require.ErrorContains(t, err, "Role with extra already exists")
	f.Cap = new(1)
	_, err = s.CreateProjectRole(ctx, f.Actor, pid, accessservice.CreateRoleInput{Name: "Other", Slug: "other"})
	require.ErrorContains(t, err, "maximum of 1 custom roles")
	f.DefaultRole = role.ID.String()
	_, err = s.DeleteProjectRole(ctx, f.Actor, pid, role.ID.String())
	require.ErrorContains(t, err, "project's default role")
	current, err := f.Roles.List(ctx, owner)
	require.NoError(t, err)
	require.Len(t, current, 1)
	require.Equal(t, role.ID, current[0].ID())
	require.Equal(t, in.Name, current[0].Name())

	f.RBAC = false
	_, err = s.UpdateProjectRole(ctx, f.Actor, pid, role.ID.String(), ac.RoleChanges{Name: new("Changed")})
	require.ErrorContains(t, err, "plan RBAC restriction")
	found, err := s.GetProjectRoleBySlug(ctx, f.Actor, pid, "extra")
	require.NoError(t, err)
	require.Equal(t, in.Name, found.Name)
	f.RBAC = true
	found, err = s.UpdateProjectRole(ctx, f.Actor, pid, role.ID.String(), ac.RoleChanges{Name: new("Changed")})
	require.NoError(t, err)
	require.Equal(t, "Changed", found.Name)
	f.DefaultRole = ""
	_, err = s.DeleteProjectRole(ctx, f.Actor, pid, role.ID.String())
	require.NoError(t, err)
	_, err = s.GetProjectRoleByID(ctx, f.Actor, role.ID)
	require.ErrorContains(t, err, "Role with id "+role.ID.String()+" not found")
}

func TestProjectRoleCannotDeleteAssignedRole(t *testing.T) {
	f := pmtest.NewRoleFixture(t)
	ctx, pid := t.Context(), f.Project.ID()
	role, err := f.Management.CreateProjectRole(ctx, f.Actor, pid, accessservice.CreateRoleInput{Name: "Extra", Slug: "extra"})
	require.NoError(t, err)
	f.Store.AssignRole(role.ID, uuid.New())
	_, err = f.Management.DeleteProjectRole(ctx, f.Actor, pid, role.ID.String())
	require.ErrorContains(t, err, "Role is assigned to 1 identity membership.")
	found, err := f.Management.GetProjectRoleByID(ctx, f.Actor, role.ID)
	require.NoError(t, err)
	require.Equal(t, role, found)
}

func TestProjectRoleByIDConcealsOtherOrganizations(t *testing.T) {
	f := pmtest.NewRoleFixture(t)
	ctx := t.Context()
	role, err := f.Management.CreateProjectRole(ctx, f.Actor, f.Project.ID(), accessservice.CreateRoleInput{Name: "Extra", Slug: "extra"})
	require.NoError(t, err)
	other := *f.Actor
	other.OrgID = uuid.New()
	_, err = f.Management.GetProjectRoleByID(ctx, &other, role.ID)
	require.ErrorContains(t, err, "Role with id "+role.ID.String()+" not found")
	found, err := f.Management.GetProjectRoleByID(ctx, f.Actor, role.ID)
	require.NoError(t, err)
	require.Equal(t, role.ID, found.ID)
}
