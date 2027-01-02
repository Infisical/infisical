package service_test

import (
	"net/http"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	acmodels "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
)

func TestUpgradeStatusAndUpgrade(t *testing.T) {
	f := newFixture(t)
	project := f.newProject(t, "upgrade", true)
	member := func(role string) {
		f.access.grants = acmodels.RestoreActorGrants([]acmodels.HeldMembership{acmodels.RestoreHeldMembership(acmodels.HeldMembershipRecord{
			ID: uuid.New(), Scope: acmodels.ProjectScope(f.actor.OrgID, project.ID()),
			Actor: acmodels.Actor{Kind: acmodels.ActorUser, ID: f.actor.ActorID}, IsActive: true,
			Roles: []acmodels.RoleAssignmentRecord{{Role: role}},
		})}, nil, nil, "")
	}

	_, err := f.svc.GetUpgradeStatus(t.Context(), f.actor, "missing")
	assertStatus(t, err, http.StatusNotFound, "Project with missing not found")

	member("no-access")
	_, err = f.svc.GetUpgradeStatus(t.Context(), f.actor, project.ID())
	require.Error(t, err)

	member("viewer")
	status, err := f.svc.GetUpgradeStatus(t.Context(), f.actor, project.ID())
	require.NoError(t, err)
	require.Nil(t, status)

	require.Error(t, f.svc.UpgradeProject(t.Context(), f.actor, project.ID()))
	member("admin")
	assertStatus(t, f.svc.UpgradeProject(t.Context(), f.actor, project.ID()), http.StatusNotImplemented, "Upgrading a legacy end-to-end encrypted project is not supported yet")
}
