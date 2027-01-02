package instanceconfigtest

import (
	"context"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/instanceconfig/models"
	"github.com/infisical/api/internal/domain/platform/instanceconfig/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// RunStoreContract checks the behavior every store.Store shares. The store must start without a row.
func RunStoreContract(t *testing.T, s store.Store) {
	ctx := context.Background()
	encrypt := FakeRootKey{}.EncryptWithRootKey
	decrypt := FakeRootKey{}.DecryptWithRootKey

	missing, err := s.Find(ctx, pgtx.Primary)
	require.NoError(t, err)
	require.Nil(t, missing, "no row before the first boot")

	first := models.New(true)
	require.NoError(t, s.CreateIfMissing(ctx, first))
	require.NoError(t, s.CreateIfMissing(ctx, models.New(false)), "a second pod booting must not fail")

	created, err := s.Find(ctx, pgtx.Primary)
	require.NoError(t, err)
	require.NotNil(t, created)
	settings := created.Settings()
	require.Equal(t, models.ID, settings.ID)
	require.Equal(t, first.Settings().InstanceID, settings.InstanceID, "the first pod's row wins")
	require.True(t, settings.FipsEnabled)
	require.False(t, *settings.Initialized)
	require.True(t, *settings.AllowSignUp)
	require.False(t, settings.OnboardingCompleted)
	require.Nil(t, settings.EnabledLoginMethods)
	require.False(t, settings.CreatedAt.IsZero())

	t.Run("save writes every changeable field", func(t *testing.T) {
		config, err := s.FindForUpdate(ctx)
		require.NoError(t, err)
		require.NotNil(t, config)

		domain, consent, frame, secret := "example.com", "consent", "frame", "slack-secret"
		allow := false
		config.ChangeSignUpPolicy(models.SignUpPolicyChange{AllowSignUp: &allow, AllowedSignUpDomain: &domain})
		require.NoError(t, config.ChangeLoginMethods([]models.LoginMethod{models.LoginMethodEmail, models.LoginMethodSAML}))
		config.ChangeTrustLdapEmails(true)
		config.ChangeBranding(&consent, &frame)
		config.ChangeAllowedStorageHostnames([]string{"s3.example.com"})
		config.ChangeOnboardingStatus(true)
		config.ChangeSlackCommandsEnabled(true)
		require.NoError(t, config.ChangeSlackCredentials(models.SlackCredentialsChange{SigningSecret: &secret}, encrypt))
		require.NoError(t, config.ChangeGitHubAppCredentials(models.GitHubAppCredentialsChange{AppSlug: &secret}, encrypt))
		overrides, err := models.NewEnvOverrides(map[string]string{"CLIENT_ID_GOOGLE_LOGIN": "google"})
		require.NoError(t, err)
		require.NoError(t, config.ReplaceEnvOverrides(overrides, encrypt))
		require.NoError(t, config.CompleteSetup(false))
		config.GrantAdminIdentity("0A000000-0000-4000-8000-000000000001")
		require.NoError(t, s.Save(ctx, config))

		saved, err := s.Find(ctx, pgtx.Primary)
		require.NoError(t, err)
		got := saved.Settings()
		require.True(t, *got.Initialized)
		require.False(t, *got.AllowSignUp)
		require.Equal(t, "example.com", *got.AllowedSignUpDomain)
		require.Equal(t, []string{"email", "saml"}, got.EnabledLoginMethods)
		require.True(t, *got.TrustLdapEmails)
		require.Equal(t, "consent", *got.AuthConsentContent)
		require.Equal(t, "frame", *got.PageFrameContent)
		require.Equal(t, []string{"s3.example.com"}, got.AllowedStorageHostnames)
		require.True(t, got.OnboardingCompleted)
		require.True(t, got.SlackCommandsEnabled)
		require.Equal(t, []string{"0a000000-0000-4000-8000-000000000001"}, got.AdminIdentityIDs)
		require.Equal(t, settings.InstanceID, got.InstanceID)
		require.True(t, got.FipsEnabled)
		require.True(t, got.UpdatedAt.After(settings.UpdatedAt) || got.UpdatedAt.Equal(settings.UpdatedAt))

		slack, err := saved.SlackCredentials(decrypt)
		require.NoError(t, err)
		require.Equal(t, models.SlackAppCredentials{SigningSecret: "slack-secret"}, slack)
		github, err := saved.GitHubAppCredentials(decrypt)
		require.NoError(t, err)
		require.Equal(t, "slack-secret", github.AppSlug)
		stored, err := saved.EnvOverrides(decrypt)
		require.NoError(t, err)
		require.Equal(t, map[string]string{"CLIENT_ID_GOOGLE_LOGIN": "google"}, stored.Values())
	})

	t.Run("save clears nullable fields", func(t *testing.T) {
		config, err := s.FindForUpdate(ctx)
		require.NoError(t, err)
		config.ChangeSignUpPolicy(models.SignUpPolicyChange{ClearAllowedDomain: true})
		config.ChangeDefaultAuthOrg(nil)
		require.NoError(t, config.RevokeAdminIdentity("0a000000-0000-4000-8000-000000000001"))
		require.NoError(t, s.Save(ctx, config))

		saved, err := s.Find(ctx, pgtx.Primary)
		require.NoError(t, err)
		got := saved.Settings()
		require.Nil(t, got.AllowedSignUpDomain)
		require.Nil(t, got.DefaultAuthOrgID)
		require.Empty(t, got.AdminIdentityIDs)
		require.Nil(t, got.DefaultAuthOrgSlug)
	})
}
