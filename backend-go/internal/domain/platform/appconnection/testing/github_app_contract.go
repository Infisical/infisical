package appconnectiontest

import (
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/store"
)

func RunGitHubAppStoreContract(t *testing.T, apps store.GitHubAppStore, orgID uuid.UUID, projectID string, link func(*models.GitHubApp)) {
	t.Helper()
	ctx := t.Context()
	org := models.Scope{OrgID: orgID}
	project := models.Scope{OrgID: orgID, ProjectID: projectID}
	newApp := func(scope models.Scope) *models.GitHubApp {
		return models.NewGitHubApp(&models.GitHubAppRecord{
			Scope: scope, Name: "test app", AppID: "23", ClientID: "123", Slug: "test-app",
			EncryptedClientSecret: []byte("encrypted-secret"), EncryptedPrivateKey: []byte("encrypted-key"),
		}, "test-owner")
	}

	found, err := apps.FindByID(ctx, uuid.New(), orgID)
	require.NoError(t, err)
	require.Nil(t, found)
	list, err := apps.ListByScope(ctx, org)
	require.NoError(t, err)
	require.Empty(t, list)
	found, err = apps.FindByName(ctx, org, newApp(org).Name())
	require.NoError(t, err)
	require.Nil(t, found)

	for _, scope := range []models.Scope{org, project} {
		input := newApp(scope)
		app, err := apps.InsertIfNameFree(ctx, input)
		require.NoError(t, err)
		require.NotNil(t, app)
		require.Equal(t, input.ID(), app.ID())
		require.Equal(t, scope, app.Scope())
		require.False(t, app.Record().CreatedAt.IsZero())
		require.Equal(t, input.Record().EncryptedPrivateKey, app.Record().EncryptedPrivateKey)
		found, err := apps.FindByName(ctx, scope, input.Name())
		require.NoError(t, err)
		require.Equal(t, app.ID(), found.ID())
		found, err = apps.LockForUpdate(ctx, app.ID(), orgID)
		require.NoError(t, err)
		require.Equal(t, app.ID(), found.ID())
		found, err = apps.FindByID(ctx, app.ID(), uuid.New())
		require.NoError(t, err)
		require.Nil(t, found)
		found, err = apps.InsertIfNameFree(ctx, newApp(scope))
		require.NoError(t, err)
		require.Nil(t, found)
		list, err = apps.ListByScope(ctx, scope)
		require.NoError(t, err)
		require.Len(t, list, 1)
		require.Equal(t, app.ID(), list[0].ID())
	}

	app, err := apps.FindByName(ctx, org, newApp(org).Name())
	require.NoError(t, err)
	require.NoError(t, apps.Delete(ctx, app))
	found, err = apps.FindByID(ctx, app.ID(), orgID)
	require.NoError(t, err)
	require.Nil(t, found)

	app, err = apps.FindByName(ctx, project, newApp(project).Name())
	require.NoError(t, err)
	link(app)
	require.ErrorContains(t, apps.Delete(ctx, app), "while it is in use by a connection")
	found, err = apps.FindByID(ctx, app.ID(), orgID)
	require.NoError(t, err)
	require.NotNil(t, found)
}
