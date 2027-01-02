package config

const (
	// ProviderGithubAccessTokenHeader carries a user's GitHub token on requests that act on GitHub for them.
	ProviderGithubAccessTokenHeader = "x-infisical-github-auth-access-token"
	// AuditLogSensitiveValue replaces a sensitive value in an audit log event.
	AuditLogSensitiveValue = "*****"
)
