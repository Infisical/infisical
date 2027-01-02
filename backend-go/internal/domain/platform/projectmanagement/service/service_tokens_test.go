package service_test

import (
	"context"
	"net/http"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	acmodels "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/projectmanagement/service"
)

type serviceTokens struct{}

func (serviceTokens) ListByProject(_ context.Context, projectID string) ([]service.ServiceToken, error) {
	return []service.ServiceToken{{ID: "st", Name: "token", ProjectID: projectID, Permissions: []string{"read"}}}, nil
}

func TestListServiceTokens(t *testing.T) {
	f := newFixture(t)
	project := f.newProject(t, "tokens", true)
	member := func(role string) {
		f.access.grants = acmodels.RestoreActorGrants([]acmodels.HeldMembership{acmodels.RestoreHeldMembership(acmodels.HeldMembershipRecord{
			ID: uuid.New(), Scope: acmodels.ProjectScope(f.actor.OrgID, project.ID()),
			Actor: acmodels.Actor{Kind: acmodels.ActorUser, ID: f.actor.ActorID}, IsActive: true,
			Roles: []acmodels.RoleAssignmentRecord{{Role: role}},
		})}, nil, nil, "")
	}

	member("no-access")
	_, err := f.svc.ListServiceTokens(t.Context(), f.actor, project.ID())
	assertStatus(t, err, http.StatusForbidden, "You are not allowed to read on service-tokens")

	member("viewer")
	tokens, err := f.svc.ListServiceTokens(t.Context(), f.actor, project.ID())
	require.NoError(t, err)
	require.Len(t, tokens, 1)
	require.Equal(t, project.ID(), tokens[0].ProjectID)
}
