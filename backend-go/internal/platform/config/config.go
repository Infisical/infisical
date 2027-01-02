package config

import (
	"fmt"
	"log/slog"
	"os"
	"strings"
	"time"
)

// DBReadReplica represents a single parsed DB read replica from DB_READ_REPLICAS JSON.
type DBReadReplica struct {
	DBConnectionURI string `json:"DB_CONNECTION_URI"`
	DBRootCert      string `json:"DB_ROOT_CERT,omitempty"`
}

// RedisHostPort represents a parsed host:port pair for Redis Sentinel/Cluster/Replica nodes.
type RedisHostPort struct {
	Host string
	Port int
}

type NodeEnv string

const (
	NodeEnvDevelopment NodeEnv = "development"
	NodeEnvTest        NodeEnv = "test"
	NodeEnvProduction  NodeEnv = "production"
)

// RunMode is one responsibility a process takes on (INFISICAL_RUN_MODES).
type RunMode string

const (
	RunModeAPI            RunMode = "api"
	RunModeGeneralWorkers RunMode = "general-workers"
	RunModeSecretScanning RunMode = "secret-scanning"
)

// LimitMode says how a resource limit is applied.
type LimitMode string

const (
	LimitModeOff     LimitMode = "off"
	LimitModeObserve LimitMode = "observe"
	LimitModeEnforce LimitMode = "enforce"
)

// SecretDetectionPath is one entry of PARAMS_FOLDER_SECRET_DETECTION_PATHS.
type SecretDetectionPath struct {
	SecretPath string `json:"secretPath"`
	ProjectID  string `json:"projectId"`
}

type Config struct {
	// Server
	InfisicalPlatformVersion               string
	KubernetesAutoFetchServiceAccountToken bool
	NodeEnv                                NodeEnv
	Port                                   int
	Host                                   string
	StandaloneMode                         bool
	InfisicalCloud                         bool
	MaintenanceMode                        bool
	DisableSecretScanning                  bool

	// Logging
	LogLevel string

	// Database
	DBConnectionURI          string
	DBRootCert               string
	DBHost                   string
	DBPort                   string
	DBUser                   string
	DBPassword               string
	DBName                   string
	DBReadReplicasRaw        string
	AuditLogsDBConnectionURI string
	AuditLogsDBRootCert      string

	// ClickHouse
	ClickhouseURL                    string
	ClickhouseAuditLogEngine         string
	ClickhouseAuditLogTableName      string
	ClickhouseAuditLogEnabled        bool
	ClickhouseAuditLogQueryEnabled   bool
	ClickhouseAuditLogInsertSettings string

	// Redis
	RedisURL                                string
	RedisUsername                           string
	RedisPassword                           string
	RedisSentinelHosts                      string
	RedisSentinelMasterName                 string
	RedisSentinelEnableTLS                  bool
	RedisSentinelUsername                   string
	RedisSentinelPassword                   string
	RedisClusterHosts                       string
	RedisClusterEnableTLS                   bool
	RedisClusterAWSElastiCacheDNSLookupMode bool
	RedisReadReplicas                       string

	// Encryption
	// EncryptionKey and RootEncryptionKey are relabelled (see relabelEncryptionKey); the env* fields keep
	// what the environment set.
	EncryptionKey        string
	RootEncryptionKey    string
	envEncryptionKey     string
	envRootEncryptionKey string
	FipsEnabled          bool

	// Auth
	AuthSecret              string
	CookieSecretSignKey     string
	JWTAuthLifetime         string
	JWTSignupLifetime       string
	JWTRefreshLifetime      string
	JWTInviteLifetime       string
	JWTMfaLifetime          string
	JWTProviderAuthLifetime string

	// Site
	SiteURL      string
	HTTPSEnabled bool

	// Telemetry
	TelemetryEnabled bool

	// PostHog
	PosthogHost          string
	PosthogProjectAPIKey string

	// OpenTelemetry
	OTELTelemetryCollectionEnabled bool
	OTELExportOTLPEndpoint         string
	OTELOTLPPushInterval           int
	OTELCollectorBasicAuthUsername string
	OTELCollectorBasicAuthPassword string
	OTELExportType                 string

	// SMTP
	SMTPHost                  string
	SMTPPort                  int
	SMTPUsername              string
	SMTPPassword              string
	SMTPFromAddress           string
	SMTPFromName              string
	SMTPIgnoreTLS             bool
	SMTPRequireTLS            bool
	SMTPTLSRejectUnauthorized bool
	SMTPCustomCACert          string

	// Crypto
	SaltRounds int

	// Queue
	QueueWorkersEnabled bool
	QueueWorkerProfile  string
	UsePGQueue          bool
	ShouldInitPGQueue   bool

	// SSO - Google
	ClientIDGoogleLogin     string
	ClientSecretGoogleLogin string

	// SSO - GitHub
	ClientIDGithubLogin     string
	ClientSecretGithubLogin string

	// SSO - GitLab
	ClientIDGitlabLogin     string
	ClientSecretGitlabLogin string
	ClientGitlabLoginURL    string
	DefaultSAMLOrgSlug      string

	// Integration - Heroku
	ClientIDHeroku     string
	ClientSecretHeroku string

	// Integration - Vercel
	ClientIDVercel     string
	ClientSecretVercel string
	ClientSlugVercel   string

	// Integration - Netlify
	ClientIDNetlify     string
	ClientSecretNetlify string

	// Integration - Bitbucket
	ClientIDBitbucket     string
	ClientSecretBitbucket string

	// Integration - GCP Secret Manager
	ClientIDGCPSecretManager     string
	ClientSecretGCPSecretManager string

	// Integration - GitHub OAuth
	ClientIDGithub     string
	ClientSecretGithub string

	// Integration - GitHub App
	ClientIDGithubApp         string
	ClientSecretGithubApp     string
	ClientPrivateKeyGithubApp string
	ClientAppIDGithubApp      int
	ClientSlugGithubApp       string

	// Integration - Azure
	ClientIDAzure     string
	ClientSecretAzure string

	// Integration - AWS
	ClientIDAWSIntegration     string
	ClientSecretAWSIntegration string

	// Integration - GitLab
	ClientIDGitlab     string
	ClientSecretGitlab string
	URLGitlabURL       string

	// Secret Scanning
	SecretScanningWebhookProxy  string
	SecretScanningWebhookSecret string
	SecretScanningGitAppID      string
	SecretScanningPrivateKey    string
	SecretScanningOrgWhitelist  string
	SecretScanningGitAppSlug    string

	// Cross-project secret sharing
	CrossProjectSecretSharing string

	// License
	LicenseServerURL  string
	LicenseServerKey  string
	LicenseKey        string
	LicenseKeyOffline string

	// Captcha
	CaptchaSecret  string
	CaptchaSiteKey string

	// Misc
	InitialOrganizationName   string
	MaxLeaseLimit             int
	IntercomID                string
	CDNHost                   string
	LoopsAPIKey               string
	GithubAPIToken            string
	PylonAPIKey               string
	DisableAuditLogGeneration bool
	DisableAuditLogStorage    bool
	GenerateSanitizedSchema   bool
	SanitizedSchemaRole       string

	// TLS / Certificates
	SSLClientCertificateHeaderKey                 string
	IdentityTLSCertAuthClientCertificateHeaderKey string

	// Slack
	WorkflowSlackClientID     string
	WorkflowSlackClientSecret string

	// MSSQL
	EnableMSSQLSecretRotationEncrypt bool

	// Secret Detection
	ParamsFolderSecretDetectionPaths   string
	ParamsFolderSecretDetectionEntropy float64

	// Secondary Instance
	InfisicalPrimaryInstanceURL string

	// HSM
	HSMLibPath  string
	HSMPin      string
	HSMKeyLabel string
	HSMSlot     int

	// Gateway
	GatewayInfisicalStaticIPAddress string
	GatewayRelayAddress             string
	GatewayRelayRealm               string
	GatewayRelayAuthSecret          string
	RelayAuthSecret                 string

	// Dynamic Secrets
	DynamicSecretAllowInternalIP    bool
	DynamicSecretAWSAccessKeyID     string
	DynamicSecretAWSSecretAccessKey string

	// PAM AWS
	PAMAWSAccessKeyID     string
	PAMAWSSecretAccessKey string

	// App Connections
	AllowInternalIPConnections bool

	// App Connection - AWS
	InfAppConnectionAWSAccessKeyID     string
	InfAppConnectionAWSSecretAccessKey string

	// App Connection - GitHub OAuth
	InfAppConnectionGithubOAuthClientID     string
	InfAppConnectionGithubOAuthClientSecret string

	// App Connection - GitHub App
	InfAppConnectionGithubAppClientID     string
	InfAppConnectionGithubAppClientSecret string
	InfAppConnectionGithubAppPrivateKey   string
	InfAppConnectionGithubAppSlug         string
	InfAppConnectionGithubAppID           string

	// App Connection - GitHub Radar App
	InfAppConnectionGithubRadarAppClientID      string
	InfAppConnectionGithubRadarAppClientSecret  string
	InfAppConnectionGithubRadarAppPrivateKey    string
	InfAppConnectionGithubRadarAppSlug          string
	InfAppConnectionGithubRadarAppID            string
	InfAppConnectionGithubRadarAppWebhookSecret string

	// App Connection - GitLab OAuth
	InfAppConnectionGitlabOAuthClientID     string
	InfAppConnectionGitlabOAuthClientSecret string

	// App Connection - GCP
	InfAppConnectionGCPServiceAccountCredential string

	// App Connection - Azure (Legacy)
	InfAppConnectionAzureClientID     string
	InfAppConnectionAzureClientSecret string

	// App Connection - Azure App Configuration
	InfAppConnectionAzureAppConfigurationClientID     string
	InfAppConnectionAzureAppConfigurationClientSecret string

	// App Connection - Azure Key Vault
	InfAppConnectionAzureKeyVaultClientID     string
	InfAppConnectionAzureKeyVaultClientSecret string

	// App Connection - Azure Client Secrets
	InfAppConnectionAzureClientSecretsClientID     string
	InfAppConnectionAzureClientSecretsClientSecret string

	// App Connection - Azure DevOps
	InfAppConnectionAzureDevOpsClientID     string
	InfAppConnectionAzureDevOpsClientSecret string

	// App Connection - Heroku
	InfAppConnectionHerokuOAuthClientID     string
	InfAppConnectionHerokuOAuthClientSecret string

	// Datadog
	ShouldUseDatadogTracer  bool
	DatadogProfilingEnabled bool
	DatadogEnv              string
	DatadogService          string
	DatadogHostname         string

	// PIT (Point-in-Time)
	PITCheckpointWindow     string
	PITTreeCheckpointWindow string

	// CORS
	CORSAllowedOrigins string
	CORSAllowedHeaders string

	// OracleDB
	TNSAdmin string

	// Internal
	InternalRegion string

	// Development flags
	RotationDevelopmentMode                     bool
	DailyResourceCleanUpDevelopmentMode         bool
	BDDNockAPIEnabled                           bool
	ACMEDevelopmentMode                         bool
	ACMESkipUpstreamValidation                  bool
	ACMEDevelopmentHTTP01ChallengeHostOverrides string
	ACMEDNSResolverServers                      string
	ACMEDNSResolveResolverServersHostEnabled    bool
	DNSMadeEasySandboxEnabled                   bool

	// Env vars ported from backend/src/lib/config/env.ts that the earlier Go code did not read.
	DisableUpdateCheck                 bool
	BreachedPasswordCheckEnabled       *bool // nil when unset: on for Cloud and Dedicated, off for self-hosted
	AuditLogStreamsEnabled             bool
	AgentVaultManagedMCPGatewayEnabled bool
	FailOnSanitizedSchemaError         bool
	InstanceSetupToken                 string
	KMSRootKeyRetentionDays            int
	RunModes                           []RunMode
	OpenAPIFullSpec                    bool
	AllowCronJobTrigger                bool
	InfisicalDedicated                 bool
	MCPServerURL                       string
	InternalInfraManagementEnabled     bool
	TrustedProxyCIDRs                  string
	SafeRequestForceDirectEgress       bool
	LicenseServerV2ServiceKey          string

	// Secret read and size limits
	SecretReadConcurrencyLimitMode      LimitMode
	SecretReadHeapBaselineBytes         int
	SecretReadHeapReserveBytes          int
	SecretReadPeakBytesPerSecret        int
	SecretReadDefaultSecretWeight       int
	SecretReadOrgBudgetMode             LimitMode
	SecretReadOrgBudget                 int
	SecretReadOrgBudgetSecretsPerCredit int
	SecretSizeLimitMode                 LimitMode
	SecretValueMaxBytes                 int
	SecretFolderMaxBytes                int
	SecretReadLargeResponseBytes        int
	MaxSecretsPerBatchRequest           *int // nil when unset: no limit

	// Database pools
	DBPoolMin          int
	DBPoolMax          int
	DBReplicaPoolMin   int
	DBReplicaPoolMax   int
	AuditLogsDBPoolMin int
	AuditLogsDBPoolMax int

	// SMTP
	SMTPHeloHost          string
	SMTPOAuthTokenURL     string
	SMTPOAuthClientID     string
	SMTPOAuthClientSecret string
	SMTPOAuthScope        string
	SMTPOAuthRefreshToken string

	// Signup capture and announcements
	HubspotPortalID                  string
	HubspotSignupFormID              string
	AnnouncementsEnabled             bool
	ContentfulSpaceID                string
	ContentfulDeliveryToken          string
	ContentfulEnvironment            string
	SecretsActivationOrgMaxAgeMonths int
	SecretsActivationOrgMaxMembers   int

	// Identity tokens
	MaxMachineIdentityTokenAgeSeconds                  int
	LegacyIdentityAccessTokenExpirationEnforcedAt      time.Time
	IdentityTLSCertAuthClientCertificateChainHeaderKey string

	// Secret scanning limits
	SecretScanningScanTimeout     time.Duration
	SecretScanningCloneTimeout    time.Duration
	SecretScanningMemoryLimitMB   int
	SecretScanningCPUThreads      int
	SecretScanningCommitBatchSize int
	SecretScanningMaxRepoSizeMB   int

	// Instance default object storage
	ObjectStorageS3Bucket                  string
	ObjectStorageS3Prefix                  string
	ObjectStorageS3Region                  string
	ObjectStorageS3AccessKeyID             string
	ObjectStorageS3SecretAccessKey         string
	AzureBlobStorageDevelopmentEndpointURL string

	// OpenTelemetry
	OTELDropHighCardinalityMeters  bool
	OTELDiagLogLevel               string
	OTELHTTPInstrumentationEnabled bool

	WorkflowSlackSigningSecret string

	// Outbound request guards
	AuditLogStreamAllowInternalIP      bool
	AlertWebhookAllowHTTP              bool
	AlertWebhookAllowInternalIP        bool
	S3CompatibleStorageAllowInternalIP bool
	ExternalKMSAllowInternalIP         bool

	// Infisical-managed honey tokens
	HoneyTokenManagedWebhookSigningKey  string
	HoneyTokenManagedAWSRoleARN         string
	HoneyTokenManagedAWSAccessKeyID     string
	HoneyTokenManagedAWSSecretAccessKey string
	HoneyTokenManagedAWSIAMPath         string

	// Derived (not from env)
	IsCloud                               bool
	IsSmtpConfigured                      bool
	IsRedisConfigured                     bool
	IsClickHouseConfigured                bool
	IsDevelopmentMode                     bool
	IsTestMode                            bool
	IsProductionMode                      bool
	IsRedisSentinelMode                   bool
	IsSecondaryInstance                   bool
	IsHsmConfigured                       bool
	IsSecretScanningConfigured            bool
	IsSecretScanningV2Configured          bool
	DBReadReplicas                        []DBReadReplica
	ParsedRedisSentinelHosts              []RedisHostPort
	ParsedRedisClusterHosts               []RedisHostPort
	ParsedRedisReadReplicas               []RedisHostPort
	IsRotationDevelopmentMode             bool
	IsDailyResourceCleanUpDevelopmentMode bool
	IsAcmeDevelopmentMode                 bool
	IsOpenAPIFullSpec                     bool
	IsAPIRunModeEnabled                   bool
	IsGeneralWorkerRunModeEnabled         bool
	IsSecretScanningRunModeEnabled        bool
	ParamsFolderSecretDetectionEnabled    bool
	SecretScanningStuckScanTimeout        time.Duration
	// Set only outside production, without a trailing slash.
	EffectiveAzureBlobStorageDevelopmentEndpointURL string

	// The raw string fields above keep the env value; these hold what env.ts parses it into.
	ParsedClickhouseAuditLogInsertSettings            map[string]any
	ParsedCORSAllowedOrigins                          []string
	ParsedCORSAllowedHeaders                          []string
	ParsedACMEDevelopmentHTTP01ChallengeHostOverrides map[string]string
	ParsedACMEDNSResolverServers                      []string
	ParsedSecretScanningOrgWhitelist                  []string
	ParsedParamsFolderSecretDetectionPaths            []SecretDetectionPath
}

func (c *Config) Addr() string {
	return fmt.Sprintf("%s:%d", c.Host, c.Port)
}

func GetConfiguredSlogLevel() slog.Level {
	switch strings.ToLower(os.Getenv("LOG_LEVEL")) {
	case "debug":
		return slog.LevelDebug
	case "warn":
		return slog.LevelWarn
	case "error":
		return slog.LevelError
	default:
		return slog.LevelInfo
	}
}
