package service_test

import (
	"context"
	"errors"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/instanceconfig/models"
	"github.com/infisical/api/internal/domain/platform/instanceconfig/service"
	instanceconfigtest "github.com/infisical/api/internal/domain/platform/instanceconfig/testing"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func ptr[T any](v T) *T { return &v }

func requireMessage(t *testing.T, err error, status int, message string) {
	t.Helper()
	var apiErr *errutil.Error
	require.ErrorAs(t, err, &apiErr)
	require.Equal(t, status, apiErr.Status)
	require.Equal(t, message, apiErr.Message)
}

func secondPod(t *testing.T, first *instanceconfigtest.Build, env models.ProcessEnv) *service.Service {
	return instanceconfigtest.NewServiceOver(t, first.Store, first.KeyStore, env).Service
}

func TestReads(t *testing.T) {
	ctx := context.Background()
	b := instanceconfigtest.NewService(t, models.ProcessEnv{"CLIENT_ID_GOOGLE_LOGIN": "from-env"})

	settings, err := b.Service.GetSettings(ctx)
	require.NoError(t, err)
	require.False(t, *settings.Initialized)
	require.True(t, *settings.AllowSignUp)

	env, err := b.Service.GetOverridableEnv(ctx)
	require.NoError(t, err)
	require.Equal(t, "from-env", env.Get("CLIENT_ID_GOOGLE_LOGIN"))

	_, err = b.Service.UpdateConfig(ctx, &service.Patch{EnvOverrides: map[string]string{"CLIENT_ID_GOOGLE_LOGIN": "override", "AUTH_SECRET": "x"}})
	require.NoError(t, err)
	env, err = b.Service.GetOverridableEnv(ctx)
	require.NoError(t, err)
	require.Equal(t, "override", env.Get("CLIENT_ID_GOOGLE_LOGIN"))

	organized, err := b.Service.GetEnvOverridesOrganized(ctx)
	require.NoError(t, err)
	for _, g := range organized {
		for _, f := range g.Fields {
			if f.Key == "CLIENT_ID_GOOGLE_LOGIN" {
				require.Equal(t, "override", f.Value)
				require.True(t, f.HasEnvEntry)
			} else {
				require.Empty(t, f.Value, "a key an admin cannot override is dropped")
			}
		}
	}

	_, err = b.Service.UpdateConfig(ctx, &service.Patch{EnvOverrides: map[string]string{}})
	require.NoError(t, err)
	env, err = b.Service.GetOverridableEnv(ctx)
	require.NoError(t, err)
	require.Equal(t, "from-env", env.Get("CLIENT_ID_GOOGLE_LOGIN"), "an empty object clears every override")
}

func TestUpdateConfig(t *testing.T) {
	ctx := context.Background()

	t.Run("applies the patch and shows it to another pod", func(t *testing.T) {
		b := instanceconfigtest.NewService(t, nil)
		other := secondPod(t, b, nil)
		_, err := other.GetSettings(ctx)
		require.NoError(t, err)

		settings, err := b.Service.UpdateConfig(ctx, &service.Patch{
			AllowSignUp: ptr(false), AllowedSignUpDomain: ptr("example.com"), TrustLdapEmails: ptr(true),
			EnabledLoginMethods: []models.LoginMethod{models.LoginMethodEmail}, AuthConsentContent: ptr("consent"),
			AllowedStorageHostnames: []string{"s3.example.com"}, OnboardingCompleted: ptr(true),
		})
		require.NoError(t, err)
		require.False(t, *settings.AllowSignUp)
		require.Equal(t, "example.com", *settings.AllowedSignUpDomain)
		require.True(t, settings.OnboardingCompleted)

		policy, err := other.GetLoginPolicy(ctx)
		require.NoError(t, err)
		require.False(t, policy.Allows(models.LoginMethodGoogle))
		require.True(t, policy.TrustsLdapEmails())
		signUp, err := other.GetSignUpPolicy(ctx)
		require.NoError(t, err)
		require.Equal(t, models.SignUpRefusalClosed, signUp.RefusalFor("a@example.com"))

		cleared, err := b.Service.UpdateConfig(ctx, &service.Patch{ClearAllowedSignUpDomain: true})
		require.NoError(t, err)
		require.Nil(t, cleared.AllowedSignUpDomain)
	})

	t.Run("refuses a patch with no recognized field", func(t *testing.T) {
		b := instanceconfigtest.NewService(t, nil)
		_, err := b.Service.UpdateConfig(ctx, &service.Patch{})
		requireMessage(t, err, 400, "No recognized instance configuration fields were provided. Settings that have been removed are no longer accepted.")
	})

	t.Run("slash commands need a Slack signing secret", func(t *testing.T) {
		b := instanceconfigtest.NewService(t, nil)
		_, err := b.Service.UpdateConfig(ctx, &service.Patch{SlackCommandsEnabled: ptr(true)})
		requireMessage(t, err, 400, "Add the Slack app's signing secret before turning on the /infisical slash command.")
		settings, _ := b.Service.GetSettings(ctx)
		require.False(t, settings.SlackCommandsEnabled)

		settings, err = b.Service.UpdateConfig(ctx, &service.Patch{
			SlackCommandsEnabled: ptr(true), Slack: models.SlackCredentialsChange{SigningSecret: ptr("signing")},
		})
		require.NoError(t, err)
		require.True(t, settings.SlackCommandsEnabled)

		_, err = b.Service.UpdateConfig(ctx, &service.Patch{SlackCommandsEnabled: ptr(false)})
		require.NoError(t, err)
		settings, err = b.Service.UpdateConfig(ctx, &service.Patch{SlackCommandsEnabled: ptr(true)})
		require.NoError(t, err, "a signing secret saved earlier is enough")
		require.True(t, settings.SlackCommandsEnabled)

		fromEnv := instanceconfigtest.NewService(t, models.ProcessEnv{"WORKFLOW_SLACK_SIGNING_SECRET": " env-signing "})
		_, err = fromEnv.Service.UpdateConfig(ctx, &service.Patch{SlackCommandsEnabled: ptr(true)})
		require.NoError(t, err)
		creds, err := fromEnv.Service.GetSlackCredentials(ctx)
		require.NoError(t, err)
		require.Equal(t, "env-signing", creds.SigningSecret)
	})

	t.Run("leaves the row and the shared copy unchanged when part of the patch is refused", func(t *testing.T) {
		b := instanceconfigtest.NewService(t, nil)
		other := secondPod(t, b, nil)
		before, err := b.Service.GetSettings(ctx)
		require.NoError(t, err)

		_, err = b.Service.UpdateConfig(ctx, &service.Patch{
			AllowSignUp: ptr(false), EnabledLoginMethods: []models.LoginMethod{},
		})
		requireMessage(t, err, 400, "At least one login method should be enabled.")
		_, err = b.Service.UpdateConfig(ctx, &service.Patch{
			AllowSignUp: ptr(false), MicrosoftTeams: models.MicrosoftTeamsCredentialsChange{AppID: ptr("")},
		})
		requireMessage(t, err, 400, "Microsoft Teams app ID cannot be empty. Slack and Microsoft Teams credentials can be changed but not cleared.")
		_, err = b.Service.UpdateConfig(ctx, &service.Patch{
			AllowSignUp: ptr(false), EnvOverrides: map[string]string{"V4_ROLLOUT_PERCENTAGE": "200"},
		})
		requireMessage(t, err, 400, `Key: "V4_ROLLOUT_PERCENTAGE", Error: Number must be less than or equal to 100`)

		require.NoError(t, b.Service.RefreshSharedCopy(ctx))
		after, err := other.GetSettings(ctx)
		require.NoError(t, err)
		require.Equal(t, before, after)
	})

	t.Run("stores integration credentials and reads them back", func(t *testing.T) {
		b := instanceconfigtest.NewService(t, nil)
		_, err := b.Service.UpdateConfig(ctx, &service.Patch{
			MicrosoftTeams: models.MicrosoftTeamsCredentialsChange{AppID: ptr("app"), ClientSecret: ptr("secret"), BotID: ptr("bot")},
			GitHubApp:      models.GitHubAppCredentialsChange{AppSlug: ptr("")},
		})
		require.NoError(t, err)
		creds, err := b.Service.GetIntegrationCredentials(ctx)
		require.NoError(t, err)
		require.True(t, creds.MicrosoftTeams.IsComplete())
		require.Empty(t, creds.GitHubAppConnection.AppSlug)

		_, firstUpdate, err := b.Service.GetMicrosoftTeamsCredentials(ctx, pgtx.Primary)
		require.NoError(t, err)
		_, err = b.Service.UpdateConfig(ctx, &service.Patch{OnboardingCompleted: ptr(true)})
		require.NoError(t, err)
		_, secondUpdate, err := b.Service.GetMicrosoftTeamsCredentials(ctx, pgtx.Primary)
		require.NoError(t, err)
		require.True(t, secondUpdate.After(firstUpdate))
	})
}

func TestSetup(t *testing.T) {
	ctx := context.Background()
	run := func(b *instanceconfigtest.Build, work func(tx *pgtx.Tx) error) error {
		runner := pgtx.NewInMemoryRunner(struct{}{}, b.Store.Snapshot)
		return runner.Run(ctx, func(_ context.Context, _ struct{}, tx *pgtx.Tx) error { return work(tx) })
	}

	t.Run("finishes setup, closes sign-up and grants the admin identity", func(t *testing.T) {
		b := instanceconfigtest.NewService(t, nil)
		other := secondPod(t, b, nil)
		require.NoError(t, run(b, func(tx *pgtx.Tx) error {
			if err := b.Service.ClaimSetup(ctx, tx); err != nil {
				return err
			}
			return b.Service.CompleteSetup(ctx, tx, true, "Identity-1")
		}))
		require.NoError(t, b.Service.RefreshSharedCopy(ctx))

		settings, err := other.GetSettings(ctx)
		require.NoError(t, err)
		require.True(t, *settings.Initialized)
		require.False(t, *settings.AllowSignUp)
		isAdmin, err := other.IsInstanceAdminIdentity(ctx, "identity-1")
		require.NoError(t, err)
		require.True(t, isAdmin)

		err = run(b, func(tx *pgtx.Tx) error { return b.Service.ClaimSetup(ctx, tx) })
		requireMessage(t, err, 409, "Instance has already been set up")
		err = run(b, func(tx *pgtx.Tx) error { return b.Service.CompleteSetup(ctx, tx, false, "") })
		requireMessage(t, err, 409, "Instance has already been set up")
	})

	t.Run("leaves the instance not set up when the caller's transaction fails", func(t *testing.T) {
		b := instanceconfigtest.NewService(t, nil)
		failure := errors.New("organization could not be created")
		err := run(b, func(tx *pgtx.Tx) error {
			if err := b.Service.CompleteSetup(ctx, tx, false, ""); err != nil {
				return err
			}
			return failure
		})
		require.ErrorIs(t, err, failure)
		require.NoError(t, b.Service.RefreshSharedCopy(ctx))
		settings, err := b.Service.GetSettings(ctx)
		require.NoError(t, err)
		require.False(t, *settings.Initialized)
		require.True(t, *settings.AllowSignUp)
	})
}

func TestRevokeAdminIdentity(t *testing.T) {
	ctx := context.Background()
	b := instanceconfigtest.NewService(t, nil)
	runner := pgtx.NewInMemoryRunner(struct{}{}, b.Store.Snapshot)
	require.NoError(t, runner.Run(ctx, func(_ context.Context, _ struct{}, tx *pgtx.Tx) error {
		return b.Service.CompleteSetup(ctx, tx, false, "identity-1")
	}))
	require.NoError(t, b.Service.RefreshSharedCopy(ctx))
	other := secondPod(t, b, nil)

	requireMessage(t, b.Service.RevokeAdminIdentity(ctx, "identity-2"), 400, "Identity does not have super admin access")
	isAdmin, err := b.Service.IsInstanceAdminIdentity(ctx, "identity-1")
	require.NoError(t, err)
	require.True(t, isAdmin)

	require.NoError(t, b.Service.RevokeAdminIdentity(ctx, "IDENTITY-1"))
	isAdmin, err = other.IsInstanceAdminIdentity(ctx, "identity-1")
	require.NoError(t, err)
	require.False(t, isAdmin)
	requireMessage(t, other.RevokeAdminIdentity(ctx, "identity-1"), 400, "Identity does not have super admin access")
}
