package config

import (
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"regexp"
	"slices"
	"strings"
	"time"
)

const (
	GitlabURL = "https://gitlab.com"

	// Everything a secret scan spends outside the clone and the scan itself: measuring the clone,
	// writing findings, notifications and audit logs, and queue/DB overhead.
	SecretScanningScanOverhead = 5 * time.Minute
	// Ceiling for the `git rev-list` pass that plans a full scan's commit batches.
	SecretScanningCommitEnumerationTimeout = 5 * time.Minute
	SecretScanningFixedScanHeadroom        = SecretScanningCommitEnumerationTimeout + SecretScanningScanOverhead
)

// SecretScanningScanBudget is the longest a healthy scan can go without recording progress. The
// stuck-scan threshold and the full-scan lease TTL both use it, so they cannot drift apart.
func SecretScanningScanBudget(cloneTimeout, scanTimeout time.Duration) time.Duration {
	return cloneTimeout + scanTimeout + SecretScanningFixedScanHeadroom
}

// DefaultClickhouseAuditLogInsertSettings trades durability for throughput: with
// wait_for_async_insert off an insert returns before ClickHouse writes it to disk, so the audit log
// queue does not pile up, and rows are lost if the ClickHouse server crashes first.
func DefaultClickhouseAuditLogInsertSettings() map[string]any {
	return map[string]any{
		"async_insert":           float64(1),
		"wait_for_async_insert":  float64(0),
		"date_time_input_format": "best_effort",
	}
}

var allRunModes = []RunMode{RunModeAPI, RunModeGeneralWorkers, RunModeSecretScanning}

// ValidationError holds every rejected environment variable.
type ValidationError struct {
	Issues []string
}

func (e *ValidationError) Error() string {
	return fmt.Sprintf("invalid environment variables:\n  - %s", strings.Join(e.Issues, "\n  - "))
}

// LoadConfig reads the process environment. Deprecation warnings go to stderr because the logger is
// built from this config.
func LoadConfig() (*Config, error) {
	cfg, warnings, err := Load(os.LookupEnv)
	for _, warning := range warnings {
		fmt.Fprintln(os.Stderr, warning)
	}
	return cfg, err
}

// LoadFromMap reads the configuration from env instead of the process environment.
func LoadFromMap(env map[string]string) (*Config, []string, error) {
	return Load(func(key string) (string, bool) {
		val, ok := env[key]
		return val, ok
	})
}

// Load parses and validates every variable of backend/src/lib/config/env.ts with the same names,
// defaults and coercions, and returns the deprecation warnings env.ts logs.
func Load(lookup func(key string) (string, bool)) (*Config, []string, error) {
	r := &reader{lookup: lookup}
	cfg := &Config{}

	loadServer(r, cfg)
	loadRedis(r, cfg)
	loadDatabase(r, cfg)
	loadClickhouse(r, cfg)
	loadSecretLimits(r, cfg)
	loadEncryptionAndAuth(r, cfg)
	loadDevelopmentFlags(r, cfg)
	loadSMTP(r, cfg)
	loadTelemetry(r, cfg)
	loadIntegrations(r, cfg)
	warnings := loadSecretScanning(r, cfg)
	loadObjectStorage(r, cfg)
	loadLicense(r, cfg)
	loadMisc(r, cfg)
	loadOutboundGuards(r, cfg)
	loadNotInEnvTS(r, cfg)

	checkCrossField(r, cfg)
	derive(cfg)

	if len(r.issues) > 0 {
		issues := make([]string, len(r.issues))
		for i, issue := range r.issues {
			issues[i] = issue.String()
		}
		return nil, warnings, &ValidationError{Issues: issues}
	}
	return cfg, warnings, nil
}

func loadServer(r *reader, cfg *Config) {
	cfg.InfisicalPlatformVersion = r.str("INFISICAL_PLATFORM_VERSION", "")
	cfg.KubernetesAutoFetchServiceAccountToken = r.strBool("KUBERNETES_AUTO_FETCH_SERVICE_ACCOUNT_TOKEN", false)
	cfg.Port = r.integer("PORT", 4000)
	cfg.Host = r.str("HOST", "localhost")
	cfg.NodeEnv = NodeEnv(r.enum("NODE_ENV", string(NodeEnvProduction),
		string(NodeEnvDevelopment), string(NodeEnvTest), string(NodeEnvProduction)))
	cfg.DisableSecretScanning = r.enumBool("DISABLE_SECRET_SCANNING")
	cfg.DisableUpdateCheck = r.strBool("DISABLE_UPDATE_CHECK", false)
	if _, exists := r.raw("BREACHED_PASSWORD_CHECK_ENABLED"); exists {
		enabled := r.strBool("BREACHED_PASSWORD_CHECK_ENABLED", false)
		cfg.BreachedPasswordCheckEnabled = &enabled
	}
	cfg.RunModes = loadRunModes(r)
	cfg.HTTPSEnabled = r.strBool("HTTPS_ENABLED", false)
	cfg.StandaloneMode = r.enum("STANDALONE_MODE", "", "true", "false") == "true"
	cfg.InfisicalCloud = r.strBool("INFISICAL_CLOUD", false)
	cfg.InfisicalDedicated = r.strBool("INFISICAL_DEDICATED", false)
	cfg.MaintenanceMode = r.strBool("MAINTENANCE_MODE", false)
	cfg.SiteURL = removeTrailingSlash(r.str("SITE_URL", ""))
	cfg.MCPServerURL = loadMCPServerURL(r)
	cfg.InitialOrganizationName = r.str("INITIAL_ORGANIZATION_NAME", "")
	cfg.InstanceSetupToken = r.str("INSTANCE_SETUP_TOKEN", "")
	if token := cfg.InstanceSetupToken; token != "" {
		if jsLength(token) < 6 {
			r.fail("INSTANCE_SETUP_TOKEN", "String must contain at least 6 character(s)")
		}
		if jsLength(token) > 32 {
			r.fail("INSTANCE_SETUP_TOKEN", "String must contain at most 32 character(s)")
		}
	}
	cfg.InfisicalPrimaryInstanceURL = r.str("INFISICAL_PRIMARY_INSTANCE_URL", "")
	cfg.TrustedProxyCIDRs = r.str("TRUSTED_PROXY_CIDRS", "")
	cfg.InternalRegion = r.str("INTERNAL_REGION", "")
	if cfg.InternalRegion != "" && cfg.InternalRegion != "us" && cfg.InternalRegion != "eu" {
		r.fail("INTERNAL_REGION", "Invalid enum value. Expected 'us' | 'eu', received '%s'", cfg.InternalRegion)
	}
	cfg.InternalInfraManagementEnabled = r.strBool("INTERNAL_INFRA_MANAGEMENT_ENABLED", false)
	cfg.TNSAdmin = r.str("TNS_ADMIN", "")
}

// loadRunModes treats a blank INFISICAL_RUN_MODES as every run mode, and refuses an unknown name
// rather than starting a process that silently does less than asked.
func loadRunModes(r *reader) []RunMode {
	const key = "INFISICAL_RUN_MODES"
	val, ok := r.trimmed(key)
	if !ok {
		return slices.Clone(allRunModes)
	}

	names := make([]string, len(allRunModes))
	for i, mode := range allRunModes {
		names[i] = string(mode)
	}

	var modes []RunMode
	hasUnknown := false
	for part := range strings.SplitSeq(val, ",") {
		name := strings.ToLower(strings.TrimSpace(part))
		if name == "" {
			continue
		}
		if !slices.Contains(names, name) {
			r.fail(key, "INFISICAL_RUN_MODES must be a comma-separated list of: %s", strings.Join(names, ", "))
			hasUnknown = true
			continue
		}
		modes = append(modes, RunMode(name))
	}
	if len(modes) == 0 && !hasUnknown {
		r.fail(key, "INFISICAL_RUN_MODES must name at least one run mode")
	}
	return modes
}

// loadMCPServerURL refuses a query or fragment because tokens are bound to the address byte for
// byte (RFC 8707).
func loadMCPServerURL(r *reader) string {
	const key = "MCP_SERVER_URL"
	val, ok := r.trimmed(key)
	if !ok {
		return ""
	}
	u, err := url.Parse(val)
	isHTTP := err == nil && (u.Scheme == "http" || u.Scheme == "https") && u.Host != ""
	if !isHTTP || u.RawQuery != "" || u.Fragment != "" {
		r.fail(key, "MCP_SERVER_URL must be an absolute http or https URL without a query or fragment, such as https://mcp.example.com/mcp")
		return ""
	}
	return removeTrailingSlash(val)
}

func loadRedis(r *reader, cfg *Config) {
	cfg.RedisURL = r.str("REDIS_URL", "")
	cfg.RedisUsername = r.str("REDIS_USERNAME", "")
	cfg.RedisPassword = r.str("REDIS_PASSWORD", "")
	cfg.RedisSentinelHosts = r.str("REDIS_SENTINEL_HOSTS", "")
	cfg.RedisSentinelMasterName = r.str("REDIS_SENTINEL_MASTER_NAME", "mymaster")
	cfg.RedisSentinelEnableTLS = r.strBool("REDIS_SENTINEL_ENABLE_TLS", false)
	cfg.RedisSentinelUsername = r.str("REDIS_SENTINEL_USERNAME", "")
	cfg.RedisSentinelPassword = r.str("REDIS_SENTINEL_PASSWORD", "")
	cfg.RedisClusterHosts = r.str("REDIS_CLUSTER_HOSTS", "")
	cfg.RedisReadReplicas = r.str("REDIS_READ_REPLICAS", "")
	cfg.RedisClusterEnableTLS = r.enumBool("REDIS_CLUSTER_ENABLE_TLS")
	cfg.RedisClusterAWSElastiCacheDNSLookupMode = r.enumBool("REDIS_CLUSTER_AWS_ELASTICACHE_DNS_LOOKUP_MODE")

	cfg.ParsedRedisSentinelHosts = parseHostPortList(r, "REDIS_SENTINEL_HOSTS", cfg.RedisSentinelHosts)
	cfg.ParsedRedisClusterHosts = parseHostPortList(r, "REDIS_CLUSTER_HOSTS", cfg.RedisClusterHosts)
	cfg.ParsedRedisReadReplicas = parseHostPortList(r, "REDIS_READ_REPLICAS", cfg.RedisReadReplicas)
}

// parseHostPortList reads a comma-separated "host:port" list. env.ts crashes on an entry without a
// port; here it is an issue that names the variable.
func parseHostPortList(r *reader, key, list string) []RedisHostPort {
	if list == "" {
		return nil
	}
	var hosts []RedisHostPort
	for entry := range strings.SplitSeq(list, ",") {
		host, port, hasPort := strings.Cut(strings.TrimSpace(entry), ":")
		port, _, _ = strings.Cut(port, ":")
		portNumber, isNumber := jsNumber(port)
		if !hasPort || strings.TrimSpace(port) == "" || !isNumber || portNumber != float64(int(portNumber)) {
			r.fail(key, "invalid host:port entry %q", entry)
			continue
		}
		hosts = append(hosts, RedisHostPort{Host: strings.TrimSpace(host), Port: int(portNumber)})
	}
	return hosts
}

func loadDatabase(r *reader, cfg *Config) {
	cfg.DBRootCert = r.str("DB_ROOT_CERT", "")
	cfg.DBHost = r.str("DB_HOST", "")
	cfg.DBPort = r.str("DB_PORT", "5432")
	cfg.DBUser = r.str("DB_USER", "")
	cfg.DBPassword = r.str("DB_PASSWORD", "")
	cfg.DBName = r.str("DB_NAME", "")

	cfg.DBConnectionURI = r.str("DB_CONNECTION_URI", "")
	if cfg.DBConnectionURI == "" {
		// env.ts builds the URI from DB_* whatever they hold and fails at the first query; refusing at
		// boot names the cause.
		if cfg.DBHost == "" || cfg.DBUser == "" || cfg.DBName == "" {
			r.fail("DB_CONNECTION_URI", "Required (or set DB_HOST, DB_USER and DB_NAME)")
		} else {
			rawPassword, _ := r.raw("DB_PASSWORD")
			cfg.DBConnectionURI = fmt.Sprintf("postgresql://%s:%s@%s:%s/%s",
				cfg.DBUser, rawPassword, cfg.DBHost, cfg.DBPort, cfg.DBName)
		}
	}

	cfg.DBReadReplicasRaw = r.str("DB_READ_REPLICAS", "")
	if cfg.DBReadReplicasRaw != "" {
		if err := json.Unmarshal([]byte(cfg.DBReadReplicasRaw), &cfg.DBReadReplicas); err != nil {
			r.fail("DB_READ_REPLICAS", "must be a JSON array of {DB_CONNECTION_URI, DB_ROOT_CERT}: %v", err)
		}
		for i := range cfg.DBReadReplicas {
			replica := &cfg.DBReadReplicas[i]
			replica.DBRootCert = strings.TrimSpace(replica.DBRootCert)
			if replica.DBConnectionURI == "" {
				r.fail("DB_READ_REPLICAS", "entry %d: DB_CONNECTION_URI is required", i)
			}
		}
	}

	cfg.DBPoolMin = r.intRange("DB_POOL_MIN", 0, 0, noMax)
	cfg.DBPoolMax = r.intRange("DB_POOL_MAX", 10, 1, noMax)
	cfg.DBReplicaPoolMin = r.intRange("DB_REPLICA_POOL_MIN", 0, 0, noMax)
	cfg.DBReplicaPoolMax = r.intRange("DB_REPLICA_POOL_MAX", 10, 1, noMax)
	cfg.AuditLogsDBPoolMin = r.intRange("AUDIT_LOGS_DB_POOL_MIN", 0, 0, noMax)
	cfg.AuditLogsDBPoolMax = r.intRange("AUDIT_LOGS_DB_POOL_MAX", 10, 1, noMax)

	cfg.AuditLogsDBConnectionURI = r.str("AUDIT_LOGS_DB_CONNECTION_URI", "")
	cfg.AuditLogsDBRootCert = r.str("AUDIT_LOGS_DB_ROOT_CERT", "")

	cfg.GenerateSanitizedSchema = r.strBool("GENERATE_SANITIZED_SCHEMA", false)
	cfg.FailOnSanitizedSchemaError = r.strBool("FAIL_ON_SANITIZED_SCHEMA_ERROR", false)
	cfg.SanitizedSchemaRole = r.str("SANITIZED_SCHEMA_ROLE", "")

	cfg.UsePGQueue = r.strBool("USE_PG_QUEUE", false)
	cfg.ShouldInitPGQueue = r.strBool("SHOULD_INIT_PG_QUEUE", false)
}

func loadClickhouse(r *reader, cfg *Config) {
	cfg.ClickhouseURL = r.str("CLICKHOUSE_URL", "")
	cfg.ClickhouseAuditLogEngine = r.str("CLICKHOUSE_AUDIT_LOG_ENGINE", "ReplacingMergeTree")
	cfg.ClickhouseAuditLogTableName = r.str("CLICKHOUSE_AUDIT_LOG_TABLE_NAME", "audit_logs")
	cfg.ClickhouseAuditLogEnabled = r.strBool("CLICKHOUSE_AUDIT_LOG_ENABLED", true)
	cfg.AuditLogStreamsEnabled = r.strBool("AUDIT_LOG_STREAMS_ENABLED", true)

	cfg.ClickhouseAuditLogInsertSettings = r.str("CLICKHOUSE_AUDIT_LOG_INSERT_SETTINGS", "")
	cfg.ParsedClickhouseAuditLogInsertSettings = DefaultClickhouseAuditLogInsertSettings()
	if cfg.ClickhouseAuditLogInsertSettings != "" {
		settings := map[string]any{}
		parseJSONVar(r, "CLICKHOUSE_AUDIT_LOG_INSERT_SETTINGS", cfg.ClickhouseAuditLogInsertSettings, &settings)
		cfg.ParsedClickhouseAuditLogInsertSettings = settings
	}
}

func parseJSONVar(r *reader, key, val string, dst any) {
	if err := json.Unmarshal([]byte(val), dst); err != nil {
		r.fail(key, "must be valid JSON: %v", err)
	}
}

func loadSecretLimits(r *reader, cfg *Config) {
	cfg.MaxLeaseLimit = r.integer("MAX_LEASE_LIMIT", 10000)

	cfg.SecretReadConcurrencyLimitMode = loadLimitMode(r, "SECRET_READ_CONCURRENCY_LIMIT_MODE")
	cfg.SecretReadHeapBaselineBytes = r.intRange("SECRET_READ_HEAP_BASELINE_BYTES", 536_870_912, 0, noMax)
	cfg.SecretReadHeapReserveBytes = r.intRange("SECRET_READ_HEAP_RESERVE_BYTES", 536_870_912, 0, noMax)
	cfg.SecretReadPeakBytesPerSecret = r.intRange("SECRET_READ_PEAK_BYTES_PER_SECRET", 16_384, 1, noMax)
	cfg.SecretReadDefaultSecretWeight = r.intRange("SECRET_READ_DEFAULT_SECRET_WEIGHT", 100, 1, noMax)
	cfg.SecretReadOrgBudgetMode = loadLimitMode(r, "SECRET_READ_ORG_BUDGET_MODE")
	cfg.SecretReadOrgBudget = r.intRange("SECRET_READ_ORG_BUDGET", 1000, 1, noMax)
	cfg.SecretReadOrgBudgetSecretsPerCredit = r.intRange("SECRET_READ_ORG_BUDGET_SECRETS_PER_CREDIT", 100, 1, noMax)
	cfg.SecretSizeLimitMode = loadLimitMode(r, "SECRET_SIZE_LIMIT_MODE")
	cfg.SecretValueMaxBytes = r.intRange("SECRET_VALUE_MAX_BYTES", 65_536, 1, noMax)
	cfg.SecretFolderMaxBytes = r.intRange("SECRET_FOLDER_MAX_BYTES", 1_048_576, 1, noMax)
	cfg.SecretReadLargeResponseBytes = r.intRange("SECRET_READ_LARGE_RESPONSE_BYTES", 33_554_432, 1, noMax)

	if _, ok := r.trimmed("MAX_SECRETS_PER_BATCH_REQUEST"); ok {
		limit := r.intRange("MAX_SECRETS_PER_BATCH_REQUEST", 1, 1, noMax)
		cfg.MaxSecretsPerBatchRequest = &limit
	}

	cfg.PITCheckpointWindow = r.str("PIT_CHECKPOINT_WINDOW", "100")
	cfg.PITTreeCheckpointWindow = r.str("PIT_TREE_CHECKPOINT_WINDOW", "200")
}

func loadLimitMode(r *reader, key string) LimitMode {
	return LimitMode(r.enum(key, string(LimitModeOff),
		string(LimitModeOff), string(LimitModeObserve), string(LimitModeEnforce)))
}

func loadEncryptionAndAuth(r *reader, cfg *Config) {
	cfg.envEncryptionKey = r.str("ENCRYPTION_KEY", "")
	cfg.envRootEncryptionKey = r.str("ROOT_ENCRYPTION_KEY", "")
	cfg.relabelEncryptionKey(false)
	cfg.KMSRootKeyRetentionDays = r.intRange("KMS_ROOT_KEY_RETENTION_DAYS", 7, 1, 90)

	// BCRYPT_SALT_ROUND is z.number() in env.ts, which no environment string satisfies.
	if _, exists := r.raw("BCRYPT_SALT_ROUND"); exists {
		r.fail("BCRYPT_SALT_ROUND", "Expected number, received string")
	}
	cfg.SaltRounds = r.integer("SALT_ROUNDS", 10)
	if cfg.SaltRounds == 0 {
		cfg.SaltRounds = 12
	}

	// JWT_AUTH_SECRET is the name older deployments still set.
	cfg.AuthSecret = r.strFallback("AUTH_SECRET", "JWT_AUTH_SECRET")
	if cfg.AuthSecret == "" {
		r.fail("AUTH_SECRET", "Required")
	}
	cfg.CookieSecretSignKey = r.str("COOKIE_SECRET_SIGN_KEY", "")
	if key := cfg.CookieSecretSignKey; key != "" && jsLength(key) < 32 {
		r.fail("COOKIE_SECRET_SIGN_KEY", "String must contain at least 32 character(s)")
	}
	cfg.JWTAuthLifetime = r.str("JWT_AUTH_LIFETIME", "10d")
	cfg.JWTSignupLifetime = r.str("JWT_SIGNUP_LIFETIME", "15m")
	cfg.JWTRefreshLifetime = r.str("JWT_REFRESH_LIFETIME", "90d")
	cfg.JWTInviteLifetime = r.str("JWT_INVITE_LIFETIME", "1d")
	cfg.JWTMfaLifetime = r.str("JWT_MFA_LIFETIME", "5m")
	cfg.JWTProviderAuthLifetime = r.str("JWT_PROVIDER_AUTH_LIFETIME", "15m")

	maxTokenAge := r.str("MAX_MACHINE_IDENTITY_TOKEN_AGE", "90d")
	if ms, ok := parseMs(maxTokenAge); ok {
		cfg.MaxMachineIdentityTokenAgeSeconds = msToSeconds(ms)
	} else {
		r.fail("MAX_MACHINE_IDENTITY_TOKEN_AGE", "Invalid date format string: %s", maxTokenAge)
	}

	cfg.LegacyIdentityAccessTokenExpirationEnforcedAt = time.Date(2026, time.May, 4, 0, 0, 0, 0, time.UTC)
	if val, ok := r.trimmed("LEGACY_IDENTITY_ACCESS_TOKEN_EXPIRATION_ENFORCED_AT"); ok {
		enforcedAt, err := parseDate(val)
		if err != nil {
			r.fail("LEGACY_IDENTITY_ACCESS_TOKEN_EXPIRATION_ENFORCED_AT", "Invalid date")
		} else {
			cfg.LegacyIdentityAccessTokenExpirationEnforcedAt = enforcedAt
		}
	}

	cfg.DefaultSAMLOrgSlug = r.strFallback("DEFAULT_SAML_ORG_SLUG", "NEXT_PUBLIC_SAML_ORG_SLUG")
	cfg.CaptchaSecret = r.str("CAPTCHA_SECRET", "")
	cfg.CaptchaSiteKey = r.str("CAPTCHA_SITE_KEY", "")
	cfg.SSLClientCertificateHeaderKey = r.str("SSL_CLIENT_CERTIFICATE_HEADER_KEY", "x-ssl-client-cert")
	cfg.IdentityTLSCertAuthClientCertificateHeaderKey = r.str(
		"IDENTITY_TLS_CERT_AUTH_CLIENT_CERTIFICATE_HEADER_KEY", "x-identity-tls-cert-auth-client-cert")
	cfg.IdentityTLSCertAuthClientCertificateChainHeaderKey = r.str(
		"IDENTITY_TLS_CERT_AUTH_CLIENT_CERTIFICATE_CHAIN_HEADER_KEY", "")

	cfg.HSMLibPath = r.str("HSM_LIB_PATH", "")
	cfg.HSMPin = r.str("HSM_PIN", "")
	cfg.HSMKeyLabel = r.str("HSM_KEY_LABEL", "")
	cfg.HSMSlot = r.integer("HSM_SLOT", 0)
}

// parseDate accepts the ISO 8601 forms JavaScript's Date parses; a form without an offset is UTC.
func parseDate(val string) (time.Time, error) {
	var firstErr error
	for _, layout := range []string{time.RFC3339Nano, "2006-01-02T15:04:05", "2006-01-02T15:04", "2006-01-02"} {
		parsed, err := time.Parse(layout, val)
		if err == nil {
			return parsed.UTC(), nil
		}
		if firstErr == nil {
			firstErr = err
		}
	}
	return time.Time{}, firstErr
}

func loadDevelopmentFlags(r *reader, cfg *Config) {
	cfg.RotationDevelopmentMode = r.strBool("ROTATION_DEVELOPMENT_MODE", false)
	cfg.DailyResourceCleanUpDevelopmentMode = r.strBool("DAILY_RESOURCE_CLEAN_UP_DEVELOPMENT_MODE", false)
	cfg.OpenAPIFullSpec = r.strBool("OPENAPI_FULL_SPEC", false)
	cfg.AllowCronJobTrigger = r.strBool("ALLOW_CRON_JOB_TRIGGER", false)
	cfg.ACMEDevelopmentMode = r.strBool("ACME_DEVELOPMENT_MODE", false)
	cfg.ACMESkipUpstreamValidation = r.strBool("ACME_SKIP_UPSTREAM_VALIDATION", false)
	cfg.ACMEDNSResolveResolverServersHostEnabled = r.strBool("ACME_DNS_RESOLVE_RESOLVER_SERVERS_HOST_ENABLED", false)
	cfg.DNSMadeEasySandboxEnabled = r.strBool("DNS_MADE_EASY_SANDBOX_ENABLED", false)

	cfg.AzureBlobStorageDevelopmentEndpointURL = r.str("AZURE_BLOB_STORAGE_DEVELOPMENT_ENDPOINT_URL", "")
	if endpoint := cfg.AzureBlobStorageDevelopmentEndpointURL; endpoint != "" && !isURL(endpoint) {
		r.fail("AZURE_BLOB_STORAGE_DEVELOPMENT_ENDPOINT_URL", "Invalid url")
	}

	cfg.ACMEDevelopmentHTTP01ChallengeHostOverrides = r.str("ACME_DEVELOPMENT_HTTP01_CHALLENGE_HOST_OVERRIDES", "")
	cfg.ParsedACMEDevelopmentHTTP01ChallengeHostOverrides = map[string]string{}
	if overrides := cfg.ACMEDevelopmentHTTP01ChallengeHostOverrides; overrides != "" {
		parseJSONVar(r, "ACME_DEVELOPMENT_HTTP01_CHALLENGE_HOST_OVERRIDES", overrides,
			&cfg.ParsedACMEDevelopmentHTTP01ChallengeHostOverrides)
	}

	cfg.ACMEDNSResolverServers = r.str("ACME_DNS_RESOLVER_SERVERS", "")
	cfg.ParsedACMEDNSResolverServers = []string{}
	if cfg.ACMEDNSResolverServers != "" {
		cfg.ParsedACMEDNSResolverServers = strings.Split(cfg.ACMEDNSResolverServers, ",")
	}
}

// isURL is Zod's .url(): anything the WHATWG URL parser accepts, which needs a scheme.
func isURL(val string) bool {
	u, err := url.Parse(val)
	return err == nil && u.Scheme != ""
}

func loadSMTP(r *reader, cfg *Config) {
	cfg.SMTPHost = r.str("SMTP_HOST", "")
	cfg.SMTPIgnoreTLS = r.strBool("SMTP_IGNORE_TLS", false)
	cfg.SMTPRequireTLS = r.strBool("SMTP_REQUIRE_TLS", true)
	cfg.SMTPTLSRejectUnauthorized = r.strBool("SMTP_TLS_REJECT_UNAUTHORIZED", true)
	cfg.SMTPPort = r.integer("SMTP_PORT", 587)
	cfg.SMTPUsername = r.str("SMTP_USERNAME", "")
	cfg.SMTPPassword = r.str("SMTP_PASSWORD", "")
	cfg.SMTPFromAddress = r.str("SMTP_FROM_ADDRESS", "")
	cfg.SMTPFromName = r.str("SMTP_FROM_NAME", "Infisical")
	cfg.SMTPHeloHost = r.str("SMTP_HELO_HOST", "")
	cfg.SMTPCustomCACert = r.str("SMTP_CUSTOM_CA_CERT", "")

	cfg.SMTPOAuthTokenURL = r.strMax("SMTP_OAUTH_TOKEN_URL", 2048)
	if tokenURL := cfg.SMTPOAuthTokenURL; tokenURL != "" {
		if !isURL(tokenURL) {
			r.fail("SMTP_OAUTH_TOKEN_URL", "Invalid url")
		}
		if !strings.HasPrefix(tokenURL, "https://") {
			r.fail("SMTP_OAUTH_TOKEN_URL", "Must be an https:// URL")
		}
	}
	cfg.SMTPOAuthClientID = r.strMax("SMTP_OAUTH_CLIENT_ID", 512)
	cfg.SMTPOAuthClientSecret = r.strMax("SMTP_OAUTH_CLIENT_SECRET", 4096)
	cfg.SMTPOAuthScope = r.strMax("SMTP_OAUTH_SCOPE", 2048)
	cfg.SMTPOAuthRefreshToken = r.strMax("SMTP_OAUTH_REFRESH_TOKEN", 8192)
}

func loadTelemetry(r *reader, cfg *Config) {
	cfg.TelemetryEnabled = r.strBool("TELEMETRY_ENABLED", true)
	cfg.PosthogHost = r.str("POSTHOG_HOST", "https://app.posthog.com")
	// TODO(port): env.ts defaults this to Infisical's public PostHog project key. The pre-commit secret
	// scan refuses that literal, so the default waits for a maintainer to allowlist it.
	cfg.PosthogProjectAPIKey = r.str("POSTHOG_PROJECT_API_KEY", "")
	cfg.LoopsAPIKey = r.str("LOOPS_API_KEY", "")
	cfg.HubspotPortalID = r.str("HUBSPOT_PORTAL_ID", "")
	cfg.HubspotSignupFormID = r.str("HUBSPOT_SIGNUP_FORM_ID", "")
	cfg.AnnouncementsEnabled = r.strBool("ANNOUNCEMENTS_ENABLED", true)
	cfg.ContentfulSpaceID = r.str("CONTENTFUL_SPACE_ID", "")
	cfg.ContentfulDeliveryToken = r.str("CONTENTFUL_DELIVERY_TOKEN", "")
	cfg.ContentfulEnvironment = r.str("CONTENTFUL_ENVIRONMENT", "master")
	cfg.GithubAPIToken = r.str("GITHUB_API_TOKEN", "")
	cfg.SecretsActivationOrgMaxAgeMonths = r.integer("SECRETS_ACTIVATION_ORG_MAX_AGE_MONTHS", 2)
	cfg.SecretsActivationOrgMaxMembers = r.integer("SECRETS_ACTIVATION_ORG_MAX_MEMBERS", 5)

	cfg.OTELTelemetryCollectionEnabled = r.strBool("OTEL_TELEMETRY_COLLECTION_ENABLED", false)
	cfg.OTELExportOTLPEndpoint = r.str("OTEL_EXPORT_OTLP_ENDPOINT", "")
	cfg.OTELOTLPPushInterval = r.integer("OTEL_OTLP_PUSH_INTERVAL", 30000)
	cfg.OTELCollectorBasicAuthUsername = r.str("OTEL_COLLECTOR_BASIC_AUTH_USERNAME", "")
	cfg.OTELCollectorBasicAuthPassword = r.str("OTEL_COLLECTOR_BASIC_AUTH_PASSWORD", "")
	cfg.OTELExportType = r.enum("OTEL_EXPORT_TYPE", "", "prometheus", "otlp")
	cfg.OTELDropHighCardinalityMeters = r.strBool("OTEL_DROP_HIGH_CARDINALITY_METERS", false)
	cfg.OTELDiagLogLevel = r.str("OTEL_DIAG_LOG_LEVEL", "")
	cfg.OTELHTTPInstrumentationEnabled = r.strBool("OTEL_HTTP_INSTRUMENTATION_ENABLED", true)

	cfg.ShouldUseDatadogTracer = r.strBool("SHOULD_USE_DATADOG_TRACER", false)
	cfg.DatadogProfilingEnabled = r.strBool("DATADOG_PROFILING_ENABLED", false)
	cfg.DatadogEnv = r.str("DATADOG_ENV", "prod")
	cfg.DatadogService = r.str("DATADOG_SERVICE", "infisical-core")
	cfg.DatadogHostname = r.str("DATADOG_HOSTNAME", "")

	cfg.PylonAPIKey = r.str("PYLON_API_KEY", "")
	cfg.IntercomID = r.str("INTERCOM_ID", "")
	cfg.CDNHost = r.str("CDN_HOST", "")
	cfg.DisableAuditLogGeneration = r.strBool("DISABLE_AUDIT_LOG_GENERATION", false)
}

func loadIntegrations(r *reader, cfg *Config) {
	cfg.ClientIDHeroku = r.str("CLIENT_ID_HEROKU", "")
	cfg.ClientSecretHeroku = r.str("CLIENT_SECRET_HEROKU", "")
	cfg.ClientIDVercel = r.str("CLIENT_ID_VERCEL", "")
	cfg.ClientSecretVercel = r.str("CLIENT_SECRET_VERCEL", "")
	cfg.ClientSlugVercel = r.str("CLIENT_SLUG_VERCEL", "")
	cfg.ClientIDNetlify = r.str("CLIENT_ID_NETLIFY", "")
	cfg.ClientSecretNetlify = r.str("CLIENT_SECRET_NETLIFY", "")
	cfg.ClientIDBitbucket = r.str("CLIENT_ID_BITBUCKET", "")
	cfg.ClientSecretBitbucket = r.str("CLIENT_SECRET_BITBUCKET", "")
	cfg.ClientIDGCPSecretManager = r.str("CLIENT_ID_GCP_SECRET_MANAGER", "")
	cfg.ClientSecretGCPSecretManager = r.str("CLIENT_SECRET_GCP_SECRET_MANAGER", "")
	cfg.ClientIDGithub = r.str("CLIENT_ID_GITHUB", "")
	cfg.ClientSecretGithub = r.str("CLIENT_SECRET_GITHUB", "")
	cfg.ClientIDGithubApp = r.str("CLIENT_ID_GITHUB_APP", "")
	cfg.ClientSecretGithubApp = r.str("CLIENT_SECRET_GITHUB_APP", "")
	cfg.ClientPrivateKeyGithubApp = r.str("CLIENT_PRIVATE_KEY_GITHUB_APP", "")
	cfg.ClientAppIDGithubApp = r.integer("CLIENT_APP_ID_GITHUB_APP", 0)
	cfg.ClientSlugGithubApp = r.str("CLIENT_SLUG_GITHUB_APP", "")
	cfg.ClientIDAzure = r.str("CLIENT_ID_AZURE", "")
	cfg.ClientSecretAzure = r.str("CLIENT_SECRET_AZURE", "")
	cfg.ClientIDAWSIntegration = r.str("CLIENT_ID_AWS_INTEGRATION", "")
	cfg.ClientSecretAWSIntegration = r.str("CLIENT_SECRET_AWS_INTEGRATION", "")
	cfg.ClientIDGitlab = r.str("CLIENT_ID_GITLAB", "")
	cfg.ClientSecretGitlab = r.str("CLIENT_SECRET_GITLAB", "")
	cfg.URLGitlabURL = r.str("URL_GITLAB_URL", GitlabURL)

	cfg.WorkflowSlackClientID = r.str("WORKFLOW_SLACK_CLIENT_ID", "")
	cfg.WorkflowSlackClientSecret = r.str("WORKFLOW_SLACK_CLIENT_SECRET", "")
	cfg.WorkflowSlackSigningSecret = r.str("WORKFLOW_SLACK_SIGNING_SECRET", "")
	cfg.EnableMSSQLSecretRotationEncrypt = r.strBool("ENABLE_MSSQL_SECRET_ROTATION_ENCRYPT", true)
}

// loadSecretScanning returns a warning for each deprecated *_TIMEOUT_MS variable that is set.
func loadSecretScanning(r *reader, cfg *Config) (warnings []string) {
	cfg.SecretScanningWebhookProxy = r.str("SECRET_SCANNING_WEBHOOK_PROXY", "")
	cfg.SecretScanningWebhookSecret = r.str("SECRET_SCANNING_WEBHOOK_SECRET", "")
	cfg.SecretScanningGitAppID = r.str("SECRET_SCANNING_GIT_APP_ID", "")
	cfg.SecretScanningPrivateKey = r.str("SECRET_SCANNING_PRIVATE_KEY", "")
	cfg.SecretScanningGitAppSlug = r.str("SECRET_SCANNING_GIT_APP_SLUG", "infisical-radar")
	cfg.SecretScanningOrgWhitelist = r.str("SECRET_SCANNING_ORG_WHITELIST", "")
	if cfg.SecretScanningOrgWhitelist != "" {
		cfg.ParsedSecretScanningOrgWhitelist = strings.Split(cfg.SecretScanningOrgWhitelist, ",")
	}

	var warning string
	cfg.SecretScanningScanTimeout, warning = loadTimeout(r, "SECRET_SCANNING_SCAN_TIMEOUT", "SECRET_SCANNING_SCAN_TIMEOUT_MS", "10m")
	if warning != "" {
		warnings = append(warnings, warning)
	}
	cfg.SecretScanningCloneTimeout, warning = loadTimeout(r, "SECRET_SCANNING_CLONE_TIMEOUT", "SECRET_SCANNING_CLONE_TIMEOUT_MS", "10m")
	if warning != "" {
		warnings = append(warnings, warning)
	}

	cfg.SecretScanningMemoryLimitMB = r.intRange("SECRET_SCANNING_MEMORY_LIMIT_MB", 2048, 0, noMax)
	cfg.SecretScanningCPUThreads = r.intRange("SECRET_SCANNING_CPU_THREADS", 1, 0, noMax)
	cfg.SecretScanningCommitBatchSize = r.intRange("SECRET_SCANNING_COMMIT_BATCH_SIZE", 5_000, 0, noMax)
	cfg.SecretScanningMaxRepoSizeMB = r.intRange("SECRET_SCANNING_MAX_REPO_SIZE_MB", 5120, 0, noMax)

	cfg.ParamsFolderSecretDetectionPaths = r.str("PARAMS_FOLDER_SECRET_DETECTION_PATHS", "")
	if paths := cfg.ParamsFolderSecretDetectionPaths; paths != "" {
		parseJSONVar(r, "PARAMS_FOLDER_SECRET_DETECTION_PATHS", paths, &cfg.ParsedParamsFolderSecretDetectionPaths)
	}
	cfg.ParamsFolderSecretDetectionEntropy = r.float("PARAMS_FOLDER_SECRET_DETECTION_ENTROPY", 3.7)
	return warnings
}

// loadTimeout reads a duration string such as "30s" or "10m". legacyMsKey is the deprecated
// spelling, a number of milliseconds, used only when key is unset.
func loadTimeout(r *reader, key, legacyMsKey, def string) (timeout time.Duration, warning string) {
	legacy, hasLegacy := r.trimmed(legacyMsKey)
	if hasLegacy {
		warning = fmt.Sprintf("Warning: The environment variable %s has been deprecated. Please use %s instead.", legacyMsKey, key)
	}

	val, isSet := r.trimmed(key)
	usesLegacy := !isSet && hasLegacy
	switch {
	case usesLegacy:
		val = legacy
	case !isSet:
		val = def
	}

	ms, ok := parseMs(val)
	if !ok || ms < 1 {
		if usesLegacy {
			r.fail(key, "Invalid value %q in %s. Expected a positive number of milliseconds.", val, legacyMsKey)
		} else {
			r.fail(key, `Invalid duration %q in %s. Expected a positive duration string such as "30s", "10m" or "6h".`, val, key)
		}
		return 0, warning
	}
	return time.Duration(ms * float64(time.Millisecond)), warning
}

var (
	s3BucketNamePattern = regexp.MustCompile(`^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$`)
	s3KeyPrefixPattern  = regexp.MustCompile(`^[A-Za-z0-9!\-_.'()/]*$`)
	awsRegionPattern    = regexp.MustCompile(`^[a-z]{2}(-gov)?-[a-z]+-\d+$`)
)

const s3BucketNameRule = "Must be 3 to 63 characters: lowercase letters, numbers, dots and hyphens, starting and ending with a letter or number"

// TODO(port): the bucket-name and key-prefix rules belong to the object storage unit
// (backend/src/services/object-storage/object-storage-path-fns.ts); share them once it lands.
func loadObjectStorage(r *reader, cfg *Config) {
	cfg.ObjectStorageS3Bucket = r.str("OBJECT_STORAGE_S3_BUCKET", "")
	if bucket := cfg.ObjectStorageS3Bucket; bucket != "" {
		if !s3BucketNamePattern.MatchString(bucket) {
			r.fail("OBJECT_STORAGE_S3_BUCKET", s3BucketNameRule)
		}
		if strings.HasSuffix(bucket, "--x-s3") {
			r.fail("OBJECT_STORAGE_S3_BUCKET", "Must be a general purpose bucket, not a directory bucket")
		}
	}

	cfg.ObjectStorageS3Prefix = r.str("OBJECT_STORAGE_S3_PREFIX", "")
	if prefix := cfg.ObjectStorageS3Prefix; prefix != "" {
		folders := strings.Split(prefix, "/")
		if jsLength(prefix) > 256 {
			r.fail("OBJECT_STORAGE_S3_PREFIX", "May be at most 256 characters")
		}
		if !s3KeyPrefixPattern.MatchString(prefix) {
			r.fail("OBJECT_STORAGE_S3_PREFIX", "May only contain letters, numbers and ! - _ . ' ( ) /")
		}
		if slices.Contains(folders, "") {
			r.fail("OBJECT_STORAGE_S3_PREFIX", "Must be folder names separated by single slashes, with no slash at the start or end, like 'logs/agent-vault'")
		}
		if slices.Contains(folders, ".") || slices.Contains(folders, "..") {
			r.fail("OBJECT_STORAGE_S3_PREFIX", "May not use '.' or '..' as a folder name")
		}
	}

	// Any region-shaped name, so regions newer than a hardcoded list work.
	cfg.ObjectStorageS3Region = r.str("OBJECT_STORAGE_S3_REGION", "")
	if region := cfg.ObjectStorageS3Region; region != "" && !awsRegionPattern.MatchString(region) {
		r.fail("OBJECT_STORAGE_S3_REGION", "Must be an AWS region, like us-east-1")
	}
	cfg.ObjectStorageS3AccessKeyID = r.strMax("OBJECT_STORAGE_S3_ACCESS_KEY_ID", 128)
	cfg.ObjectStorageS3SecretAccessKey = r.strMax("OBJECT_STORAGE_S3_SECRET_ACCESS_KEY", 256)
}

func loadLicense(r *reader, cfg *Config) {
	cfg.LicenseServerURL = r.str("LICENSE_SERVER_URL", "https://portal.infisical.com")
	cfg.LicenseKey = r.str("LICENSE_KEY", "")
	cfg.LicenseKeyOffline = r.str("LICENSE_KEY_OFFLINE", "")
	cfg.LicenseServerV2ServiceKey = r.str("LICENSE_SERVER_V2_SERVICE_KEY", "")
}

var (
	honeyTokenSigningKeyPattern = regexp.MustCompile(`^[a-fA-F0-9]{64}$`)
	honeyTokenIAMPathPattern    = regexp.MustCompile(`^/([\w+=,.@-]+/)*$`)
)

func loadMisc(r *reader, cfg *Config) {
	cfg.RelayAuthSecret = r.str("RELAY_AUTH_SECRET", "")

	cfg.DynamicSecretAWSAccessKeyID = r.strFallback("DYNAMIC_SECRET_AWS_ACCESS_KEY_ID", "INF_APP_CONNECTION_AWS_ACCESS_KEY_ID")
	cfg.DynamicSecretAWSSecretAccessKey = r.strFallback("DYNAMIC_SECRET_AWS_SECRET_ACCESS_KEY", "INF_APP_CONNECTION_AWS_SECRET_ACCESS_KEY")
	cfg.PAMAWSAccessKeyID = r.str("PAM_AWS_ACCESS_KEY_ID", "")
	cfg.PAMAWSSecretAccessKey = r.str("PAM_AWS_SECRET_ACCESS_KEY", "")

	cfg.HoneyTokenManagedWebhookSigningKey = r.str("HONEY_TOKEN_MANAGED_WEBHOOK_SIGNING_KEY", "")
	if key := cfg.HoneyTokenManagedWebhookSigningKey; key != "" && !honeyTokenSigningKeyPattern.MatchString(key) {
		r.fail("HONEY_TOKEN_MANAGED_WEBHOOK_SIGNING_KEY",
			"HONEY_TOKEN_MANAGED_WEBHOOK_SIGNING_KEY must be 64 hex characters (32 random bytes), e.g. from `openssl rand -hex 32`")
	}
	cfg.HoneyTokenManagedAWSRoleARN = r.str("HONEY_TOKEN_MANAGED_AWS_ROLE_ARN", "")
	// Falls back to the identity Infisical already uses to assume roles in other AWS accounts.
	cfg.HoneyTokenManagedAWSAccessKeyID = r.strFallback("HONEY_TOKEN_MANAGED_AWS_ACCESS_KEY_ID", "INF_APP_CONNECTION_AWS_ACCESS_KEY_ID")
	cfg.HoneyTokenManagedAWSSecretAccessKey = r.strFallback("HONEY_TOKEN_MANAGED_AWS_SECRET_ACCESS_KEY", "INF_APP_CONNECTION_AWS_SECRET_ACCESS_KEY")
	cfg.HoneyTokenManagedAWSIAMPath = r.str("HONEY_TOKEN_MANAGED_AWS_IAM_PATH", "/infisical-honey-tokens/")
	if !honeyTokenIAMPathPattern.MatchString(cfg.HoneyTokenManagedAWSIAMPath) {
		r.fail("HONEY_TOKEN_MANAGED_AWS_IAM_PATH", "HONEY_TOKEN_MANAGED_AWS_IAM_PATH must start and end with '/'")
	}

	cfg.AgentVaultManagedMCPGatewayEnabled = r.strBool("AGENT_VAULT_MANAGED_MCP_GATEWAY_ENABLED", true)

	cfg.CORSAllowedOrigins = r.str("CORS_ALLOWED_ORIGINS", "")
	if cfg.CORSAllowedOrigins != "" {
		parseJSONVar(r, "CORS_ALLOWED_ORIGINS", cfg.CORSAllowedOrigins, &cfg.ParsedCORSAllowedOrigins)
	}
	cfg.CORSAllowedHeaders = r.str("CORS_ALLOWED_HEADERS", "")
	if cfg.CORSAllowedHeaders != "" {
		parseJSONVar(r, "CORS_ALLOWED_HEADERS", cfg.CORSAllowedHeaders, &cfg.ParsedCORSAllowedHeaders)
	}
}

func loadOutboundGuards(r *reader, cfg *Config) {
	cfg.AllowInternalIPConnections = r.strBool("ALLOW_INTERNAL_IP_CONNECTIONS", false)
	cfg.DynamicSecretAllowInternalIP = r.strBool("DYNAMIC_SECRET_ALLOW_INTERNAL_IP", false)
	cfg.AuditLogStreamAllowInternalIP = r.strBool("AUDIT_LOG_STREAM_ALLOW_INTERNAL_IP", false)
	cfg.AlertWebhookAllowHTTP = r.strBool("ALERT_WEBHOOK_ALLOW_HTTP", false)
	cfg.AlertWebhookAllowInternalIP = r.strBool("ALERT_WEBHOOK_ALLOW_INTERNAL_IP", false)
	cfg.S3CompatibleStorageAllowInternalIP = r.strBool("S3_COMPATIBLE_STORAGE_ALLOW_INTERNAL_IP", false)
	cfg.ExternalKMSAllowInternalIP = r.strBool("EXTERNAL_KMS_ALLOW_INTERNAL_IP", false)
	// Forces requests through the SSRF-safe HTTP client to skip an ambient HTTP(S)_PROXY, which
	// could otherwise bypass the resolved-and-pinned target IP.
	cfg.SafeRequestForceDirectEgress = r.strBool("SAFE_REQUEST_FORCE_DIRECT_EGRESS", false)
}

// checkCrossField holds the rules that span variables: a half-set group stops the backend at
// startup, so a typo shows at deploy time rather than as uploads or emails that never arrive.
func checkCrossField(r *reader, cfg *Config) {
	if cfg.RedisURL == "" && cfg.RedisSentinelHosts == "" && cfg.RedisClusterHosts == "" {
		r.fail("", "Either REDIS_URL, REDIS_SENTINEL_HOSTS or REDIS_CLUSTER_HOSTS  must be defined.")
	}
	// env.ts leaves this to the first use of the key; failing at boot names the cause.
	if cfg.EncryptionKey == "" && cfg.RootEncryptionKey == "" {
		r.fail("", "Either ENCRYPTION_KEY or ROOT_ENCRYPTION_KEY is required")
	}

	checkObjectStorage(r, cfg)
	checkSMTPOAuth(r, cfg)

	pools := []struct {
		minKey, maxKey string
		minVal, maxVal int
	}{
		{"DB_POOL_MIN", "DB_POOL_MAX", cfg.DBPoolMin, cfg.DBPoolMax},
		{"DB_REPLICA_POOL_MIN", "DB_REPLICA_POOL_MAX", cfg.DBReplicaPoolMin, cfg.DBReplicaPoolMax},
		{"AUDIT_LOGS_DB_POOL_MIN", "AUDIT_LOGS_DB_POOL_MAX", cfg.AuditLogsDBPoolMin, cfg.AuditLogsDBPoolMax},
	}
	for _, pool := range pools {
		if pool.minVal > pool.maxVal {
			r.fail(pool.minKey, "%s (%d) must be less than or equal to %s (%d).", pool.minKey, pool.minVal, pool.maxKey, pool.maxVal)
		}
	}
}

func checkObjectStorage(r *reader, cfg *Config) {
	requireWith := func(presentKey, present, missingKey, missing string) {
		if present != "" && missing == "" {
			r.fail(missingKey, "%s must be set when %s is set.", missingKey, presentKey)
		}
	}
	requireWith("OBJECT_STORAGE_S3_BUCKET", cfg.ObjectStorageS3Bucket, "OBJECT_STORAGE_S3_REGION", cfg.ObjectStorageS3Region)
	requireWith("OBJECT_STORAGE_S3_REGION", cfg.ObjectStorageS3Region, "OBJECT_STORAGE_S3_BUCKET", cfg.ObjectStorageS3Bucket)
	requireWith("OBJECT_STORAGE_S3_ACCESS_KEY_ID", cfg.ObjectStorageS3AccessKeyID,
		"OBJECT_STORAGE_S3_SECRET_ACCESS_KEY", cfg.ObjectStorageS3SecretAccessKey)
	requireWith("OBJECT_STORAGE_S3_SECRET_ACCESS_KEY", cfg.ObjectStorageS3SecretAccessKey,
		"OBJECT_STORAGE_S3_ACCESS_KEY_ID", cfg.ObjectStorageS3AccessKeyID)
}

// checkSMTPOAuth applies once any SMTP_OAUTH_* variable is set, which switches SMTP from password
// auth to OAuth 2.0 (XOAUTH2).
func checkSMTPOAuth(r *reader, cfg *Config) {
	usesOAuth := cfg.SMTPOAuthTokenURL != "" || cfg.SMTPOAuthClientID != "" || cfg.SMTPOAuthClientSecret != "" ||
		cfg.SMTPOAuthScope != "" || cfg.SMTPOAuthRefreshToken != ""
	if !usesOAuth {
		return
	}

	required := []struct{ key, val string }{
		{"SMTP_OAUTH_TOKEN_URL", cfg.SMTPOAuthTokenURL},
		{"SMTP_OAUTH_CLIENT_ID", cfg.SMTPOAuthClientID},
		{"SMTP_USERNAME", cfg.SMTPUsername},
	}
	for _, v := range required {
		if v.val == "" {
			r.fail(v.key, "%s must be set to use OAuth for SMTP.", v.key)
		}
	}
	if cfg.SMTPOAuthRefreshToken == "" && cfg.SMTPOAuthClientSecret == "" {
		r.fail("SMTP_OAUTH_CLIENT_SECRET",
			"SMTP_OAUTH_CLIENT_SECRET must be set when SMTP_OAUTH_REFRESH_TOKEN is not, because the client credentials grant requires it.")
	}
	if cfg.SMTPPassword != "" {
		r.fail("SMTP_PASSWORD", "SMTP_PASSWORD must not be set together with the SMTP_OAUTH_* variables. Remove one.")
	}
}

func derive(cfg *Config) {
	isDevelopment := cfg.NodeEnv == NodeEnvDevelopment
	cfg.IsDevelopmentMode = isDevelopment
	cfg.IsTestMode = cfg.NodeEnv == NodeEnvTest
	cfg.IsProductionMode = cfg.NodeEnv == NodeEnvProduction
	cfg.IsRotationDevelopmentMode = (isDevelopment && cfg.RotationDevelopmentMode) || cfg.IsTestMode
	cfg.IsDailyResourceCleanUpDevelopmentMode = isDevelopment && cfg.DailyResourceCleanUpDevelopmentMode
	cfg.IsAcmeDevelopmentMode = isDevelopment && cfg.ACMEDevelopmentMode
	cfg.IsOpenAPIFullSpec = !cfg.IsProductionMode && cfg.OpenAPIFullSpec
	if !cfg.IsProductionMode {
		cfg.EffectiveAzureBlobStorageDevelopmentEndpointURL = removeTrailingSlash(cfg.AzureBlobStorageDevelopmentEndpointURL)
	}

	cfg.IsAPIRunModeEnabled = slices.Contains(cfg.RunModes, RunModeAPI)
	cfg.IsGeneralWorkerRunModeEnabled = slices.Contains(cfg.RunModes, RunModeGeneralWorkers)
	cfg.IsSecretScanningRunModeEnabled = slices.Contains(cfg.RunModes, RunModeSecretScanning)

	// Only cloud holds the License Server service key; self-hosted authenticates with a license key.
	cfg.IsCloud = cfg.LicenseServerV2ServiceKey != ""
	cfg.IsSmtpConfigured = cfg.SMTPHost != ""
	cfg.IsRedisConfigured = cfg.RedisURL != "" || cfg.RedisSentinelHosts != "" || cfg.RedisClusterHosts != ""
	cfg.IsRedisSentinelMode = cfg.RedisSentinelHosts != ""
	cfg.IsClickHouseConfigured = cfg.ClickhouseURL != ""
	cfg.IsSecondaryInstance = cfg.InfisicalPrimaryInstanceURL != ""
	cfg.IsHsmConfigured = cfg.HSMLibPath != "" && cfg.HSMPin != "" && cfg.HSMKeyLabel != ""
	cfg.IsSecretScanningConfigured = cfg.SecretScanningGitAppID != "" &&
		cfg.SecretScanningPrivateKey != "" &&
		cfg.SecretScanningWebhookSecret != ""
	cfg.ParamsFolderSecretDetectionEnabled = len(cfg.ParsedParamsFolderSecretDetectionPaths) > 0
	cfg.SecretScanningStuckScanTimeout = SecretScanningScanBudget(cfg.SecretScanningCloneTimeout, cfg.SecretScanningScanTimeout)

	deriveNotInEnvTS(cfg)
}

func removeTrailingSlash(s string) string {
	if s == "/" {
		return s
	}
	return strings.TrimSuffix(s, "/")
}
