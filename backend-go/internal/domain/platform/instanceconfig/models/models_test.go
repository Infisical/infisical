package models

import (
	"errors"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/platform/errutil"
)

func plainCipher(data []byte) ([]byte, error) { return data, nil }

func requireMessage(t *testing.T, err error, status int, message string) {
	t.Helper()
	var apiErr *errutil.Error
	require.ErrorAs(t, err, &apiErr)
	require.Equal(t, status, apiErr.Status)
	require.Equal(t, message, apiErr.Message)
}

func TestEnvOverrides(t *testing.T) {
	t.Run("drops the keys an admin cannot override", func(t *testing.T) {
		o, err := NewEnvOverrides(map[string]string{"CLIENT_ID_GOOGLE_LOGIN": "g", "AUTH_SECRET": "x", "INF_APP_CONNECTION_AZURE_CLIENT_ID": "shared"})
		require.NoError(t, err)
		require.Equal(t, map[string]string{"CLIENT_ID_GOOGLE_LOGIN": "g"}, o.Values())
		require.Equal(t, map[string]string{}, RestoreEnvOverrides(map[string]string{"URL_GITLAB_LOGIN": "x"}).Values())
	})
	t.Run("round trips through bytes as a JSON object", func(t *testing.T) {
		o, err := NewEnvOverrides(map[string]string{"CLIENT_ID_GOOGLE_LOGIN": "g"})
		require.NoError(t, err)
		require.JSONEq(t, `{"CLIENT_ID_GOOGLE_LOGIN":"g"}`, string(o.Bytes()))
		back, err := EnvOverridesFromBytes(o.Bytes())
		require.NoError(t, err)
		require.Equal(t, o.Values(), back.Values())
	})
	t.Run("lists every overridable key exactly once", func(t *testing.T) {
		seen := map[string]bool{}
		for _, key := range EnvOverrideKeys() {
			require.False(t, seen[key], key)
			seen[key] = true
		}
		require.Len(t, seen, 49)
	})
	t.Run("refuses a rollout percentage that is not a whole number from 0 to 100", func(t *testing.T) {
		_, err := NewEnvOverrides(map[string]string{"V4_ROLLOUT_PERCENTAGE": "101"})
		requireMessage(t, err, 400, `Key: "V4_ROLLOUT_PERCENTAGE", Error: Number must be less than or equal to 100`)
		_, err = NewEnvOverrides(map[string]string{"V4_ROLLOUT_PERCENTAGE": "abc"})
		requireMessage(t, err, 400, `Key: "V4_ROLLOUT_PERCENTAGE", Error: Expected number, received nan`)
		_, err = NewEnvOverrides(map[string]string{"V4_ROLLOUT_PERCENTAGE": "50"})
		require.NoError(t, err)
		_, err = NewEnvOverrides(map[string]string{"V4_ROLLOUT_PERCENTAGE": ""})
		require.NoError(t, err)
	})
	t.Run("resolves from the env and lets an override win", func(t *testing.T) {
		env := ProcessEnv{"CLIENT_ID_GOOGLE_LOGIN": " env ", "CLIENT_SECRET_GOOGLE_LOGIN": "secret"}
		require.Equal(t, "env", NoEnvOverrides().Resolve(env).Get("CLIENT_ID_GOOGLE_LOGIN"))
		o, _ := NewEnvOverrides(map[string]string{"CLIENT_ID_GOOGLE_LOGIN": "override"})
		resolved := o.Resolve(env)
		require.Equal(t, "override", resolved.Get("CLIENT_ID_GOOGLE_LOGIN"))
		require.Equal(t, "secret", resolved.Get("CLIENT_SECRET_GOOGLE_LOGIN"))
	})
	t.Run("lets an empty override hide the process env value", func(t *testing.T) {
		o, _ := NewEnvOverrides(map[string]string{"CLIENT_ID_GOOGLE_LOGIN": ""})
		require.Empty(t, o.Resolve(ProcessEnv{"CLIENT_ID_GOOGLE_LOGIN": "env"}).Get("CLIENT_ID_GOOGLE_LOGIN"))
	})
	t.Run("audit log storage flags", func(t *testing.T) {
		require.False(t, NoEnvOverrides().Resolve(ProcessEnv{}).DisablePostgresAuditLogStorage)
		require.Nil(t, NoEnvOverrides().Resolve(ProcessEnv{}).DisableAuditLogStorage)
		require.True(t, NoEnvOverrides().Resolve(ProcessEnv{"DISABLE_POSTGRES_AUDIT_LOG_STORAGE": "true"}).DisablePostgresAuditLogStorage)
		require.True(t, NoEnvOverrides().Resolve(ProcessEnv{"DISABLE_AUDIT_LOG_STORAGE": "true"}).DisablePostgresAuditLogStorage)
		require.False(t, NoEnvOverrides().Resolve(ProcessEnv{
			"DISABLE_AUDIT_LOG_STORAGE": "true", "DISABLE_POSTGRES_AUDIT_LOG_STORAGE": "false",
		}).DisablePostgresAuditLogStorage)
	})
	t.Run("falls back to the shared Azure app and the legacy Heroku app", func(t *testing.T) {
		env := ProcessEnv{
			"INF_APP_CONNECTION_AZURE_CLIENT_ID": "azure-id", "INF_APP_CONNECTION_AZURE_CLIENT_SECRET": "azure-secret",
			"CLIENT_ID_HEROKU": "heroku-id", "INF_APP_CONNECTION_AZURE_DEVOPS_CLIENT_ID": "devops-id",
		}
		resolved := NoEnvOverrides().Resolve(env)
		require.Equal(t, "azure-id", resolved.Get("INF_APP_CONNECTION_AZURE_KEY_VAULT_CLIENT_ID"))
		require.Equal(t, "azure-secret", resolved.Get("INF_APP_CONNECTION_AZURE_APP_CONFIGURATION_CLIENT_SECRET"))
		require.Equal(t, "devops-id", resolved.Get("INF_APP_CONNECTION_AZURE_DEVOPS_CLIENT_ID"))
		require.Equal(t, "heroku-id", resolved.Get("INF_APP_CONNECTION_HEROKU_OAUTH_CLIENT_ID"))
		o, _ := NewEnvOverrides(map[string]string{"INF_APP_CONNECTION_HEROKU_OAUTH_CLIENT_ID": "new"})
		require.Equal(t, "new", o.Resolve(env).Get("INF_APP_CONNECTION_HEROKU_OAUTH_CLIENT_ID"))
	})
	t.Run("GitLab login URL", func(t *testing.T) {
		require.Equal(t, "https://gitlab.com", NoEnvOverrides().Resolve(ProcessEnv{}).Get("CLIENT_GITLAB_LOGIN_URL"))
		require.Equal(t, "https://legacy", NoEnvOverrides().Resolve(ProcessEnv{"URL_GITLAB_LOGIN": "https://legacy"}).Get("CLIENT_GITLAB_LOGIN_URL"))
		require.Equal(t, "https://new", NoEnvOverrides().Resolve(ProcessEnv{
			"URL_GITLAB_LOGIN": "https://legacy", "CLIENT_GITLAB_LOGIN_URL": "https://new",
		}).Get("CLIENT_GITLAB_LOGIN_URL"))
	})
	t.Run("reports GitHub radar as configured only when all six values are set", func(t *testing.T) {
		values := map[string]string{}
		for _, key := range githubRadarKeys[1:] {
			values[key] = "v"
		}
		o, _ := NewEnvOverrides(values)
		require.False(t, o.Resolve(ProcessEnv{}).IsGithubRadarConfigured)
		require.True(t, o.Resolve(ProcessEnv{githubRadarKeys[0]: "from-env"}).IsGithubRadarConfigured)
	})
	t.Run("organize shows the override and whether the env alone sets the key", func(t *testing.T) {
		o, _ := NewEnvOverrides(map[string]string{"CLIENT_ID_GOOGLE_LOGIN": "override", "CLIENT_SECRET_GOOGLE_LOGIN": ""})
		organized := o.Organize(ProcessEnv{
			"CLIENT_SECRET_GOOGLE_LOGIN": "env", "DISABLE_PUBLIC_SECRET_SHARING": "false", "V4_ROLLOUT_PERCENTAGE": "0",
		})
		require.Len(t, organized, len(overrideGroups))
		fields := map[string]OrganizedEnvOverrideField{}
		for _, g := range organized {
			for _, f := range g.Fields {
				fields[f.Key] = f
			}
		}
		require.Equal(t, OrganizedEnvOverrideField{
			Key: "CLIENT_ID_GOOGLE_LOGIN", Value: "override", HasEnvEntry: false, Description: "The Client ID of your GCP OAuth2 application.",
		}, fields["CLIENT_ID_GOOGLE_LOGIN"])
		require.Empty(t, fields["CLIENT_SECRET_GOOGLE_LOGIN"].Value)
		require.True(t, fields["CLIENT_SECRET_GOOGLE_LOGIN"].HasEnvEntry)
		require.False(t, fields["DISABLE_PUBLIC_SECRET_SHARING"].HasEnvEntry, "an env value that resolves to false is not set")
		require.True(t, fields["V4_ROLLOUT_PERCENTAGE"].HasEnvEntry)
		require.True(t, fields["CLIENT_GITLAB_LOGIN_URL"].HasEnvEntry)
		require.Equal(t, "Google SSO", organized[14].Name)
	})
}

func TestSignUpPolicy(t *testing.T) {
	open, closed, domain := true, false, "example.com, *.corp.io"
	require.Equal(t, SignUpRefusalClosed, SignUpPolicy{}.RefusalFor("a@example.com"))
	require.Equal(t, SignUpRefusalClosed, SignUpPolicy{allowSignUp: &closed}.RefusalFor("a@example.com"))
	require.Equal(t, SignUpAllowed, SignUpPolicy{allowSignUp: &open}.RefusalFor("a@anything.dev"))
	p := SignUpPolicy{allowSignUp: &open, allowedSignUpDomain: &domain}
	require.Equal(t, SignUpAllowed, p.RefusalFor("a@EXAMPLE.com"))
	require.Equal(t, SignUpAllowed, p.RefusalFor("a@eu.corp.io"))
	require.Equal(t, SignUpAllowed, p.RefusalFor("a@corp.io"))
	require.Equal(t, SignUpRefusalDomainNotAllowed, p.RefusalFor("a@corp.io.evil"))
	require.Equal(t, SignUpRefusalDomainNotAllowed, p.RefusalFor("a@other.com"))
	require.Equal(t, SignUpRefusalDomainNotAllowed, p.RefusalFor("not-an-email"))
}

func TestLoginPolicy(t *testing.T) {
	c := New(false)
	require.True(t, c.LoginPolicy().Allows(LoginMethodLDAP), "no stored list means every method")
	require.False(t, c.LoginPolicy().TrustsLdapEmails())

	require.NoError(t, c.ChangeLoginMethods([]LoginMethod{LoginMethodEmail}))
	require.True(t, c.LoginPolicy().Allows(LoginMethodEmail))
	require.False(t, c.LoginPolicy().Allows(LoginMethodLDAP))

	requireMessage(t, c.ChangeLoginMethods([]LoginMethod{}), 400, "At least one login method should be enabled.")
	requireMessage(t, c.ChangeLoginMethods([]LoginMethod{"email", "carrier-pigeon", "fax"}), 400, "Unknown login method: carrier-pigeon, fax")
	require.Equal(t, []string{"email"}, c.Settings().EnabledLoginMethods, "a refused change keeps the stored methods")
}

func TestInstanceSetup(t *testing.T) {
	c := New(false)
	require.NoError(t, c.AssertNotSetUp())
	require.NoError(t, c.CompleteSetup(true))
	require.True(t, *c.Settings().Initialized)
	require.False(t, c.SignUpPolicy().IsOpen())
	requireMessage(t, c.AssertNotSetUp(), 409, "Instance has already been set up")
	requireMessage(t, c.CompleteSetup(false), 409, "Instance has already been set up")

	c.GrantAdminIdentity("ABC")
	c.GrantAdminIdentity("abc")
	require.Equal(t, []string{"abc"}, c.Settings().AdminIdentityIDs)
	require.True(t, c.IsAdminIdentity("AbC"))

	err := c.RevokeAdminIdentity("other")
	requireMessage(t, err, 400, "Identity does not have super admin access")
	var apiErr *errutil.Error
	require.True(t, errors.As(err, &apiErr))
	require.Equal(t, "Identity", apiErr.Name)
	require.Equal(t, []string{"abc"}, c.Settings().AdminIdentityIDs)

	require.NoError(t, c.RevokeAdminIdentity("ABC"))
	require.False(t, c.IsAdminIdentity("abc"))
}

func TestCredentials(t *testing.T) {
	c := New(false)
	id, secret, empty := "client-id", "client-secret", ""
	require.NoError(t, c.ChangeSlackCredentials(SlackCredentialsChange{ClientID: &id, ClientSecret: &secret}, plainCipher))
	slack, err := c.SlackCredentials(plainCipher)
	require.NoError(t, err)
	require.Equal(t, SlackAppCredentials{ClientID: "client-id", ClientSecret: "client-secret"}, slack)
	require.Equal(t, SlackAppCredentials{ClientID: "client-id", ClientSecret: "client-secret", SigningSecret: "env"},
		slack.OrEnv(SlackAppCredentials{ClientID: "env", SigningSecret: "env"}))

	requireMessage(t, c.ChangeSlackCredentials(SlackCredentialsChange{ClientID: &empty, ClientSecret: &id}, plainCipher), 400,
		"Slack client ID cannot be empty. Slack and Microsoft Teams credentials can be changed but not cleared.")
	unchanged, _ := c.SlackCredentials(plainCipher)
	require.Equal(t, slack, unchanged)

	requireMessage(t, c.ChangeMicrosoftTeamsCredentials(MicrosoftTeamsCredentialsChange{BotID: &empty}, plainCipher), 400,
		"Microsoft Teams bot ID cannot be empty. Slack and Microsoft Teams credentials can be changed but not cleared.")
	require.NoError(t, c.ChangeMicrosoftTeamsCredentials(MicrosoftTeamsCredentialsChange{AppID: &id, ClientSecret: &secret}, plainCipher))
	teams, _ := c.MicrosoftTeamsCredentials(plainCipher)
	require.False(t, teams.IsComplete())

	require.NoError(t, c.ChangeGitHubAppCredentials(GitHubAppCredentialsChange{AppSlug: &id}, plainCipher))
	require.NoError(t, c.ChangeGitHubAppCredentials(GitHubAppCredentialsChange{AppSlug: &empty}, plainCipher), "GitHub app values can be cleared")
	github, _ := c.GitHubAppCredentials(plainCipher)
	require.Equal(t, GitHubAppCredentials{}, github)
}

func TestSettingsCarryNoCiphertext(t *testing.T) {
	c := New(true)
	s := c.Settings()
	require.Equal(t, ID, s.ID)
	require.True(t, s.FipsEnabled)
	require.True(t, *s.AllowSignUp)
	require.Empty(t, c.EnvOverridesVersion())
	o, _ := NewEnvOverrides(map[string]string{"CLIENT_ID_GOOGLE_LOGIN": "g"})
	require.NoError(t, c.ReplaceEnvOverrides(o, plainCipher))
	require.NotEmpty(t, c.EnvOverridesVersion())
}
