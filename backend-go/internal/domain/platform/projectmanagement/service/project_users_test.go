package service_test

import (
	"context"
	"log/slog"
	"net/http"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	acmodels "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/projectmanagement/service"
)

type projectUsersFake struct {
	direct, viaGroups []service.ProjectUser
	roles             []string
}

func (p *projectUsersFake) ListDirect(_ context.Context, _ string, roles []string) ([]service.ProjectUser, error) {
	p.roles = roles
	return p.direct, nil
}

func (p *projectUsersFake) ListThroughGroups(context.Context, string) ([]service.ProjectUser, error) {
	return p.viaGroups, nil
}

func TestListProjectUsers(t *testing.T) {
	f := newFixture(t)
	project := f.newProject(t, "users", true)
	shared, groupOnly := uuid.New(), uuid.New()
	users := &projectUsersFake{
		direct:    []service.ProjectUser{{ID: uuid.New(), UserID: shared, Username: "a"}},
		viaGroups: []service.ProjectUser{{ID: uuid.New(), UserID: shared, IsGroupMember: true}, {ID: uuid.New(), UserID: groupOnly, IsGroupMember: true}},
	}
	svc := service.New(t.Context(), slog.New(slog.DiscardHandler), &service.Deps{
		Projects: f.projects, ProjectPermissions: f.access, ProjectUsers: users,
	})
	member := func(role string) {
		f.access.grants = acmodels.RestoreActorGrants([]acmodels.HeldMembership{acmodels.RestoreHeldMembership(acmodels.HeldMembershipRecord{
			ID: uuid.New(), Scope: acmodels.ProjectScope(f.actor.OrgID, project.ID()),
			Actor: acmodels.Actor{Kind: acmodels.ActorUser, ID: f.actor.ActorID}, IsActive: true,
			Roles: []acmodels.RoleAssignmentRecord{{Role: role}},
		})}, nil, nil, "")
	}

	_, err := svc.ListProjectUsers(t.Context(), f.actor, "missing", false, nil)
	assertStatus(t, err, http.StatusNotFound, "Project with missing not found")

	member("no-access")
	_, err = svc.ListProjectUsers(t.Context(), f.actor, project.ID(), false, nil)
	require.Error(t, err)
	require.Nil(t, users.roles)

	member("viewer")
	got, err := svc.ListProjectUsers(t.Context(), f.actor, project.ID(), false, []string{"admin"})
	require.NoError(t, err)
	require.Equal(t, users.direct, got)
	require.Equal(t, []string{"admin"}, users.roles)

	got, err = svc.ListProjectUsers(t.Context(), f.actor, project.ID(), true, nil)
	require.NoError(t, err)
	require.Len(t, got, 2)
	require.False(t, got[0].IsGroupMember)
	require.Equal(t, groupOnly, got[1].UserID)
}
