package config

import (
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// minimalEnv is the least a process needs to boot.
func minimalEnv(overrides map[string]string) map[string]string {
	env := map[string]string{
		"DB_CONNECTION_URI": "postgres://infisical:infisical@localhost:5432/infisical",
		"REDIS_URL":         "redis://localhost:6379",
		"AUTH_SECRET":       "test-auth-secret",
		"ENCRYPTION_KEY":    "test-encryption-key",
	}
	for key, val := range overrides {
		env[key] = val
	}
	return env
}

func mustLoad(t *testing.T, overrides map[string]string) *Config {
	t.Helper()
	cfg, _, err := LoadFromMap(minimalEnv(overrides))
	require.NoError(t, err)
	return cfg
}

// issuesFor returns the messages reported against key, without the "KEY: " prefix.
func issuesFor(t *testing.T, overrides map[string]string, key string) []string {
	t.Helper()
	cfg, _, err := LoadFromMap(minimalEnv(overrides))
	if err == nil {
		return nil
	}
	require.Nil(t, cfg, "a rejected environment must not yield a config")
	var validationErr *ValidationError
	require.ErrorAs(t, err, &validationErr)

	var messages []string
	for _, issue := range validationErr.Issues {
		if message, ok := strings.CutPrefix(issue, key+": "); ok {
			messages = append(messages, message)
		}
	}
	return messages
}

func allIssues(overrides map[string]string) string {
	_, _, err := LoadFromMap(minimalEnv(overrides))
	if err == nil {
		return ""
	}
	return err.Error()
}

func TestLoad_Defaults(t *testing.T) {
	cfg := mustLoad(t, nil)

	assert.Equal(t, 4000, cfg.Port)
	assert.Equal(t, "localhost", cfg.Host)
	assert.Equal(t, NodeEnvProduction, cfg.NodeEnv)
	assert.True(t, cfg.IsProductionMode)
	assert.Equal(t, "mymaster", cfg.RedisSentinelMasterName)
	assert.Equal(t, "5432", cfg.DBPort)
	assert.Equal(t, 0, cfg.DBPoolMin)
	assert.Equal(t, 10, cfg.DBPoolMax)
	assert.Equal(t, 10, cfg.SaltRounds)
	assert.Equal(t, 7, cfg.KMSRootKeyRetentionDays)
	assert.Equal(t, 10000, cfg.MaxLeaseLimit)
	assert.Equal(t, LimitModeOff, cfg.SecretReadConcurrencyLimitMode)
	assert.Equal(t, 536_870_912, cfg.SecretReadHeapBaselineBytes)
	assert.Equal(t, 65_536, cfg.SecretValueMaxBytes)
	assert.Nil(t, cfg.MaxSecretsPerBatchRequest)
	assert.Nil(t, cfg.BreachedPasswordCheckEnabled)
	assert.Equal(t, 587, cfg.SMTPPort)
	assert.Equal(t, "Infisical", cfg.SMTPFromName)
	assert.True(t, cfg.SMTPRequireTLS)
	assert.True(t, cfg.SMTPTLSRejectUnauthorized)
	assert.True(t, cfg.TelemetryEnabled)
	assert.Equal(t, "https://app.posthog.com", cfg.PosthogHost)
	assert.Equal(t, "10d", cfg.JWTAuthLifetime)
	assert.Equal(t, "90d", cfg.JWTRefreshLifetime)
	assert.Equal(t, 90*24*60*60, cfg.MaxMachineIdentityTokenAgeSeconds)
	assert.Equal(t, time.Date(2026, time.May, 4, 0, 0, 0, 0, time.UTC), cfg.LegacyIdentityAccessTokenExpirationEnforcedAt)
	assert.Equal(t, "https://gitlab.com", cfg.URLGitlabURL)
	assert.Equal(t, "infisical-radar", cfg.SecretScanningGitAppSlug)
	assert.Equal(t, 2048, cfg.SecretScanningMemoryLimitMB)
	assert.Equal(t, "https://portal.infisical.com", cfg.LicenseServerURL)
	assert.Equal(t, 30000, cfg.OTELOTLPPushInterval)
	assert.True(t, cfg.OTELHTTPInstrumentationEnabled)
	assert.Equal(t, "x-ssl-client-cert", cfg.SSLClientCertificateHeaderKey)
	assert.Equal(t, 3.7, cfg.ParamsFolderSecretDetectionEntropy)
	assert.Equal(t, "/infisical-honey-tokens/", cfg.HoneyTokenManagedAWSIAMPath)
	assert.Equal(t, "prod", cfg.DatadogEnv)
	assert.Equal(t, "100", cfg.PITCheckpointWindow)
	assert.Equal(t, "master", cfg.ContentfulEnvironment)
	assert.Equal(t, DefaultClickhouseAuditLogInsertSettings(), cfg.ParsedClickhouseAuditLogInsertSettings)
	assert.Equal(t, "ReplacingMergeTree", cfg.ClickhouseAuditLogEngine)
	assert.True(t, cfg.ClickhouseAuditLogEnabled)
	assert.False(t, cfg.IsCloud)
	assert.False(t, cfg.StandaloneMode)
	assert.Empty(t, cfg.ParsedACMEDNSResolverServers)
}

func TestLoad_StringsAreTrimmedAndBlankIsUnset(t *testing.T) {
	cfg := mustLoad(t, map[string]string{
		"SMTP_HOST":      "  smtp.example.com  ",
		"SMTP_FROM_NAME": "   ",
		"SITE_URL":       "https://app.example.com/",
	})

	assert.Equal(t, "smtp.example.com", cfg.SMTPHost)
	assert.True(t, cfg.IsSmtpConfigured)
	assert.Equal(t, "Infisical", cfg.SMTPFromName)
	assert.Equal(t, "https://app.example.com", cfg.SiteURL)
}

func TestLoad_StrBoolOnlyAcceptsTheExactStringTrue(t *testing.T) {
	cfg := mustLoad(t, map[string]string{
		"INFISICAL_CLOUD":                 "true",
		"MAINTENANCE_MODE":                "TRUE",
		"HTTPS_ENABLED":                   "1",
		"TELEMETRY_ENABLED":               "",
		"SMTP_REQUIRE_TLS":                "false",
		"BREACHED_PASSWORD_CHECK_ENABLED": "false",
	})

	assert.True(t, cfg.InfisicalCloud)
	assert.False(t, cfg.MaintenanceMode)
	assert.False(t, cfg.HTTPSEnabled)
	assert.False(t, cfg.TelemetryEnabled, "a variable set to the empty string is not its default")
	assert.False(t, cfg.SMTPRequireTLS)
	require.NotNil(t, cfg.BreachedPasswordCheckEnabled)
	assert.False(t, *cfg.BreachedPasswordCheckEnabled)
}

func TestLoad_EnumsRejectOtherValues(t *testing.T) {
	assert.Equal(t, []string{"Invalid enum value. Expected 'true' | 'false', received 'yes'"},
		issuesFor(t, map[string]string{"DISABLE_SECRET_SCANNING": "yes"}, "DISABLE_SECRET_SCANNING"))
	assert.Equal(t, []string{"Invalid enum value. Expected 'development' | 'test' | 'production', received 'staging'"},
		issuesFor(t, map[string]string{"NODE_ENV": "staging"}, "NODE_ENV"))
	assert.Equal(t, []string{"Invalid enum value. Expected 'off' | 'observe' | 'enforce', received 'on'"},
		issuesFor(t, map[string]string{"SECRET_SIZE_LIMIT_MODE": "on"}, "SECRET_SIZE_LIMIT_MODE"))
	assert.NotEmpty(t, issuesFor(t, map[string]string{"OTEL_EXPORT_TYPE": "zipkin"}, "OTEL_EXPORT_TYPE"))
	assert.NotEmpty(t, issuesFor(t, map[string]string{"INTERNAL_REGION": "apac"}, "INTERNAL_REGION"))

	cfg := mustLoad(t, map[string]string{"STANDALONE_MODE": "true", "REDIS_CLUSTER_ENABLE_TLS": "true", "INTERNAL_REGION": "eu"})
	assert.True(t, cfg.StandaloneMode)
	assert.True(t, cfg.RedisClusterEnableTLS)
	assert.Equal(t, "eu", cfg.InternalRegion)
}

func TestLoad_NumbersCoerceLikeJavaScript(t *testing.T) {
	cfg := mustLoad(t, map[string]string{"PORT": " 8080 ", "SMTP_PORT": "", "DB_POOL_MAX": "2e1", "HSM_SLOT": "0x10"})
	assert.Equal(t, 8080, cfg.Port)
	assert.Equal(t, 0, cfg.SMTPPort, "Number(\"\") is 0")
	assert.Equal(t, 20, cfg.DBPoolMax)
	assert.Equal(t, 16, cfg.HSMSlot)

	assert.Equal(t, []string{"Expected number, received nan"}, issuesFor(t, map[string]string{"PORT": "http"}, "PORT"))
	assert.Equal(t, []string{"Expected integer, received float"},
		issuesFor(t, map[string]string{"DB_POOL_MAX": "1.5"}, "DB_POOL_MAX"))
	assert.Equal(t, []string{"Number must be greater than or equal to 1"},
		issuesFor(t, map[string]string{"DB_POOL_MAX": "0"}, "DB_POOL_MAX"))
	assert.Equal(t, []string{"Number must be less than or equal to 90"},
		issuesFor(t, map[string]string{"KMS_ROOT_KEY_RETENTION_DAYS": "91"}, "KMS_ROOT_KEY_RETENTION_DAYS"))
}

func TestLoad_MaxSecretsPerBatchRequest(t *testing.T) {
	assert.Nil(t, mustLoad(t, map[string]string{"MAX_SECRETS_PER_BATCH_REQUEST": "  "}).MaxSecretsPerBatchRequest)

	limit := mustLoad(t, map[string]string{"MAX_SECRETS_PER_BATCH_REQUEST": "250"}).MaxSecretsPerBatchRequest
	require.NotNil(t, limit)
	assert.Equal(t, 250, *limit)

	assert.NotEmpty(t, issuesFor(t, map[string]string{"MAX_SECRETS_PER_BATCH_REQUEST": "0"}, "MAX_SECRETS_PER_BATCH_REQUEST"))
}

func TestLoad_SaltRounds(t *testing.T) {
	assert.Equal(t, 12, mustLoad(t, map[string]string{"SALT_ROUNDS": "0"}).SaltRounds)
	assert.Equal(t, 14, mustLoad(t, map[string]string{"SALT_ROUNDS": "14"}).SaltRounds)
	assert.Equal(t, []string{"Expected number, received string"},
		issuesFor(t, map[string]string{"BCRYPT_SALT_ROUND": "10"}, "BCRYPT_SALT_ROUND"))
}

func TestLoad_RequiredVariables(t *testing.T) {
	env := minimalEnv(nil)
	delete(env, "AUTH_SECRET")
	delete(env, "REDIS_URL")
	delete(env, "DB_CONNECTION_URI")
	delete(env, "ENCRYPTION_KEY")

	cfg, _, err := LoadFromMap(env)

	require.Nil(t, cfg)
	var validationErr *ValidationError
	require.ErrorAs(t, err, &validationErr)
	assert.Contains(t, validationErr.Issues, "AUTH_SECRET: Required")
	assert.Contains(t, validationErr.Issues, "Either REDIS_URL, REDIS_SENTINEL_HOSTS or REDIS_CLUSTER_HOSTS  must be defined.")
	assert.Contains(t, validationErr.Issues, "DB_CONNECTION_URI: Required (or set DB_HOST, DB_USER and DB_NAME)")
	assert.Contains(t, validationErr.Issues, "Either ENCRYPTION_KEY or ROOT_ENCRYPTION_KEY is required")
}

func TestLoad_FallbackVariables(t *testing.T) {
	env := minimalEnv(map[string]string{
		"JWT_AUTH_SECRET":                          "old-name-secret",
		"NEXT_PUBLIC_SAML_ORG_SLUG":                "acme",
		"INF_APP_CONNECTION_AWS_ACCESS_KEY_ID":     "AKIAEXAMPLE",
		"INF_APP_CONNECTION_AWS_SECRET_ACCESS_KEY": "aws-secret",
		"HONEY_TOKEN_MANAGED_AWS_ACCESS_KEY_ID":    "AKIAHONEY",
	})
	delete(env, "AUTH_SECRET")

	cfg, _, err := LoadFromMap(env)

	require.NoError(t, err)
	assert.Equal(t, "old-name-secret", cfg.AuthSecret)
	assert.Equal(t, "acme", cfg.DefaultSAMLOrgSlug)
	assert.Equal(t, "AKIAEXAMPLE", cfg.DynamicSecretAWSAccessKeyID)
	assert.Equal(t, "aws-secret", cfg.DynamicSecretAWSSecretAccessKey)
	assert.Equal(t, "AKIAHONEY", cfg.HoneyTokenManagedAWSAccessKeyID)
	assert.Equal(t, "aws-secret", cfg.HoneyTokenManagedAWSSecretAccessKey)
}

func TestLoad_DatabaseURIFromParts(t *testing.T) {
	env := minimalEnv(map[string]string{"DB_HOST": "db", "DB_USER": "infisical", "DB_PASSWORD": "p@ss", "DB_NAME": "app"})
	delete(env, "DB_CONNECTION_URI")

	cfg, _, err := LoadFromMap(env)

	require.NoError(t, err)
	assert.Equal(t, "postgresql://infisical:p@ss@db:5432/app", cfg.DBConnectionURI)
}

func TestLoad_DatabaseReadReplicas(t *testing.T) {
	cfg := mustLoad(t, map[string]string{
		"DB_READ_REPLICAS": `[{"DB_CONNECTION_URI":"postgres://replica-1/app","DB_ROOT_CERT":" Y2VydA== "},{"DB_CONNECTION_URI":"postgres://replica-2/app"}]`,
	})
	assert.Equal(t, []DBReadReplica{
		{DBConnectionURI: "postgres://replica-1/app", DBRootCert: "Y2VydA=="},
		{DBConnectionURI: "postgres://replica-2/app"},
	}, cfg.DBReadReplicas)
	assert.Equal(t, cfg.DBReadReplicas, cfg.DatabaseCredentials().ReadReplicas)

	assert.NotEmpty(t, issuesFor(t, map[string]string{"DB_READ_REPLICAS": "not json"}, "DB_READ_REPLICAS"))
	assert.NotEmpty(t, issuesFor(t, map[string]string{"DB_READ_REPLICAS": `[{"DB_ROOT_CERT":"x"}]`}, "DB_READ_REPLICAS"))
}

func TestLoad_PoolMinMustNotExceedMax(t *testing.T) {
	assert.Equal(t, []string{"DB_POOL_MIN (11) must be less than or equal to DB_POOL_MAX (10)."},
		issuesFor(t, map[string]string{"DB_POOL_MIN": "11"}, "DB_POOL_MIN"))
	assert.Equal(t, []string{"AUDIT_LOGS_DB_POOL_MIN (5) must be less than or equal to AUDIT_LOGS_DB_POOL_MAX (2)."},
		issuesFor(t, map[string]string{"AUDIT_LOGS_DB_POOL_MIN": "5", "AUDIT_LOGS_DB_POOL_MAX": "2"}, "AUDIT_LOGS_DB_POOL_MIN"))

	cfg := mustLoad(t, map[string]string{"DB_REPLICA_POOL_MIN": "3", "DB_REPLICA_POOL_MAX": "3"})
	assert.Equal(t, PoolSize{Min: 3, Max: 3}, cfg.DatabaseCredentials().ReplicaPool)
}

func TestLoad_RedisHostLists(t *testing.T) {
	env := minimalEnv(map[string]string{
		"REDIS_SENTINEL_HOSTS": " 10.0.0.1:26379, 10.0.0.2:26380 ",
		"REDIS_READ_REPLICAS":  "replica:6379",
	})
	delete(env, "REDIS_URL")

	cfg, _, err := LoadFromMap(env)

	require.NoError(t, err)
	assert.Equal(t, []RedisHostPort{{Host: "10.0.0.1", Port: 26379}, {Host: "10.0.0.2", Port: 26380}}, cfg.ParsedRedisSentinelHosts)
	assert.Equal(t, []RedisHostPort{{Host: "replica", Port: 6379}}, cfg.ParsedRedisReadReplicas)
	assert.True(t, cfg.IsRedisSentinelMode)
	assert.True(t, cfg.IsRedisConfigured)

	assert.NotEmpty(t, issuesFor(t, map[string]string{"REDIS_CLUSTER_HOSTS": "node-without-port"}, "REDIS_CLUSTER_HOSTS"))
	assert.NotEmpty(t, issuesFor(t, map[string]string{"REDIS_CLUSTER_HOSTS": "node:abc"}, "REDIS_CLUSTER_HOSTS"))
}

func TestLoad_JSONVariables(t *testing.T) {
	cfg := mustLoad(t, map[string]string{
		"CLICKHOUSE_AUDIT_LOG_INSERT_SETTINGS":             `{"async_insert":1,"wait_for_async_insert":1}`,
		"CORS_ALLOWED_ORIGINS":                             `["https://a.example.com","https://b.example.com"]`,
		"CORS_ALLOWED_HEADERS":                             `["x-custom"]`,
		"ACME_DEVELOPMENT_HTTP01_CHALLENGE_HOST_OVERRIDES": `{"example.com":"localhost:8087"}`,
		"ACME_DNS_RESOLVER_SERVERS":                        "1.1.1.1,8.8.8.8",
		"PARAMS_FOLDER_SECRET_DETECTION_PATHS":             `[{"secretPath":"/params","projectId":"p1"}]`,
		"SECRET_SCANNING_ORG_WHITELIST":                    "org-a,org-b",
	})

	assert.Equal(t, map[string]any{"async_insert": float64(1), "wait_for_async_insert": float64(1)}, cfg.ParsedClickhouseAuditLogInsertSettings)
	assert.Equal(t, []string{"https://a.example.com", "https://b.example.com"}, cfg.ParsedCORSAllowedOrigins)
	assert.Equal(t, []string{"x-custom"}, cfg.ParsedCORSAllowedHeaders)
	assert.Equal(t, map[string]string{"example.com": "localhost:8087"}, cfg.ParsedACMEDevelopmentHTTP01ChallengeHostOverrides)
	assert.Equal(t, []string{"1.1.1.1", "8.8.8.8"}, cfg.ParsedACMEDNSResolverServers)
	assert.Equal(t, []SecretDetectionPath{{SecretPath: "/params", ProjectID: "p1"}}, cfg.ParsedParamsFolderSecretDetectionPaths)
	assert.True(t, cfg.ParamsFolderSecretDetectionEnabled)
	assert.Equal(t, []string{"org-a", "org-b"}, cfg.ParsedSecretScanningOrgWhitelist)

	assert.NotEmpty(t, issuesFor(t, map[string]string{"CORS_ALLOWED_ORIGINS": "https://a.example.com"}, "CORS_ALLOWED_ORIGINS"))
}

func TestLoad_DerivedModes(t *testing.T) {
	dev := mustLoad(t, map[string]string{
		"NODE_ENV":                                    "development",
		"ROTATION_DEVELOPMENT_MODE":                   "true",
		"ACME_DEVELOPMENT_MODE":                       "true",
		"OPENAPI_FULL_SPEC":                           "true",
		"AZURE_BLOB_STORAGE_DEVELOPMENT_ENDPOINT_URL": "http://127.0.0.1:10000/",
	})
	assert.True(t, dev.IsDevelopmentMode)
	assert.True(t, dev.IsRotationDevelopmentMode)
	assert.True(t, dev.IsAcmeDevelopmentMode)
	assert.True(t, dev.IsOpenAPIFullSpec)
	assert.Equal(t, "http://127.0.0.1:10000", dev.EffectiveAzureBlobStorageDevelopmentEndpointURL)

	prod := mustLoad(t, map[string]string{
		"ROTATION_DEVELOPMENT_MODE":                   "true",
		"ACME_DEVELOPMENT_MODE":                       "true",
		"OPENAPI_FULL_SPEC":                           "true",
		"AZURE_BLOB_STORAGE_DEVELOPMENT_ENDPOINT_URL": "http://127.0.0.1:10000/",
	})
	assert.False(t, prod.IsRotationDevelopmentMode)
	assert.False(t, prod.IsAcmeDevelopmentMode)
	assert.False(t, prod.IsOpenAPIFullSpec)
	assert.Empty(t, prod.EffectiveAzureBlobStorageDevelopmentEndpointURL)

	test := mustLoad(t, map[string]string{"NODE_ENV": "test"})
	assert.True(t, test.IsTestMode)
	assert.True(t, test.IsRotationDevelopmentMode)

	cloud := mustLoad(t, map[string]string{"LICENSE_SERVER_V2_SERVICE_KEY": "key", "HSM_LIB_PATH": "/lib.so", "HSM_PIN": "1234", "HSM_KEY_LABEL": "label"})
	assert.True(t, cloud.IsCloud)
	assert.True(t, cloud.IsHsmConfigured)
}

func TestLoad_StringLengthAndPatternRules(t *testing.T) {
	assert.Equal(t, []string{"String must contain at least 6 character(s)"},
		issuesFor(t, map[string]string{"INSTANCE_SETUP_TOKEN": "abc"}, "INSTANCE_SETUP_TOKEN"))
	assert.Equal(t, []string{"String must contain at most 32 character(s)"},
		issuesFor(t, map[string]string{"INSTANCE_SETUP_TOKEN": strings.Repeat("a", 33)}, "INSTANCE_SETUP_TOKEN"))
	assert.Equal(t, []string{"String must contain at least 32 character(s)"},
		issuesFor(t, map[string]string{"COOKIE_SECRET_SIGN_KEY": "short"}, "COOKIE_SECRET_SIGN_KEY"))
	assert.NotEmpty(t, issuesFor(t, map[string]string{"HONEY_TOKEN_MANAGED_WEBHOOK_SIGNING_KEY": "abc"}, "HONEY_TOKEN_MANAGED_WEBHOOK_SIGNING_KEY"))
	assert.Equal(t, []string{"HONEY_TOKEN_MANAGED_AWS_IAM_PATH must start and end with '/'"},
		issuesFor(t, map[string]string{"HONEY_TOKEN_MANAGED_AWS_IAM_PATH": "honey"}, "HONEY_TOKEN_MANAGED_AWS_IAM_PATH"))
	assert.Equal(t, []string{"Invalid url"},
		issuesFor(t, map[string]string{"AZURE_BLOB_STORAGE_DEVELOPMENT_ENDPOINT_URL": "not a url"}, "AZURE_BLOB_STORAGE_DEVELOPMENT_ENDPOINT_URL"))
	assert.Equal(t, []string{"Invalid date"},
		issuesFor(t, map[string]string{"LEGACY_IDENTITY_ACCESS_TOKEN_EXPIRATION_ENFORCED_AT": "soon"}, "LEGACY_IDENTITY_ACCESS_TOKEN_EXPIRATION_ENFORCED_AT"))

	cfg := mustLoad(t, map[string]string{
		"HONEY_TOKEN_MANAGED_WEBHOOK_SIGNING_KEY":             strings.Repeat("aB3", 21) + "f",
		"HONEY_TOKEN_MANAGED_AWS_IAM_PATH":                    "/team/honey/",
		"LEGACY_IDENTITY_ACCESS_TOKEN_EXPIRATION_ENFORCED_AT": "2027-01-01",
		"MAX_MACHINE_IDENTITY_TOKEN_AGE":                      "30d",
	})
	assert.Equal(t, "/team/honey/", cfg.HoneyTokenManagedAWSIAMPath)
	assert.Equal(t, time.Date(2027, time.January, 1, 0, 0, 0, 0, time.UTC), cfg.LegacyIdentityAccessTokenExpirationEnforcedAt)
	assert.Equal(t, 30*24*60*60, cfg.MaxMachineIdentityTokenAgeSeconds)
}

// Ported from backend/src/lib/config/mcp-server-url.test.ts.
func TestLoad_MCPServerURL(t *testing.T) {
	assert.Empty(t, mustLoad(t, nil).MCPServerURL)
	assert.Empty(t, mustLoad(t, map[string]string{"MCP_SERVER_URL": "  "}).MCPServerURL)
	assert.Equal(t, "https://mcp.example.com/mcp",
		mustLoad(t, map[string]string{"MCP_SERVER_URL": "https://mcp.example.com/mcp/"}).MCPServerURL)

	for _, rejected := range []string{
		"mcp.example.com/mcp",
		"ftp://mcp.example.com",
		"https://mcp.example.com/mcp?a=b",
		"https://mcp.example.com/mcp#a",
	} {
		assert.NotEmpty(t, issuesFor(t, map[string]string{"MCP_SERVER_URL": rejected}, "MCP_SERVER_URL"), rejected)
	}
}

// Ported from backend/src/lib/config/run-modes.test.ts.
func TestLoad_RunModes(t *testing.T) {
	everyMode := []RunMode{RunModeAPI, RunModeGeneralWorkers, RunModeSecretScanning}

	unset := mustLoad(t, nil)
	assert.Equal(t, everyMode, unset.RunModes)
	assert.True(t, unset.IsAPIRunModeEnabled && unset.IsGeneralWorkerRunModeEnabled && unset.IsSecretScanningRunModeEnabled)

	assert.Equal(t, everyMode, mustLoad(t, map[string]string{"INFISICAL_RUN_MODES": "   "}).RunModes)

	single := mustLoad(t, map[string]string{"INFISICAL_RUN_MODES": "api"})
	assert.Equal(t, []RunMode{RunModeAPI}, single.RunModes)
	assert.True(t, single.IsAPIRunModeEnabled)
	assert.False(t, single.IsGeneralWorkerRunModeEnabled)

	assert.Equal(t, []RunMode{RunModeGeneralWorkers, RunModeSecretScanning},
		mustLoad(t, map[string]string{"INFISICAL_RUN_MODES": " General-Workers , secret-scanning "}).RunModes)

	unknown := issuesFor(t, map[string]string{"INFISICAL_RUN_MODES": "api,workers"}, "INFISICAL_RUN_MODES")
	require.Len(t, unknown, 1)
	assert.Contains(t, unknown[0], "api, general-workers, secret-scanning")

	assert.Equal(t, []string{"INFISICAL_RUN_MODES must name at least one run mode"},
		issuesFor(t, map[string]string{"INFISICAL_RUN_MODES": ",,"}, "INFISICAL_RUN_MODES"))
}

// Ported from backend/src/lib/config/object-storage-env.test.ts.
func TestLoad_ObjectStorage(t *testing.T) {
	assert.Empty(t, mustLoad(t, nil).ObjectStorageS3Bucket)

	withKeys := mustLoad(t, map[string]string{
		"OBJECT_STORAGE_S3_BUCKET":            "infisical-logs",
		"OBJECT_STORAGE_S3_REGION":            "us-east-1",
		"OBJECT_STORAGE_S3_ACCESS_KEY_ID":     "AKIAEXAMPLE",
		"OBJECT_STORAGE_S3_SECRET_ACCESS_KEY": "secret",
		"OBJECT_STORAGE_S3_PREFIX":            "logs/agent-vault",
	})
	assert.Equal(t, "infisical-logs", withKeys.ObjectStorageS3Bucket)
	assert.Equal(t, "logs/agent-vault", withKeys.ObjectStorageS3Prefix)

	halfSet := []struct {
		env      map[string]string
		expected string
	}{
		{map[string]string{"OBJECT_STORAGE_S3_BUCKET": "infisical-logs"}, "OBJECT_STORAGE_S3_REGION must be set"},
		{map[string]string{"OBJECT_STORAGE_S3_REGION": "us-east-1"}, "OBJECT_STORAGE_S3_BUCKET must be set"},
		{map[string]string{
			"OBJECT_STORAGE_S3_BUCKET": "infisical-logs", "OBJECT_STORAGE_S3_REGION": "us-east-1",
			"OBJECT_STORAGE_S3_ACCESS_KEY_ID": "AKIAEXAMPLE",
		}, "OBJECT_STORAGE_S3_SECRET_ACCESS_KEY must be set"},
		{map[string]string{
			"OBJECT_STORAGE_S3_BUCKET": "infisical-logs", "OBJECT_STORAGE_S3_REGION": "us-east-1",
			"OBJECT_STORAGE_S3_SECRET_ACCESS_KEY": "secret",
		}, "OBJECT_STORAGE_S3_ACCESS_KEY_ID must be set"},
	}
	for _, tc := range halfSet {
		assert.Contains(t, allIssues(tc.env), tc.expected)
	}

	for _, region := range []string{"il-central-1", "ap-southeast-7", "us-gov-west-1"} {
		mustLoad(t, map[string]string{"OBJECT_STORAGE_S3_BUCKET": "infisical-logs", "OBJECT_STORAGE_S3_REGION": region})
	}

	refused := []map[string]string{
		{"OBJECT_STORAGE_S3_BUCKET": "infisical-logs", "OBJECT_STORAGE_S3_REGION": "US-EAST-1"},
		{"OBJECT_STORAGE_S3_BUCKET": "Not_A_Bucket", "OBJECT_STORAGE_S3_REGION": "us-east-1"},
		{"OBJECT_STORAGE_S3_BUCKET": "logs--x-s3", "OBJECT_STORAGE_S3_REGION": "us-east-1"},
		{"OBJECT_STORAGE_S3_BUCKET": "infisical-logs", "OBJECT_STORAGE_S3_REGION": "moon-1"},
		{"OBJECT_STORAGE_S3_BUCKET": "infisical-logs", "OBJECT_STORAGE_S3_REGION": "us-east-1", "OBJECT_STORAGE_S3_PREFIX": "/a"},
		{"OBJECT_STORAGE_S3_BUCKET": "infisical-logs", "OBJECT_STORAGE_S3_REGION": "us-east-1", "OBJECT_STORAGE_S3_PREFIX": "a/../b"},
	}
	for _, env := range refused {
		assert.NotEmpty(t, allIssues(env), env)
	}
}

// Ported from backend/src/lib/config/smtp-oauth-env.test.ts.
func TestLoad_SMTPOAuth(t *testing.T) {
	clientCredentials := func(overrides map[string]string) map[string]string {
		env := map[string]string{
			"SMTP_USERNAME":            "mailer@example.com",
			"SMTP_OAUTH_TOKEN_URL":     "https://login.microsoftonline.com/tenant-1/oauth2/v2.0/token",
			"SMTP_OAUTH_CLIENT_ID":     "client-1",
			"SMTP_OAUTH_CLIENT_SECRET": "s3cret",
			"SMTP_OAUTH_SCOPE":         "https://outlook.office365.com/.default",
		}
		for key, val := range overrides {
			env[key] = val
		}
		return env
	}

	passwordOnly := mustLoad(t, map[string]string{"SMTP_USERNAME": "mailer@example.com", "SMTP_PASSWORD": "pw"})
	assert.Nil(t, passwordOnly.SMTPOAuth())
	assert.Equal(t, SMTPAuthPassword, passwordOnly.SMTP().AuthType)

	complete := mustLoad(t, clientCredentials(nil))
	require.NotNil(t, complete.SMTPOAuth())
	assert.Equal(t, "client-1", complete.SMTPOAuth().ClientID)
	assert.Equal(t, SMTPAuthOAuth2, complete.SMTP().AuthType)
	assert.Empty(t, complete.SMTP().Password)

	mustLoad(t, clientCredentials(map[string]string{"SMTP_OAUTH_CLIENT_SECRET": "", "SMTP_OAUTH_REFRESH_TOKEN": "rt-1"}))

	broken := []struct {
		overrides map[string]string
		message   string
	}{
		{map[string]string{"SMTP_OAUTH_TOKEN_URL": ""}, "SMTP_OAUTH_TOKEN_URL must be set to use OAuth for SMTP."},
		{map[string]string{"SMTP_OAUTH_CLIENT_ID": ""}, "SMTP_OAUTH_CLIENT_ID must be set to use OAuth for SMTP."},
		{map[string]string{"SMTP_USERNAME": ""}, "SMTP_USERNAME must be set to use OAuth for SMTP."},
		{map[string]string{"SMTP_OAUTH_CLIENT_SECRET": ""}, "SMTP_OAUTH_CLIENT_SECRET must be set when SMTP_OAUTH_REFRESH_TOKEN is not, because the client credentials grant requires it."},
		{map[string]string{"SMTP_PASSWORD": "pw"}, "SMTP_PASSWORD must not be set together with the SMTP_OAUTH_* variables. Remove one."},
		{map[string]string{"SMTP_OAUTH_TOKEN_URL": "http://login.example.com/token"}, "Must be an https:// URL"},
	}
	for _, tc := range broken {
		assert.Contains(t, allIssues(clientCredentials(tc.overrides)), tc.message)
	}
}

func TestSMTP_FormatsTransportOptions(t *testing.T) {
	cfg := mustLoad(t, map[string]string{
		"SMTP_HOST":           "smtp.example.com",
		"SMTP_PORT":           "465",
		"SMTP_FROM_ADDRESS":   "no-reply@example.com",
		"SMTP_IGNORE_TLS":     "true",
		"SMTP_CUSTOM_CA_CERT": "LS0tLS1CRUdJTg==",
		"SMTP_USERNAME":       "mailer",
	})

	smtp := cfg.SMTP()

	assert.True(t, smtp.Secure)
	assert.Equal(t, `"Infisical" <no-reply@example.com>`, smtp.From)
	assert.False(t, smtp.RequireTLS, "ignoring TLS wins over requiring it")
	assert.Equal(t, "-----BEGIN", smtp.TLSCustomCA)
	assert.Equal(t, SMTPAuthNone, smtp.AuthType, "a username without a password is no auth")
}

// Ported from backend/src/lib/config/secret-scanning-timeouts.test.ts.
func TestLoad_SecretScanningTimeouts(t *testing.T) {
	const scanKey = "SECRET_SCANNING_SCAN_TIMEOUT"

	defaults := mustLoad(t, nil)
	assert.Equal(t, 10*time.Minute, defaults.SecretScanningCloneTimeout)
	assert.Equal(t, 10*time.Minute, defaults.SecretScanningScanTimeout)
	assert.Equal(t, 30*time.Minute, defaults.SecretScanningStuckScanTimeout)

	for value, expected := range map[string]time.Duration{
		"30s": 30 * time.Second, "90s": 90 * time.Second, "15m": 15 * time.Minute, "2h": 2 * time.Hour,
	} {
		assert.Equal(t, expected, mustLoad(t, map[string]string{scanKey: value}).SecretScanningScanTimeout, value)
	}

	assert.Equal(t, 10*time.Minute, mustLoad(t, map[string]string{scanKey: "   "}).SecretScanningScanTimeout)

	assert.Equal(t,
		[]string{`Invalid duration "banana" in SECRET_SCANNING_SCAN_TIMEOUT. Expected a positive duration string such as "30s", "10m" or "6h".`},
		issuesFor(t, map[string]string{scanKey: "banana"}, scanKey))
	assert.NotEmpty(t, issuesFor(t, map[string]string{scanKey: "0s"}, scanKey))

	assert.Equal(t, time.Minute,
		mustLoad(t, map[string]string{"SECRET_SCANNING_CLONE_TIMEOUT_MS": "60000"}).SecretScanningCloneTimeout)
	assert.Equal(t, 20*time.Second,
		mustLoad(t, map[string]string{"SECRET_SCANNING_SCAN_TIMEOUT_MS": "60000", scanKey: "20s"}).SecretScanningScanTimeout)
	assert.Equal(t, 10*time.Minute,
		mustLoad(t, map[string]string{"SECRET_SCANNING_SCAN_TIMEOUT_MS": "   "}).SecretScanningScanTimeout)
	assert.Equal(t,
		[]string{`Invalid value "nope" in SECRET_SCANNING_SCAN_TIMEOUT_MS. Expected a positive number of milliseconds.`},
		issuesFor(t, map[string]string{"SECRET_SCANNING_SCAN_TIMEOUT_MS": "nope"}, scanKey))

	assert.Equal(t, 40*time.Minute,
		mustLoad(t, map[string]string{"SECRET_SCANNING_CLONE_TIMEOUT": "10m", scanKey: "20m"}).SecretScanningStuckScanTimeout)
	assert.Equal(t, 80*time.Minute,
		mustLoad(t, map[string]string{"SECRET_SCANNING_SCAN_TIMEOUT_MS": "3600000"}).SecretScanningStuckScanTimeout)
}

func TestLoad_LegacyTimeoutDeprecationWarnings(t *testing.T) {
	warningsFor := func(overrides map[string]string) []string {
		_, warnings, err := LoadFromMap(minimalEnv(overrides))
		require.NoError(t, err)
		return warnings
	}

	assert.Empty(t, warningsFor(nil))
	assert.Equal(t,
		[]string{"Warning: The environment variable SECRET_SCANNING_SCAN_TIMEOUT_MS has been deprecated. Please use SECRET_SCANNING_SCAN_TIMEOUT instead."},
		warningsFor(map[string]string{"SECRET_SCANNING_SCAN_TIMEOUT_MS": "600000"}))
	assert.Len(t, warningsFor(map[string]string{
		"SECRET_SCANNING_SCAN_TIMEOUT_MS": "600000", "SECRET_SCANNING_CLONE_TIMEOUT_MS": "600000",
	}), 2)
	assert.Empty(t, warningsFor(map[string]string{"SECRET_SCANNING_CLONE_TIMEOUT_MS": "   "}))
	assert.Len(t, warningsFor(map[string]string{
		"SECRET_SCANNING_CLONE_TIMEOUT_MS": "600000", "SECRET_SCANNING_CLONE_TIMEOUT": "2h",
	}), 1)
}

func TestParseMs_ReadsTheUnitsOfTheMsPackage(t *testing.T) {
	cases := map[string]float64{
		"100":     100,
		"1s":      1000,
		"1.5h":    5_400_000,
		"2 days":  172_800_000,
		"1w":      604_800_000,
		"1y":      31_557_600_000,
		"10 MINS": 600_000,
		"-3m":     -180_000,
		".5s":     500,
		"5msecs":  5,
	}
	for input, expected := range cases {
		ms, ok := parseMs(input)
		assert.True(t, ok, input)
		assert.InDelta(t, expected, ms, 0.0001, input)
	}

	for _, input := range []string{"", "banana", "10 parsecs", "1mo", strings.Repeat("1", 101)} {
		_, ok := parseMs(input)
		assert.False(t, ok, input)
	}
}

func TestTelemetry_MirrorsTheLoadedVariables(t *testing.T) {
	cfg := mustLoad(t, map[string]string{
		"OTEL_TELEMETRY_COLLECTION_ENABLED": "true",
		"OTEL_EXPORT_TYPE":                  "otlp",
		"OTEL_EXPORT_OTLP_ENDPOINT":         "http://collector:4318",
		"INFISICAL_PLATFORM_VERSION":        "v1.2.3",
	})

	telemetry := cfg.Telemetry()

	assert.True(t, telemetry.UseOtel)
	assert.Equal(t, "otlp", telemetry.ExportType)
	assert.Equal(t, "http://collector:4318", telemetry.OTLPURL)
	assert.Equal(t, 30000, telemetry.OTLPPushInterval)
	assert.Equal(t, "v1.2.3", telemetry.TracerVersion)
	assert.Equal(t, "infisical-core", telemetry.TracerService)
}
