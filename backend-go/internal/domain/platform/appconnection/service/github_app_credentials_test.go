package service_test

import (
	"context"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/appconnection/models"
	"github.com/infisical/api/internal/domain/platform/appconnection/service"
	appconnectiontest "github.com/infisical/api/internal/domain/platform/appconnection/testing"
)

func TestGitHubAppCredentials(t *testing.T) {
	ctx := t.Context()
	apps := appconnectiontest.NewFakeGitHubAppStore()
	scope := models.Scope{OrgID: uuid.New(), ProjectID: uuid.NewString()}
	cipher := reverseCipher{}
	secret, err := cipher.Encrypt(ctx, scope, []byte("fixture-secret"))
	require.NoError(t, err)
	key, err := cipher.Encrypt(ctx, scope, []byte("fixture-key"))
	require.NoError(t, err)
	app, err := apps.InsertIfNameFree(ctx, models.NewGitHubApp(&models.GitHubAppRecord{
		Scope: scope, Name: "project app", AppID: "22", Slug: "project-app", ClientID: "test-client",
		EncryptedClientSecret: secret, EncryptedPrivateKey: key,
	}, ""))
	require.NoError(t, err)
	require.NotNil(t, app)
	env := map[string]string{}
	svc := service.NewGitHubAppCredentialsService(apps, cipher, func(context.Context, string) (map[string]string, error) {
		return env, nil
	})
	creds, err := svc.FindInstanceApp(ctx)
	require.NoError(t, err)
	require.Nil(t, creds)
	_, err = svc.ResolveCredentials(ctx, service.ResolveGitHubApp{OrgID: scope.OrgID})
	require.ErrorContains(t, err, "INF_APP_CONNECTION_GITHUB_APP_PRIVATE_KEY")

	in := service.ResolveGitHubApp{ID: new(app.ID()), OrgID: scope.OrgID, ProjectID: new("")}
	_, err = svc.ResolveCredentials(ctx, in)
	require.ErrorContains(t, err, "not found in this organization.")
	in.ProjectID = new(uuid.NewString())
	_, err = svc.ResolveCredentials(ctx, in)
	require.ErrorContains(t, err, "not found in this project.")
	in.ProjectID = &scope.ProjectID
	creds, err = svc.ResolveCredentials(ctx, in)
	require.NoError(t, err)
	require.Equal(t, "fixture-secret", creds.ClientSecret)
	require.Equal(t, "fixture-key", creds.PrivateKey)
	require.Equal(t, models.GitHubCloud, creds.InstanceType)
	orgApp, err := svc.IsOrgApp(ctx, app.ID().String(), scope.OrgID)
	require.NoError(t, err)
	require.False(t, orgApp)

	env["INF_APP_CONNECTION_GITHUB_APP_ID"] = "7"
	env["INF_APP_CONNECTION_GITHUB_APP_SLUG"] = "shared-app"
	env["INF_APP_CONNECTION_GITHUB_APP_CLIENT_ID"] = "shared-client"
	env["INF_APP_CONNECTION_GITHUB_APP_CLIENT_SECRET"] = "fixture-instance-secret"
	env["INF_APP_CONNECTION_GITHUB_APP_PRIVATE_KEY"] = "fixture-instance-key"
	env["INF_APP_CONNECTION_GITHUB_APP_HOST"] = "github.example"
	defaultApp, err := svc.FindInstanceApp(ctx)
	require.NoError(t, err)
	require.Equal(t, "shared-app", defaultApp.Slug)
	require.Empty(t, defaultApp.PrivateKey)
	creds, err = svc.ResolveCredentials(ctx, service.ResolveGitHubApp{OrgID: scope.OrgID})
	require.NoError(t, err)
	require.Equal(t, "fixture-instance-key", creds.PrivateKey)
	require.Equal(t, "github.example", *creds.Host)
}
