package service_test

import (
	"context"
	"fmt"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	acmodels "github.com/infisical/api/internal/domain/platform/accesscontrol/models"

	"github.com/infisical/api/internal/domain/platform/projectmanagement/service"
)

type folderTree struct{}

func (folderTree) ListEnvironments(_ context.Context, projectID string, _ *string) ([]service.TreeEnvironment, error) {
	return []service.TreeEnvironment{
		{ID: "env-dev", Slug: "dev", ProjectID: projectID},
		{ID: "env-prod", Slug: "prod", ProjectID: projectID},
	}, nil
}

func (folderTree) ListFolders(context.Context, []string) ([]service.TreeFolder, error) {
	ptr := func(s string) *string { return &s }
	folders := []service.TreeFolder{
		{ID: "root", Name: "root", EnvID: "env-dev"},
		{ID: "app", Name: "app", EnvID: "env-dev", ParentID: ptr("root")},
		{ID: "sub", Name: "sub", EnvID: "env-dev", ParentID: ptr("app")},
		{ID: "orphan", Name: "orphan", EnvID: "env-dev", ParentID: ptr("gone")},
		{ID: "d0", Name: "d0", EnvID: "env-prod"},
	}
	for i := 1; i <= 22; i++ {
		folders = append(folders, service.TreeFolder{
			ID: fmt.Sprintf("d%d", i), Name: fmt.Sprintf("d%d", i), EnvID: "env-prod", ParentID: ptr(fmt.Sprintf("d%d", i-1)),
		})
	}
	return folders, nil
}

func TestEnvironmentFolderTree(t *testing.T) {
	f := newFixture(t)
	project := f.newProject(t, "tree", true)
	f.access.grants = acmodels.RestoreActorGrants([]acmodels.HeldMembership{acmodels.RestoreHeldMembership(acmodels.HeldMembershipRecord{
		ID: uuid.New(), Scope: acmodels.ProjectScope(f.actor.OrgID, project.ID()),
		Actor: acmodels.Actor{Kind: acmodels.ActorUser, ID: f.actor.ActorID}, IsActive: true,
		Roles: []acmodels.RoleAssignmentRecord{{Role: "no-access"}},
	})}, nil, nil, "")

	tree, err := f.svc.EnvironmentFolderTree(t.Context(), f.actor, project.ID(), nil)
	require.NoError(t, err)

	paths := map[string]string{}
	for _, folder := range tree["dev"].Folders {
		paths[folder.ID] = folder.Path
	}
	require.Equal(t, map[string]string{"root": "/", "app": "/app", "sub": "/app/sub", "orphan": "/orphan"}, paths)

	// d21 and d22 sit deeper than the 20-level limit and are dropped.
	require.Len(t, tree["prod"].Folders, 21)

	_, err = f.svc.EnvironmentFolderTree(t.Context(), f.actor, "missing", nil)
	require.Error(t, err)
}
