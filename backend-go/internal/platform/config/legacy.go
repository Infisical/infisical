package config

import "strconv"

// loadNotInEnvTS reads the variables existing Go code consumes that env.ts does not declare. The
// TypeScript backend reads them elsewhere: the logger and queue read theirs from process.env, and
// the app connection credentials are the admin-overridable values Instance Config Core parses.
// TODO(port): move each group to the unit that owns its TypeScript reader.
func loadNotInEnvTS(r *reader, cfg *Config) {
	cfg.LogLevel = r.str("LOG_LEVEL", "info")
	cfg.FipsEnabled = lenientBool(r, "FIPS_ENABLED", false)
	cfg.QueueWorkersEnabled = lenientBool(r, "QUEUE_WORKERS_ENABLED", true)
	cfg.QueueWorkerProfile = r.str("QUEUE_WORKER_PROFILE", "")
	cfg.ClickhouseAuditLogQueryEnabled = lenientBool(r, "CLICKHOUSE_AUDIT_LOG_QUERY_ENABLED", false)
	cfg.DisableAuditLogStorage = lenientBool(r, "DISABLE_AUDIT_LOG_STORAGE", false)
	cfg.BDDNockAPIEnabled = lenientBool(r, "BDD_NOCK_API_ENABLED", false)
	cfg.CrossProjectSecretSharing = r.str("CROSS_PROJECT_SECRET_SHARING_ORG_WHITELIST", "")
	cfg.LicenseServerKey = r.str("LICENSE_SERVER_KEY", "")

	cfg.ClientIDGoogleLogin = r.str("CLIENT_ID_GOOGLE_LOGIN", "")
	cfg.ClientSecretGoogleLogin = r.str("CLIENT_SECRET_GOOGLE_LOGIN", "")
	cfg.ClientIDGithubLogin = r.str("CLIENT_ID_GITHUB_LOGIN", "")
	cfg.ClientSecretGithubLogin = r.str("CLIENT_SECRET_GITHUB_LOGIN", "")
	cfg.ClientIDGitlabLogin = r.str("CLIENT_ID_GITLAB_LOGIN", "")
	cfg.ClientSecretGitlabLogin = r.str("CLIENT_SECRET_GITLAB_LOGIN", "")
	cfg.ClientGitlabLoginURL = r.str("CLIENT_GITLAB_LOGIN_URL", "")

	cfg.GatewayInfisicalStaticIPAddress = r.str("GATEWAY_INFISICAL_STATIC_IP_ADDRESS", "")
	cfg.GatewayRelayAddress = r.str("GATEWAY_RELAY_ADDRESS", "")
	cfg.GatewayRelayRealm = r.str("GATEWAY_RELAY_REALM", "")
	cfg.GatewayRelayAuthSecret = r.str("GATEWAY_RELAY_AUTH_SECRET", "")

	cfg.InfAppConnectionAWSAccessKeyID = r.str("INF_APP_CONNECTION_AWS_ACCESS_KEY_ID", "")
	cfg.InfAppConnectionAWSSecretAccessKey = r.str("INF_APP_CONNECTION_AWS_SECRET_ACCESS_KEY", "")
	cfg.InfAppConnectionGithubOAuthClientID = r.str("INF_APP_CONNECTION_GITHUB_OAUTH_CLIENT_ID", "")
	cfg.InfAppConnectionGithubOAuthClientSecret = r.str("INF_APP_CONNECTION_GITHUB_OAUTH_CLIENT_SECRET", "")
	cfg.InfAppConnectionGithubAppClientID = r.str("INF_APP_CONNECTION_GITHUB_APP_CLIENT_ID", "")
	cfg.InfAppConnectionGithubAppClientSecret = r.str("INF_APP_CONNECTION_GITHUB_APP_CLIENT_SECRET", "")
	cfg.InfAppConnectionGithubAppPrivateKey = r.str("INF_APP_CONNECTION_GITHUB_APP_PRIVATE_KEY", "")
	cfg.InfAppConnectionGithubAppSlug = r.str("INF_APP_CONNECTION_GITHUB_APP_SLUG", "")
	cfg.InfAppConnectionGithubAppID = r.str("INF_APP_CONNECTION_GITHUB_APP_ID", "")
	cfg.InfAppConnectionGithubRadarAppClientID = r.str("INF_APP_CONNECTION_GITHUB_RADAR_APP_CLIENT_ID", "")
	cfg.InfAppConnectionGithubRadarAppClientSecret = r.str("INF_APP_CONNECTION_GITHUB_RADAR_APP_CLIENT_SECRET", "")
	cfg.InfAppConnectionGithubRadarAppPrivateKey = r.str("INF_APP_CONNECTION_GITHUB_RADAR_APP_PRIVATE_KEY", "")
	cfg.InfAppConnectionGithubRadarAppSlug = r.str("INF_APP_CONNECTION_GITHUB_RADAR_APP_SLUG", "")
	cfg.InfAppConnectionGithubRadarAppID = r.str("INF_APP_CONNECTION_GITHUB_RADAR_APP_ID", "")
	cfg.InfAppConnectionGithubRadarAppWebhookSecret = r.str("INF_APP_CONNECTION_GITHUB_RADAR_APP_WEBHOOK_SECRET", "")
	cfg.InfAppConnectionGitlabOAuthClientID = r.str("INF_APP_CONNECTION_GITLAB_OAUTH_CLIENT_ID", "")
	cfg.InfAppConnectionGitlabOAuthClientSecret = r.str("INF_APP_CONNECTION_GITLAB_OAUTH_CLIENT_SECRET", "")
	cfg.InfAppConnectionGCPServiceAccountCredential = r.str("INF_APP_CONNECTION_GCP_SERVICE_ACCOUNT_CREDENTIAL", "")
	cfg.InfAppConnectionAzureClientID = r.str("INF_APP_CONNECTION_AZURE_CLIENT_ID", "")
	cfg.InfAppConnectionAzureClientSecret = r.str("INF_APP_CONNECTION_AZURE_CLIENT_SECRET", "")
	cfg.InfAppConnectionAzureAppConfigurationClientID = r.str("INF_APP_CONNECTION_AZURE_APP_CONFIGURATION_CLIENT_ID", "")
	cfg.InfAppConnectionAzureAppConfigurationClientSecret = r.str("INF_APP_CONNECTION_AZURE_APP_CONFIGURATION_CLIENT_SECRET", "")
	cfg.InfAppConnectionAzureKeyVaultClientID = r.str("INF_APP_CONNECTION_AZURE_KEY_VAULT_CLIENT_ID", "")
	cfg.InfAppConnectionAzureKeyVaultClientSecret = r.str("INF_APP_CONNECTION_AZURE_KEY_VAULT_CLIENT_SECRET", "")
	cfg.InfAppConnectionAzureClientSecretsClientID = r.str("INF_APP_CONNECTION_AZURE_CLIENT_SECRETS_CLIENT_ID", "")
	cfg.InfAppConnectionAzureClientSecretsClientSecret = r.str("INF_APP_CONNECTION_AZURE_CLIENT_SECRETS_CLIENT_SECRET", "")
	cfg.InfAppConnectionAzureDevOpsClientID = r.str("INF_APP_CONNECTION_AZURE_DEVOPS_CLIENT_ID", "")
	cfg.InfAppConnectionAzureDevOpsClientSecret = r.str("INF_APP_CONNECTION_AZURE_DEVOPS_CLIENT_SECRET", "")
	cfg.InfAppConnectionHerokuOAuthClientID = r.str("INF_APP_CONNECTION_HEROKU_OAUTH_CLIENT_ID", "")
	cfg.InfAppConnectionHerokuOAuthClientSecret = r.str("INF_APP_CONNECTION_HEROKU_OAUTH_CLIENT_SECRET", "")
}

func lenientBool(r *reader, key string, def bool) bool {
	val, _ := r.trimmed(key)
	if parsed, err := strconv.ParseBool(val); err == nil {
		return parsed
	}
	return def
}

func deriveNotInEnvTS(cfg *Config) {
	cfg.IsSecretScanningV2Configured = cfg.InfAppConnectionGithubRadarAppID != "" &&
		cfg.InfAppConnectionGithubRadarAppPrivateKey != "" &&
		cfg.InfAppConnectionGithubRadarAppSlug != "" &&
		cfg.InfAppConnectionGithubRadarAppClientID != "" &&
		cfg.InfAppConnectionGithubRadarAppClientSecret != "" &&
		cfg.InfAppConnectionGithubRadarAppWebhookSecret != ""

	// The per-service Azure apps fall back to the single app older deployments configured.
	fallback := func(dst *string, val string) {
		if *dst == "" {
			*dst = val
		}
	}
	fallback(&cfg.InfAppConnectionAzureDevOpsClientID, cfg.InfAppConnectionAzureClientID)
	fallback(&cfg.InfAppConnectionAzureDevOpsClientSecret, cfg.InfAppConnectionAzureClientSecret)
	fallback(&cfg.InfAppConnectionAzureClientSecretsClientID, cfg.InfAppConnectionAzureClientID)
	fallback(&cfg.InfAppConnectionAzureClientSecretsClientSecret, cfg.InfAppConnectionAzureClientSecret)
	fallback(&cfg.InfAppConnectionAzureKeyVaultClientID, cfg.InfAppConnectionAzureClientID)
	fallback(&cfg.InfAppConnectionAzureKeyVaultClientSecret, cfg.InfAppConnectionAzureClientSecret)
	fallback(&cfg.InfAppConnectionAzureAppConfigurationClientID, cfg.InfAppConnectionAzureClientID)
	fallback(&cfg.InfAppConnectionAzureAppConfigurationClientSecret, cfg.InfAppConnectionAzureClientSecret)
	fallback(&cfg.InfAppConnectionHerokuOAuthClientID, cfg.ClientIDHeroku)
	fallback(&cfg.InfAppConnectionHerokuOAuthClientSecret, cfg.ClientSecretHeroku)
}
