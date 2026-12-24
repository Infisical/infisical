export const secretRotationCategories = ["All", "Databases", "Identity & Auth", "Cloud Providers",  "Networking & DNS", "Data Analytics", "Monitoring", "SaaS", "AI & LLM"];

export const secretRotationBadges = (rotation) => [
  { label: rotation.rotationType, color: rotation.rotationType === "Dual-Phase" ? "green" : "orange" },
  { label: rotation.category },
];

export const secretRotations = [
  {
    name: "AWS IAM User",
    slug: "aws-iam-user",
    path: "/documentation/platform/secret-rotation/aws-iam-user-secret",
    description:
      "Learn how to automatically rotate AWS IAM user access keys.",
    category: "Cloud Providers",
    rotationType: "Dual-Phase",
  },
  {
    name: "Azure Client Secret",
    slug: "azure-client-secret",
    path: "/documentation/platform/secret-rotation/azure-client-secret",
    description: "Learn how to automatically rotate Azure client secrets.",
    category: "Cloud Providers",
    rotationType: "Dual-Phase",
  },
  {
    name: "GCP Service Account Key",
    slug: "gcp-service-account-key",
    path: "/documentation/platform/secret-rotation/gcp-service-account-key",
    description: "Learn how to automatically rotate GCP service account keys.",
    category: "Cloud Providers",
    rotationType: "Dual-Phase",
  },
  {
    name: "HCP Terraform Team Token",
    slug: "hcp-terraform-team-token",
    path: "/documentation/platform/secret-rotation/hcp-terraform-team-token",
    description: "Learn how to automatically rotate HCP Terraform team tokens.",
    category: "Cloud Providers",
    rotationType: "Dual-Phase",
  },
  {
    name: "GitLab Group Access Token",
    slug: "gitlab-group-access-token",
    path: "/documentation/platform/secret-rotation/gitlab-group-access-token",
    description: "Learn how to automatically rotate GitLab group access tokens.",
    category: "SaaS",
    rotationType: "Dual-Phase",
  },
  {
    name: "GitLab Service Account Token",
    slug: "gitlab-service-account-token",
    path: "/documentation/platform/secret-rotation/gitlab-service-account-token",
    description: "Learn how to automatically rotate GitLab service account tokens.",
    category: "SaaS",
    rotationType: "Dual-Phase",
  },
  {
    name: "Databricks Service Principal Secret",
    slug: "databricks-service-principal-secret",
    path: "/documentation/platform/secret-rotation/databricks-service-principal-secret",
    description:
      "Learn how to automatically rotate Databricks service principal OAuth secrets.",
    category: "Cloud Providers",
    rotationType: "Dual-Phase",
  },
  {
    name: "DBT Service Token",
    slug: "dbt-service-token",
    path: "/documentation/platform/secret-rotation/dbt-service-token",
    description: "Learn how to automatically rotate DBT service tokens.",
    category: "Data Analytics",
    rotationType: "Dual-Phase",
  },
  {
    name: "Cloudflare API Token",
    slug: "cloudflare-api-token",
    path: "/documentation/platform/secret-rotation/cloudflare-api-token",
    description:
      "Learn how to automatically rotate Cloudflare API tokens.",
    category: "Cloud Providers",
    rotationType: "Dual-Phase",
  },
  {
    name: "Cloudflare R2 Access Key",
    slug: "cloudflare-r2-access-key",
    path: "/documentation/platform/secret-rotation/cloudflare-r2-access-key",
    description:
      "Learn how to automatically rotate Cloudflare R2 access keys.",
    category: "Cloud Providers",
    rotationType: "Dual-Phase",
  },
  {
    name: "Convex Access Key",
    slug: "convex-access-key",
    path: "/documentation/platform/secret-rotation/convex-access-key",
    description:
      "Learn how to automatically rotate Convex access keys.",
    category: "Cloud Providers",
    rotationType: "Dual-Phase",
  },
  {
    name: "Auth0 Client Secret",
    slug: "auth0-client-secret",
    path: "/documentation/platform/secret-rotation/auth0-client-secret",
    description: "Learn how to automatically rotate Auth0 client secrets.",
    category: "Identity & Auth",
    rotationType: "Single-Phase",
  },
  {
    name: "Okta Client Secret",
    slug: "okta-client-secret",
    path: "/documentation/platform/secret-rotation/okta-client-secret",
    description: "Learn how to automatically rotate Okta client secrets.",
    category: "Identity & Auth",
    rotationType: "Dual-Phase",
  },
  {
    name: "LDAP Password",
    slug: "ldap-password",
    path: "/documentation/platform/secret-rotation/ldap-password",
    description: "Learn how to automatically rotate LDAP user passwords.",
    category: "Identity & Auth",
    rotationType: "Single-Phase",
  },
  {
    name: "HP iLO Local Account",
    slug: "hp-ilo-local-account",
    path: "/documentation/platform/secret-rotation/hp-ilo-local-account",
    description: "Learn how to automatically rotate HP iLO local account passwords.",
    category: "Networking & DNS",
    rotationType: "Single-Phase",
  },
  {
    name: "Unix/Linux Local Account",
    slug: "unix-linux-local-account",
    path: "/documentation/platform/secret-rotation/unix-linux-local-account",
    description: "Learn how to automatically rotate Unix/Linux local account passwords.",
    category: "Networking & DNS",
    rotationType: "Single-Phase",
  },
  {
    name: "MySQL",
    slug: "mysql-credentials",
    path: "/documentation/platform/secret-rotation/mysql-credentials",
    description:
      "Learn how to automatically rotate MySQL database credentials.",
    category: "Databases",
    rotationType: "Dual-Phase",
  },
  {
    name: "PostgreSQL",
    slug: "postgres-credentials",
    path: "/documentation/platform/secret-rotation/postgres-credentials",
    description:
      "Learn how to automatically rotate PostgreSQL database credentials.",
    category: "Databases",
    rotationType: "Dual-Phase",
  },
  {
    name: "Redis",
    slug: "redis-credentials",
    path: "/documentation/platform/secret-rotation/redis-credentials",
    description:
      "Learn how to automatically rotate Redis database credentials.",
    category: "Databases",
    rotationType: "Dual-Phase",
  },
  {
    name: "Microsoft SQL Server",
    slug: "mssql-credentials",
    path: "/documentation/platform/secret-rotation/mssql-credentials",
    description:
      "Learn how to automatically rotate Microsoft SQL Server credentials.",
    category: "Databases",
    rotationType: "Dual-Phase",
  },
  {
    name: "Oracle Database",
    slug: "oracledb-credentials",
    path: "/documentation/platform/secret-rotation/oracledb-credentials",
    description:
      "Learn how to automatically rotate Oracle Database credentials.",
    category: "Databases",
    rotationType: "Dual-Phase",
  },
  {
    name: "MongoDB Credentials",
    slug: "mongodb-credentials",
    path: "/documentation/platform/secret-rotation/mongodb-credentials",
    description: "Learn how to automatically rotate MongoDB credentials.",
    category: "Databases",
    rotationType: "Dual-Phase",
  },
  {
    name: "ClickHouse Credentials",
    slug: "clickhouse-credentials",
    path: "/documentation/platform/secret-rotation/clickhouse-credentials",
    description: "Learn how to automatically rotate the passwords of ClickHouse users.",
    category: "Databases",
    rotationType: "Dual-Phase",
  },
  {
    name: "Windows Local Account",
    slug: "windows-local-account",
    path: "/documentation/platform/secret-rotation/windows-local-account",
    description: "Learn how to automatically rotate Windows local account passwords.",
    category: "Networking & DNS",
    rotationType: "Single-Phase",
  },
  {
    name: "OpenRouter API Key",
    slug: "openrouter-api-key",
    path: "/documentation/platform/secret-rotation/openrouter-api-key",
    description:
      "Learn how to automatically rotate OpenRouter API keys.",
    category: "AI & LLM",
    rotationType: "Dual-Phase",
  },
  {
    name: "Fireworks API Key",
    slug: "fireworks-api-key",
    path: "/documentation/platform/secret-rotation/fireworks-api-key",
    description:
      "Learn how to automatically rotate Fireworks AI API keys.",
    category: "AI & LLM",
    rotationType: "Dual-Phase",
  },
  {
    name: "Supabase API Key",
    slug: "supabase-api-key",
    path: "/documentation/platform/secret-rotation/supabase-api-key",
    description:
      "Learn how to automatically rotate Supabase API keys.",
    category: "Cloud Providers",
    rotationType: "Dual-Phase",
  },
  {
    name: "Salesforce External Client App",
    slug: "salesforce-external-client-app",
    path: "/documentation/platform/secret-rotation/salesforce-oauth-credentials",
    description:
      "Learn how to automatically rotate Salesforce OAuth credentials.",
    category: "SaaS",
    rotationType: "Dual-Phase",
  },
  {
    name: "Datadog Application Key",
    slug: "datadog-application-key",
    path: "/documentation/platform/secret-rotation/datadog-application-key-secret",
    description:
      "Learn how to automatically rotate Datadog application keys.",
    category: "Monitoring",
    rotationType: "Dual-Phase",
  },
  {
    name: "Datadog API Key",
    slug: "datadog-api-key",
    path: "/documentation/platform/secret-rotation/datadog-api-key",
    description: "Learn how to automatically rotate Datadog API keys.",
    category: "Monitoring",
    rotationType: "Dual-Phase",
  },
  {
    name: "LiteLLM API Key",
    slug: "litellm-api-key",
    path: "/documentation/platform/secret-rotation/litellm-api-key",
    description: "Learn how to automatically rotate LiteLLM API keys.",
    category: "AI & LLM",
    rotationType: "Dual-Phase",
  },
  {
    name: "OpenAI API Key",
    slug: "openai-api-key",
    path: "/documentation/platform/secret-rotation/openai-service-account",
    description:
      "Learn how to automatically rotate OpenAI API keys.",
    category: "AI & LLM",
    rotationType: "Dual-Phase",
  },
  {
    name: "Stripe API Key",
    slug: "stripe-api-key",
    path: "/documentation/platform/secret-rotation/stripe-api-key",
    description:
      "Learn how to automatically rotate Stripe restricted API keys.",
    category: "SaaS",
    rotationType: "Dual-Phase",
  },
  {
    name: "Snowflake User Key Pair",
    slug: "snowflake-user-key-pair",
    path: "/documentation/platform/secret-rotation/snowflake-user-key-pair",
    description:
      "Learn how to automatically rotate Snowflake user key pairs.",
    category: "Databases",
    rotationType: "Dual-Phase",
  },
];
