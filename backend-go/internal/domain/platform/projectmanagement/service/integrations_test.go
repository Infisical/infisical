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

type integrations struct{}

func (integrations) ListByProject(context.Context, string) ([]service.Integration, error) {
	return []service.Integration{{ID: "i", Integration: "github"}}, nil
}

func (integrations) ListAuthsByProject(_ context.Context, projectID string) ([]service.IntegrationAuth, error) {
	return []service.IntegrationAuth{{ID: "a", ProjectID: projectID, Integration: "github"}}, nil
}

func TestListIntegrationsAndAuths(t *testing.T) {
	f := newFixture(t)
	project := f.newProject(t, "integrations", true)
	member := func(role string) {
		f.access.grants = acmodels.RestoreActorGrants([]acmodels.HeldMembership{acmodels.RestoreHeldMembership(acmodels.HeldMembershipRecord{
			ID: uuid.New(), Scope: acmodels.ProjectScope(f.actor.OrgID, project.ID()),
			Actor: acmodels.Actor{Kind: acmodels.ActorUser, ID: f.actor.ActorID}, IsActive: true,
			Roles: []acmodels.RoleAssignmentRecord{{Role: role}},
		})}, nil, nil, "")
	}

	member("no-access")
	_, err := f.svc.ListIntegrations(t.Context(), f.actor, project.ID())
	assertStatus(t, err, http.StatusForbidden, "You are not allowed to read on integrations")
	_, err = f.svc.ListIntegrationAuths(t.Context(), f.actor, project.ID())
	assertStatus(t, err, http.StatusForbidden, "You are not allowed to read on integrations")

	member("viewer")
	list, err := f.svc.ListIntegrations(t.Context(), f.actor, project.ID())
	require.NoError(t, err)
	require.Len(t, list, 1)
	auths, err := f.svc.ListIntegrationAuths(t.Context(), f.actor, project.ID())
	require.NoError(t, err)
	require.Len(t, auths, 1)
}
