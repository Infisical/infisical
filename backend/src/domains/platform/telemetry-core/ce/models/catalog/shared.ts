export type TTelemetryIdentityAuthMethod =
  | "token-auth"
  | "universal-auth"
  | "kubernetes-auth"
  | "gcp-auth"
  | "alicloud-auth"
  | "aws-auth"
  | "azure-auth"
  | "tls-cert-auth"
  | "oci-auth"
  | "oidc-auth"
  | "jwt-auth"
  | "ldap-auth"
  | "spiffe-auth";

export type TTelemetryProjectType =
  | "secret-manager"
  | "cert-manager"
  | "kms"
  | "secret-scanning"
  | "pam"
  | "agent-vault"
  | "infra-management";

export type TTelemetryFolderRole = "list" | "read" | "edit" | "manage" | "full-access";

export type TTelemetryAppConnection =
  | "github"
  | "github-radar"
  | "github-iac"
  | "aws"
  | "databricks"
  | "gcp"
  | "azure-key-vault"
  | "azure-app-configuration"
  | "azure-client-secrets"
  | "azure-devops"
  | "azure-adcs"
  | "adcs"
  | "azure-dns"
  | "humanitec"
  | "terraform-cloud"
  | "vercel"
  | "postgres"
  | "mssql"
  | "mysql"
  | "camunda"
  | "windmill"
  | "auth0"
  | "hashicorp-vault"
  | "ldap"
  | "teamcity"
  | "oci"
  | "oracledb"
  | "1password"
  | "heroku"
  | "render"
  | "flyio"
  | "trigger-dev"
  | "gitlab"
  | "cloudflare"
  | "dns-made-easy"
  | "ultradns"
  | "zabbix"
  | "railway"
  | "bitbucket"
  | "checkly"
  | "supabase"
  | "digital-ocean"
  | "netlify"
  | "okta"
  | "redis"
  | "mongodb"
  | "laravel-forge"
  | "chef"
  | "northflank"
  | "octopus-deploy"
  | "ssh"
  | "dbt"
  | "smb"
  | "winrm"
  | "open-router"
  | "openai"
  | "circleci"
  | "azure-entra-id"
  | "venafi"
  | "venafi-tpp"
  | "external-infisical"
  | "doppler"
  | "netscaler"
  | "palo-alto-networks"
  | "anthropic"
  | "ovh"
  | "devin"
  | "ona"
  | "digicert"
  | "travis-ci"
  | "salesforce"
  | "snowflake"
  | "datadog"
  | "f5-big-ip"
  | "godaddy"
  | "zerossl"
  | "convex"
  | "rundeck"
  | "portainer"
  | "hasura-cloud"
  | "qovery"
  | "cloud-66"
  | "litellm"
  | "fireworks"
  | "kemp-loadmaster"
  | "imperva"
  | "microsoft-intune"
  | "nutanix-prism-central"
  | "powerdns"
  | "spacelift"
  | "daytona"
  | "stripe"
  | "keeper"
  | "redfish"
  | "servicenow"
  | "s3-compatible"
  | "azure-blob-storage"
  | "jira"
  | "clickhouse"
  | "incident-io"
  | "sentinelone"
  | "linear"
  | "jenkins"
  | "coolify"
  | "buildkite"
  | "rfc2136"
  | "kubernetes";

export type TTelemetryEnforcementLevel = "hard" | "soft";

export type TTelemetryAgentVaultCredentialType = "bearer" | "basic" | "passthrough" | "oauth" | "ssh-key";

export type TTelemetryAgentVaultMemberType = "user" | "machineIdentity" | "group";

export type TTelemetryAgentVaultServiceType =
  | "http"
  | "mcp"
  | "postgres"
  | "mysql"
  | "ssh"
  | "redis"
  | "cockroachdb"
  | "clickhouse";

export type TTelemetryAgentVaultTrafficPolicy = "any-host" | "service-hosts" | "bundle-hosts";

export type TTelemetryPamSessionEndReason = "completed" | "expired";

export type TTelemetrySecretRotation =
  | "postgres-credentials"
  | "mssql-credentials"
  | "mysql-credentials"
  | "oracledb-credentials"
  | "auth0-client-secret"
  | "azure-client-secret"
  | "aws-iam-user-secret"
  | "ldap-password"
  | "okta-client-secret"
  | "redis-credentials"
  | "mongodb-credentials"
  | "databricks-service-principal-secret"
  | "unix-linux-local-account"
  | "dbt-service-token"
  | "windows-local-account"
  | "open-router-api-key"
  | "litellm-api-key"
  | "openai-service-account"
  | "hp-ilo-local-account"
  | "supabase-api-key"
  | "salesforce-oauth-credentials"
  | "datadog-application-key-secret"
  | "datadog-api-key"
  | "convex-access-key"
  | "fireworks-api-key"
  | "snowflake-user-key-pair"
  | "cloudflare-api-token"
  | "cloudflare-r2-access-key"
  | "stripe-api-key"
  | "gcp-service-account-key"
  | "clickhouse-credentials"
  | "gitlab-service-account-token"
  | "gitlab-group-access-token";

export type TTelemetrySecretScanningDataSource = "github" | "bitbucket" | "gitlab";

export type TTelemetrySecretScanningFindingStatus = "resolved" | "unresolved" | "false-positive" | "ignore";

export type TTelemetrySecretScanningScanType = "historical" | "realtime";

export type TTelemetrySecretSharingAccessType = "anyone" | "organization";

export type TTelemetryCertificateIssuanceOperation = "issue" | "sign" | "order" | "renew";

export type TTelemetryObjectStorageType = "default" | "external";

export type TTelemetryWebhookType = "general" | "slack" | "microsoft-teams";

export type TTelemetryResourceAuthMethod = "aws" | "gcp" | "kubernetes" | "token";

export type TTelemetryChannel =
  | "web"
  | "cli"
  | "k8-operator"
  | "terraform"
  | "other"
  | "InfisicalPythonSDK"
  | "InfisicalNodeSDK"
  | "remote-mcp"
  | "slack";

export type TTelemetryUserAuthMethod =
  | "email"
  | "google"
  | "github"
  | "gitlab"
  | "okta-saml"
  | "azure-saml"
  | "jumpcloud-saml"
  | "google-saml"
  | "keycloak-saml"
  | "auth0-saml"
  | "ldap"
  | "oidc";
