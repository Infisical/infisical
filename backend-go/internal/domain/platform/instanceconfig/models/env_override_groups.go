// Code generated from backend/src/domains/platform/instance-config-core/ce/models/env-overrides.ts; DO NOT EDIT.

package models

// overrideGroups lists the env keys an instance admin can override, in the order the admin console shows them.
var overrideGroups = []EnvOverrideGroup{
	{Key: "auditLogs", Name: "Audit Logs", Fields: []EnvOverrideField{
		{Key: "DISABLE_POSTGRES_AUDIT_LOG_STORAGE", Description: "Disable PostgreSQL audit log storage"},
		{Key: "DISABLE_AUDIT_LOG_STORAGE", Description: "Legacy alias for DISABLE_POSTGRES_AUDIT_LOG_STORAGE (deprecated)"},
	}},
	{Key: "aws", Name: "AWS", Fields: []EnvOverrideField{
		{Key: "INF_APP_CONNECTION_AWS_ACCESS_KEY_ID", Description: "The Access Key ID of your AWS account."},
		{Key: "INF_APP_CONNECTION_AWS_SECRET_ACCESS_KEY", Description: "The Client Secret of your AWS application."},
	}},
	{Key: "azureAppConfiguration", Name: "Azure App Connection: App Configuration", Fields: []EnvOverrideField{
		{Key: "INF_APP_CONNECTION_AZURE_APP_CONFIGURATION_CLIENT_ID", Description: "The Application (Client) ID of your Azure application."},
		{Key: "INF_APP_CONNECTION_AZURE_APP_CONFIGURATION_CLIENT_SECRET", Description: "The Client Secret of your Azure application."},
	}},
	{Key: "azureKeyVault", Name: "Azure App Connection: Key Vault", Fields: []EnvOverrideField{
		{Key: "INF_APP_CONNECTION_AZURE_KEY_VAULT_CLIENT_ID", Description: "The Application (Client) ID of your Azure application."},
		{Key: "INF_APP_CONNECTION_AZURE_KEY_VAULT_CLIENT_SECRET", Description: "The Client Secret of your Azure application."},
	}},
	{Key: "azureClientSecrets", Name: "Azure App Connection: Client Secrets", Fields: []EnvOverrideField{
		{Key: "INF_APP_CONNECTION_AZURE_CLIENT_SECRETS_CLIENT_ID", Description: "The Application (Client) ID of your Azure application."},
		{Key: "INF_APP_CONNECTION_AZURE_CLIENT_SECRETS_CLIENT_SECRET", Description: "The Client Secret of your Azure application."},
	}},
	{Key: "azureDevOps", Name: "Azure App Connection: DevOps", Fields: []EnvOverrideField{
		{Key: "INF_APP_CONNECTION_AZURE_DEVOPS_CLIENT_ID", Description: "The Application (Client) ID of your Azure application."},
		{Key: "INF_APP_CONNECTION_AZURE_DEVOPS_CLIENT_SECRET", Description: "The Client Secret of your Azure application."},
	}},
	{Key: "gcp", Name: "GCP", Fields: []EnvOverrideField{
		{Key: "INF_APP_CONNECTION_GCP_SERVICE_ACCOUNT_CREDENTIAL", Description: "The GCP credentials JSON used as the impersonation source. Accepts either a service account key (type \"service_account\") or a workload identity federation config (type \"external_account\"). For external_account, the referenced credential source (file, URL, or metadata endpoint) must be reachable from the instance."},
	}},
	{Key: "github_app", Name: "GitHub App", Fields: []EnvOverrideField{
		{Key: "INF_APP_CONNECTION_GITHUB_APP_CLIENT_ID", Description: "The Client ID of your GitHub application."},
		{Key: "INF_APP_CONNECTION_GITHUB_APP_CLIENT_SECRET", Description: "The Client Secret of your GitHub application."},
		{Key: "INF_APP_CONNECTION_GITHUB_APP_SLUG", Description: "The Slug of your GitHub application. This is the one found in the URL."},
		{Key: "INF_APP_CONNECTION_GITHUB_APP_ID", Description: "The App ID of your GitHub application."},
		{Key: "INF_APP_CONNECTION_GITHUB_APP_PRIVATE_KEY", Description: "The Private Key of your GitHub application."},
		{Key: "INF_APP_CONNECTION_GITHUB_APP_HOST", Description: "The hostname of the GitHub instance used by the shared GitHub App (e.g. github.example.com for GitHub Enterprise Server). Defaults to github.com. Must be set when the shared app is registered on a GHES instance."},
	}},
	{Key: "github_oauth", Name: "GitHub OAuth", Fields: []EnvOverrideField{
		{Key: "INF_APP_CONNECTION_GITHUB_OAUTH_CLIENT_ID", Description: "The Client ID of your GitHub OAuth application."},
		{Key: "INF_APP_CONNECTION_GITHUB_OAUTH_CLIENT_SECRET", Description: "The Client Secret of your GitHub OAuth application."},
	}},
	{Key: "github_radar_app", Name: "GitHub Radar App", Fields: []EnvOverrideField{
		{Key: "INF_APP_CONNECTION_GITHUB_RADAR_APP_CLIENT_ID", Description: "The Client ID of your GitHub application."},
		{Key: "INF_APP_CONNECTION_GITHUB_RADAR_APP_CLIENT_SECRET", Description: "The Client Secret of your GitHub application."},
		{Key: "INF_APP_CONNECTION_GITHUB_RADAR_APP_SLUG", Description: "The Slug of your GitHub application. This is the one found in the URL."},
		{Key: "INF_APP_CONNECTION_GITHUB_RADAR_APP_ID", Description: "The App ID of your GitHub application."},
		{Key: "INF_APP_CONNECTION_GITHUB_RADAR_APP_PRIVATE_KEY", Description: "The Private Key of your GitHub application."},
		{Key: "INF_APP_CONNECTION_GITHUB_RADAR_APP_WEBHOOK_SECRET", Description: "The Webhook Secret of your GitHub application."},
	}},
	{Key: "github_iac_app", Name: "GitHub IaC App", Fields: []EnvOverrideField{
		{Key: "INF_APP_CONNECTION_GITHUB_IAC_APP_CLIENT_ID", Description: "The Client ID of your GitHub application."},
		{Key: "INF_APP_CONNECTION_GITHUB_IAC_APP_CLIENT_SECRET", Description: "The Client Secret of your GitHub application."},
		{Key: "INF_APP_CONNECTION_GITHUB_IAC_APP_SLUG", Description: "The Slug of your GitHub application. This is the one found in the URL."},
		{Key: "INF_APP_CONNECTION_GITHUB_IAC_APP_ID", Description: "The App ID of your GitHub application."},
		{Key: "INF_APP_CONNECTION_GITHUB_IAC_APP_PRIVATE_KEY", Description: "The Private Key of your GitHub application."},
		{Key: "INF_APP_CONNECTION_GITHUB_IAC_APP_WEBHOOK_SECRET", Description: "The Webhook Secret of your GitHub application."},
	}},
	{Key: "github_sso", Name: "GitHub SSO", Fields: []EnvOverrideField{
		{Key: "CLIENT_ID_GITHUB_LOGIN", Description: "The Client ID of your GitHub OAuth application."},
		{Key: "CLIENT_SECRET_GITHUB_LOGIN", Description: "The Client Secret of your GitHub OAuth application."},
	}},
	{Key: "gitlab_oauth", Name: "GitLab OAuth", Fields: []EnvOverrideField{
		{Key: "INF_APP_CONNECTION_GITLAB_OAUTH_CLIENT_ID", Description: "The Client ID of your GitLab OAuth application."},
		{Key: "INF_APP_CONNECTION_GITLAB_OAUTH_CLIENT_SECRET", Description: "The Client Secret of your GitLab OAuth application."},
	}},
	{Key: "gitlab_sso", Name: "GitLab SSO", Fields: []EnvOverrideField{
		{Key: "CLIENT_ID_GITLAB_LOGIN", Description: "The Client ID of your GitLab application."},
		{Key: "CLIENT_SECRET_GITLAB_LOGIN", Description: "The Secret of your GitLab application."},
		{Key: "CLIENT_GITLAB_LOGIN_URL", Description: "The URL of your self-hosted instance of GitLab where the OAuth application is registered. If no URL is passed in, this will default to https://gitlab.com."},
	}},
	{Key: "google_sso", Name: "Google SSO", Fields: []EnvOverrideField{
		{Key: "CLIENT_ID_GOOGLE_LOGIN", Description: "The Client ID of your GCP OAuth2 application."},
		{Key: "CLIENT_SECRET_GOOGLE_LOGIN", Description: "The Client Secret of your GCP OAuth2 application."},
	}},
	{Key: "heroku", Name: "Heroku", Fields: []EnvOverrideField{
		{Key: "INF_APP_CONNECTION_HEROKU_OAUTH_CLIENT_ID", Description: "The Client ID of your Heroku application."},
		{Key: "INF_APP_CONNECTION_HEROKU_OAUTH_CLIENT_SECRET", Description: "The Client Secret of your Heroku application."},
	}},
	{Key: "stripe", Name: "Stripe", Fields: []EnvOverrideField{
		{Key: "INF_APP_CONNECTION_STRIPE_OAUTH_CLIENT_ID", Description: "The Client ID of your Stripe app."},
		{Key: "INF_APP_CONNECTION_STRIPE_OAUTH_AUTHORIZE_URL", Description: "Optional. Overrides the Stripe App Marketplace install link, which is otherwise derived from the Client ID above. Set it to the test-mode or sandbox link from the Stripe dashboard when the secret key below is not a live-mode key."},
		{Key: "INF_APP_CONNECTION_STRIPE_SECRET_KEY", Description: "The secret API key of the Stripe account that owns your Stripe app. Infisical authenticates as this account and names the customer's account with Stripe-Context."},
	}},
	{Key: "newUiRollout", Name: "New UI Rollout", Fields: []EnvOverrideField{
		{Key: "V4_ROLLOUT_PERCENTAGE", Description: "Percentage of organizations (0 to 100) whose members are prompted to try the new UI. Organizations join in a fixed order as it rises. Defaults to 0."},
	}},
	{Key: "secretSharing", Name: "Secret Sharing", Fields: []EnvOverrideField{
		{Key: "DISABLE_PUBLIC_SECRET_SHARING", Description: "Disable creation of unauthenticated public secret shares (the /share-secret page). Set to 'true' to block public sharing."},
	}},
}
