import { TDbClient } from "@app/db";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import type { TDomainCron, TDomainQueue } from "@app/domains/lib/jobs";
import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import type { TDomainMailer } from "@app/domains/lib/mail";
import { TransactionRunner } from "@app/domains/lib/transactions";
import type { TInAppNotificationService } from "@app/domains/platform/in-app-notifications/ce/module";
import type { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import type { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import type { TLicenseService } from "@app/domains/platform/license/ce/module";
import type { TUniversalAuthService } from "@app/domains/platform/machine-identities/ce/module";
import type { TOrgPermissionService } from "@app/domains/platform/organizations/ce/module";
import type { TProjectPermissionService, TProjectsService } from "@app/domains/platform/projects/ce/module";
import type { TUserService } from "@app/domains/platform/user-accounts/ce/module";
import { CronJobName } from "@app/lib/cron/cron-job";
import { logger } from "@app/lib/logger";

import { ConnectionProviderRegistry } from "./clients/connection-provider-registry";
import { CREDENTIAL_ROTATION_PROVIDERS } from "./clients/credential-rotation/credential-rotation-providers";
import { GitHubManifestStateSigner } from "./clients/github-manifest-state/signer";
import { buildProviderLookups, TProviderLookups } from "./clients/provider-lookups";
import { AppConnectionStore } from "./data-access/app-connection-store";
import { AppConnectionsInstanceCountStore } from "./data-access/app-connections-instance-count-store";
import { ConnectionJobSlotCache } from "./data-access/connection-job-slot-cache";
import { ConnectionUsageStore } from "./data-access/connection-usage-store";
import { CredentialRotationStore } from "./data-access/credential-rotation-store";
import { GitHubAppStore } from "./data-access/github-app-store";
import { GitHubManifestClaimCache } from "./data-access/github-manifest-claim-cache";
import { AppConnectionsService, TAppConnectionsService } from "./services/app-connections/service";
import { ConnectionAccessService, TConnectionAccessService } from "./services/connection-access/service";
import { CredentialRotationQueues, CredentialRotationService } from "./services/credential-rotation/service";
import {
  TAppConnectionsDependents,
  TAppConnectionsLegacyPorts,
  TAppConnectionsStores,
  TGatewayServices
} from "./services/dependencies";
import { GitHubAppCredentialsService, TGitHubAppCredentialsService } from "./services/github-app-credentials/service";
import { GitHubAppsService, TGitHubAppsService } from "./services/github-apps/service";
import { AppConnectionsDependents } from "./services/helpers/app-connections-dependents";
import { ConnectionPermissions } from "./services/helpers/connection-permissions";
import { LegacyPorts } from "./services/helpers/legacy-ports";
import {
  AppConnectionsInstanceCountService,
  TAppConnectionsInstanceCountService
} from "./services/instance-count/service";
import {
  ScheduledRotationService,
  TAppConnectionCredentialRotationSendNotificationJobPayload
} from "./services/scheduled-rotation/service";

export * from "./models/app-connection-enums";
export * from "./models/credential-rotation/app-connection-credential-rotation-enums";
export * from "./models/providers/1password/1password-connection-enums";
export * from "./models/providers/adcs/adcs-connection-enums";
export * from "./models/providers/anthropic/anthropic-connection-enums";
export * from "./models/providers/auth0/auth0-connection-enums";
export * from "./models/providers/aws/aws-connection-enums";
export * from "./models/providers/azure-adcs/azure-adcs-connection-enums";
export * from "./models/providers/azure-app-configuration/azure-app-configuration-connection-enums";
export * from "./models/providers/azure-blob-storage/azure-blob-storage-connection-enums";
export * from "./models/providers/azure-client-secrets/azure-client-secrets-connection-enums";
export * from "./models/providers/azure-devops/azure-devops-enums";
export * from "./models/providers/azure-dns/azure-dns-connection-enums";
export * from "./models/providers/azure-entra-id/azure-entra-id-connection-enums";
export * from "./models/providers/azure-key-vault/azure-key-vault-connection-enums";
export * from "./models/providers/bitbucket/bitbucket-connection-enums";
export * from "./models/providers/buildkite/buildkite-connection-enums";
export * from "./models/providers/camunda/camunda-connection-enums";
export * from "./models/providers/circleci/circleci-connection-enums";
export * from "./models/providers/clickhouse/clickhouse-connection-enums";
export * from "./models/providers/cloud-66/cloud-66-connection-enums";
export * from "./models/providers/cloudflare/cloudflare-connection-enum";
export * from "./models/providers/convex/convex-connection-enums";
export * from "./models/providers/coolify/coolify-connection-enums";
export * from "./models/providers/databricks/databricks-connection-enums";
export * from "./models/providers/datadog/datadog-connection-enums";
export * from "./models/providers/daytona/daytona-connection-enums";
export * from "./models/providers/devin/devin-connection-enums";
export * from "./models/providers/digicert/digicert-connection-enums";
export * from "./models/providers/dns-made-easy/dns-made-easy-connection-enum";
export * from "./models/providers/doppler/doppler-connection-enums";
export * from "./models/providers/external-infisical/external-infisical-connection-enums";
export * from "./models/providers/f5-big-ip/f5-big-ip-connection-enums";
export * from "./models/providers/fireworks/fireworks-connection-enums";
export * from "./models/providers/flyio/flyio-connection-enums";
export * from "./models/providers/gcp/gcp-connection-enums";
export * from "./models/providers/github-iac/github-iac-connection-enums";
export * from "./models/providers/github-radar/github-radar-connection-enums";
export * from "./models/providers/github/github-connection-enums";
export * from "./models/providers/gitlab/gitlab-connection-enums";
export * from "./models/providers/godaddy/godaddy-connection-enums";
export * from "./models/providers/hasura-cloud/hasura-cloud-connection-enums";
export * from "./models/providers/hc-vault/hc-vault-connection-enums";
export * from "./models/providers/heroku/heroku-connection-enums";
export * from "./models/providers/humanitec/humanitec-connection-enums";
export * from "./models/providers/imperva/imperva-connection-enums";
export * from "./models/providers/incident-io/incident-io-connection-enums";
export * from "./models/providers/jenkins/jenkins-connection-enums";
export * from "./models/providers/jira/jira-connection-enums";
export * from "./models/providers/keeper/keeper-connection-enums";
export * from "./models/providers/kemp-loadmaster/kemp-loadmaster-connection-enums";
export * from "./models/providers/kubernetes/kubernetes-connection-enums";
export * from "./models/providers/laravel-forge/laravel-forge-connection-enums";
export * from "./models/providers/ldap/ldap-connection-enums";
export * from "./models/providers/linear/linear-connection-enums";
export * from "./models/providers/litellm/litellm-connection-enums";
export * from "./models/providers/microsoft-intune/microsoft-intune-connection-enums";
export * from "./models/providers/mongodb/mongodb-connection-enums";
export * from "./models/providers/mssql/mssql-connection-enums";
export * from "./models/providers/mysql/mysql-connection-enums";
export * from "./models/providers/netscaler/netscaler-connection-enums";
export * from "./models/providers/northflank/northflank-connection-enums";
export * from "./models/providers/nutanix-prism-central/nutanix-prism-central-connection-enums";
export * from "./models/providers/octopus-deploy/octopus-deploy-connection-enums";
export * from "./models/providers/okta/okta-connection-enums";
export * from "./models/providers/ona/ona-connection-enums";
export * from "./models/providers/open-router/open-router-connection-enums";
export * from "./models/providers/openai/openai-connection-enums";
export * from "./models/providers/ovh/ovh-connection-enums";
export * from "./models/providers/palo-alto-networks/palo-alto-networks-connection-enums";
export * from "./models/providers/portainer/portainer-connection-enums";
export * from "./models/providers/postgres/postgres-connection-enums";
export * from "./models/providers/powerdns/powerdns-connection-enums";
export * from "./models/providers/qovery/qovery-connection-enums";
export * from "./models/providers/redfish/redfish-connection-enums";
export * from "./models/providers/redis/redis-connection-enums";
export * from "./models/providers/render/render-connection-enums";
export * from "./models/providers/rfc2136/rfc2136-connection-enums";
export * from "./models/providers/rundeck/rundeck-connection-enums";
export * from "./models/providers/s3-compatible/s3-compatible-connection-enums";
export * from "./models/providers/salesforce/salesforce-connection-enums";
export * from "./models/providers/sentinelone/sentinelone-connection-enums";
export * from "./models/providers/servicenow/servicenow-connection-enums";
export * from "./models/providers/smb/smb-connection-enums";
export * from "./models/providers/snowflake/snowflake-connection-enums";
export * from "./models/providers/spacelift/spacelift-connection-enums";
export * from "./models/providers/ssh/ssh-connection-enums";
export * from "./models/providers/stripe/stripe-connection-enums";
export * from "./models/providers/teamcity/teamcity-connection-enums";
export * from "./models/providers/terraform-cloud/terraform-cloud-connection-enums";
export * from "./models/providers/travis-ci/travis-ci-connection-enums";
export * from "./models/providers/trigger-dev/trigger-dev-connection-enums";
export * from "./models/providers/ultradns/ultradns-connection-enum";
export * from "./models/providers/venafi-tpp/venafi-tpp-connection-enums";
export * from "./models/providers/venafi/venafi-connection-enums";
export * from "./models/providers/vercel/vercel-connection-enums";
export * from "./models/providers/windmill/windmill-connection-enums";
export * from "./models/providers/winrm/winrm-connection-enums";
export * from "./models/providers/zabbix/zabbix-connection-enums";
export * from "./models/providers/zerossl/zerossl-connection-enums";
export * from "./models/providers/checkly/checkly-connection-constants";
export * from "./models/providers/dbt/dbt-connection-constants";
export * from "./models/providers/digicert/digicert-connection-constants";
export * from "./models/providers/digital-ocean/digital-ocean-connection-constants";
export * from "./models/providers/gcp/gcp-connection-constants";
export * from "./models/providers/godaddy/godaddy-connection-constants";
export * from "./models/providers/netlify/netlify-connection-constants";
export * from "./models/providers/railway/railway-connection-constants";
export * from "./models/providers/supabase/supabase-connection-constants";
export * from "./models/providers/zerossl/zerossl-connection-constants";
export * from "./models/app-connection-maps";
export * from "./models/app-connection-api-docs";
export * from "./models/product-connection-catalog";
export * from "./models/connection-scope";
export * from "./models/app-connection-credential-schema-map";
export * from "./models/app-connection-federated-credential";
export * from "./models/app-connection-method-names";
export * from "./models/app-connection-schemas";
export * from "./models/app-connection-types";
export * from "./models/providers/shared-azure/azure-managed-identity-schemas";
export * from "./models/providers/shared-sql/sql-connection-schemas";
export * from "./models/providers/shared-sql/sql-connection-types";
export * from "./models/app-connection";
export * from "./models/credential-rotation/app-connection-credential-rotation-schemas";
export * from "./models/credential-rotation/app-connection-credential-rotation-types";
export * from "./models/credential-rotation/azure-client-secret-credential-rotation-types";
export * from "./models/credential-rotation/ldap-credential-rotation-types";
export * from "./models/gateway-route";
export * from "./models/providers/1password/1password-connection-schemas";
export * from "./models/providers/1password/1password-connection-types";
export * from "./models/providers/adcs/adcs-connection-schemas";
export * from "./models/providers/adcs/adcs-connection-types";
export * from "./models/providers/anthropic/anthropic-connection-schemas";
export * from "./models/providers/anthropic/anthropic-connection-types";
export * from "./models/providers/auth0/auth0-connection-schemas";
export * from "./models/providers/auth0/auth0-connection-types";
export * from "./models/providers/aws/aws-connection-schemas";
export * from "./models/providers/aws/aws-connection-types";
export * from "./models/providers/azure-adcs/azure-adcs-connection-schemas";
export * from "./models/providers/azure-adcs/azure-adcs-connection-types";
export * from "./models/providers/azure-app-configuration/azure-app-configuration-connection-schemas";
export * from "./models/providers/azure-app-configuration/azure-app-configuration-connection-types";
export * from "./models/providers/azure-blob-storage/azure-blob-storage-connection-schemas";
export * from "./models/providers/azure-blob-storage/azure-blob-storage-connection-types";
export * from "./models/providers/azure-client-secrets/azure-client-secrets-connection-schemas";
export * from "./models/providers/azure-client-secrets/azure-client-secrets-connection-types";
export * from "./models/providers/azure-devops/azure-devops-schemas";
export * from "./models/providers/azure-devops/azure-devops-types";
export * from "./models/providers/azure-dns/azure-dns-connection-schema";
export * from "./models/providers/azure-dns/azure-dns-connection-types";
export * from "./models/providers/azure-entra-id/azure-entra-id-connection-schemas";
export * from "./models/providers/azure-entra-id/azure-entra-id-connection-types";
export * from "./models/providers/azure-key-vault/azure-key-vault-connection-schemas";
export * from "./models/providers/azure-key-vault/azure-key-vault-connection-types";
export * from "./models/providers/bitbucket/bitbucket-connection-schemas";
export * from "./models/providers/bitbucket/bitbucket-connection-types";
export * from "./models/providers/buildkite/buildkite-connection-schemas";
export * from "./models/providers/buildkite/buildkite-connection-types";
export * from "./models/providers/camunda/camunda-connection-schema";
export * from "./models/providers/camunda/camunda-connection-types";
export * from "./models/providers/checkly/checkly-connection-schemas";
export * from "./models/providers/checkly/checkly-connection-types";
export * from "./models/providers/circleci/circleci-connection-schemas";
export * from "./models/providers/circleci/circleci-connection-types";
export * from "./models/providers/clickhouse/clickhouse-connection-schemas";
export * from "./models/providers/clickhouse/clickhouse-connection-types";
export * from "./models/providers/cloud-66/cloud-66-connection-schemas";
export * from "./models/providers/cloud-66/cloud-66-connection-types";
export * from "./models/providers/cloudflare/cloudflare-connection-schema";
export * from "./models/providers/cloudflare/cloudflare-connection-types";
export * from "./models/providers/convex/convex-connection-schemas";
export * from "./models/providers/convex/convex-connection-types";
export * from "./models/providers/coolify/coolify-connection-schemas";
export * from "./models/providers/coolify/coolify-connection-types";
export * from "./models/providers/databricks/databricks-connection-schemas";
export * from "./models/providers/databricks/databricks-connection-types";
export * from "./models/providers/datadog/datadog-connection-schemas";
export * from "./models/providers/datadog/datadog-connection-types";
export * from "./models/providers/daytona/daytona-connection-schemas";
export * from "./models/providers/daytona/daytona-connection-types";
export * from "./models/providers/dbt/dbt-connection-schemas";
export * from "./models/providers/dbt/dbt-connection-types";
export * from "./models/providers/devin/devin-connection-schemas";
export * from "./models/providers/devin/devin-connection-types";
export * from "./models/providers/digicert/digicert-connection-schemas";
export * from "./models/providers/digicert/digicert-connection-types";
export * from "./models/providers/digital-ocean/digital-ocean-connection-schemas";
export * from "./models/providers/digital-ocean/digital-ocean-connection-types";
export * from "./models/providers/dns-made-easy/dns-made-easy-connection-schema";
export * from "./models/providers/dns-made-easy/dns-made-easy-connection-types";
export * from "./models/providers/doppler/doppler-connection-schema";
export * from "./models/providers/doppler/doppler-connection-types";
export * from "./models/providers/external-infisical/external-infisical-connection-schemas";
export * from "./models/providers/external-infisical/external-infisical-connection-types";
export * from "./models/providers/f5-big-ip/f5-big-ip-connection-schemas";
export * from "./models/providers/f5-big-ip/f5-big-ip-connection-types";
export * from "./models/providers/fireworks/fireworks-connection-schemas";
export * from "./models/providers/fireworks/fireworks-connection-types";
export * from "./models/providers/flyio/flyio-connection-schemas";
export * from "./models/providers/flyio/flyio-connection-types";
export * from "./models/providers/gcp/gcp-connection-schemas";
export * from "./models/providers/gcp/gcp-connection-types";
export * from "./models/providers/github-iac/github-iac-connection-schemas";
export * from "./models/providers/github-iac/github-iac-connection-types";
export * from "./models/providers/github-radar/github-radar-connection-schemas";
export * from "./models/providers/github-radar/github-radar-connection-types";
export * from "./models/providers/github/github-connection-schemas";
export * from "./models/providers/github/github-connection-types";
export * from "./models/providers/gitlab/gitlab-connection-schemas";
export * from "./models/providers/gitlab/gitlab-connection-types";
export * from "./models/providers/godaddy/godaddy-connection-schemas";
export * from "./models/providers/godaddy/godaddy-connection-types";
export * from "./models/providers/hasura-cloud/hasura-cloud-connection-schemas";
export * from "./models/providers/hasura-cloud/hasura-cloud-connection-types";
export * from "./models/providers/hc-vault/hc-vault-connection-schemas";
export * from "./models/providers/hc-vault/hc-vault-connection-types";
export * from "./models/providers/heroku/heroku-connection-schemas";
export * from "./models/providers/heroku/heroku-connection-types";
export * from "./models/providers/humanitec/humanitec-connection-schemas";
export * from "./models/providers/humanitec/humanitec-connection-types";
export * from "./models/providers/imperva/imperva-connection-schemas";
export * from "./models/providers/imperva/imperva-connection-types";
export * from "./models/providers/incident-io/incident-io-connection-schemas";
export * from "./models/providers/incident-io/incident-io-connection-types";
export * from "./models/providers/jenkins/jenkins-connection-schemas";
export * from "./models/providers/jenkins/jenkins-connection-types";
export * from "./models/providers/jira/jira-connection-schemas";
export * from "./models/providers/jira/jira-connection-types";
export * from "./models/providers/keeper/keeper-connection-schemas";
export * from "./models/providers/keeper/keeper-connection-types";
export * from "./models/providers/kemp-loadmaster/kemp-loadmaster-connection-schemas";
export * from "./models/providers/kemp-loadmaster/kemp-loadmaster-connection-types";
export * from "./models/providers/kubernetes/kubernetes-connection-schemas";
export * from "./models/providers/kubernetes/kubernetes-connection-types";
export * from "./models/providers/laravel-forge/laravel-forge-connection-schemas";
export * from "./models/providers/laravel-forge/laravel-forge-connection-types";
export * from "./models/providers/ldap/ldap-connection-schemas";
export * from "./models/providers/ldap/ldap-connection-types";
export * from "./models/providers/ldap/ldap-directory-limits";
export * from "./models/providers/linear/linear-connection-schemas";
export * from "./models/providers/linear/linear-connection-types";
export * from "./models/providers/litellm/litellm-connection-schemas";
export * from "./models/providers/litellm/litellm-connection-types";
export * from "./models/providers/microsoft-intune/microsoft-intune-connection-schemas";
export * from "./models/providers/microsoft-intune/microsoft-intune-connection-types";
export * from "./models/providers/mongodb/mongodb-connection-schemas";
export * from "./models/providers/mongodb/mongodb-connection-types";
export * from "./models/providers/mssql/mssql-connection-schemas";
export * from "./models/providers/mssql/mssql-connection-types";
export * from "./models/providers/mysql/mysql-connection-schemas";
export * from "./models/providers/mysql/mysql-connection-types";
export * from "./models/providers/netlify/netlify-connection-schemas";
export * from "./models/providers/netlify/netlify-connection-types";
export * from "./models/providers/netscaler/netscaler-connection-schemas";
export * from "./models/providers/netscaler/netscaler-connection-types";
export * from "./models/providers/northflank/northflank-connection-schemas";
export * from "./models/providers/northflank/northflank-connection-types";
export * from "./models/providers/nutanix-prism-central/nutanix-prism-central-connection-schemas";
export * from "./models/providers/nutanix-prism-central/nutanix-prism-central-connection-types";
export * from "./models/providers/octopus-deploy/octopus-deploy-connection-schemas";
export * from "./models/providers/octopus-deploy/octopus-deploy-connection-types";
export * from "./models/providers/okta/okta-connection-schemas";
export * from "./models/providers/okta/okta-connection-types";
export * from "./models/providers/ona/ona-connection-schemas";
export * from "./models/providers/ona/ona-connection-types";
export * from "./models/providers/open-router/open-router-connection-schemas";
export * from "./models/providers/open-router/open-router-connection-types";
export * from "./models/providers/openai/openai-connection-schemas";
export * from "./models/providers/openai/openai-connection-types";
export * from "./models/providers/ovh/ovh-connection-schemas";
export * from "./models/providers/ovh/ovh-connection-types";
export * from "./models/providers/palo-alto-networks/palo-alto-networks-connection-schemas";
export * from "./models/providers/palo-alto-networks/palo-alto-networks-connection-types";
export * from "./models/providers/portainer/portainer-connection-schemas";
export * from "./models/providers/portainer/portainer-connection-types";
export * from "./models/providers/postgres/postgres-connection-schemas";
export * from "./models/providers/postgres/postgres-connection-types";
export * from "./models/providers/powerdns/powerdns-connection-schemas";
export * from "./models/providers/powerdns/powerdns-connection-types";
export * from "./models/providers/qovery/qovery-connection-schemas";
export * from "./models/providers/qovery/qovery-connection-types";
export * from "./models/providers/railway/railway-connection-schemas";
export * from "./models/providers/railway/railway-connection-types";
export * from "./models/providers/redfish/redfish-connection-schemas";
export * from "./models/providers/redfish/redfish-connection-types";
export * from "./models/providers/redis/redis-connection-schemas";
export * from "./models/providers/redis/redis-connection-types";
export * from "./models/providers/render/render-connection-schema";
export * from "./models/providers/render/render-connection-types";
export * from "./models/providers/rfc2136/rfc2136-connection-schemas";
export * from "./models/providers/rfc2136/rfc2136-connection-types";
export * from "./models/providers/rundeck/rundeck-connection-schemas";
export * from "./models/providers/rundeck/rundeck-connection-types";
export * from "./models/providers/s3-compatible/s3-compatible-connection-schemas";
export * from "./models/providers/s3-compatible/s3-compatible-connection-types";
export * from "./models/providers/salesforce/salesforce-connection-schemas";
export * from "./models/providers/salesforce/salesforce-connection-types";
export * from "./models/providers/sentinelone/sentinelone-connection-schemas";
export * from "./models/providers/sentinelone/sentinelone-connection-types";
export * from "./models/providers/servicenow/servicenow-connection-schemas";
export * from "./models/providers/servicenow/servicenow-connection-types";
export * from "./models/providers/smb/smb-connection-schemas";
export * from "./models/providers/smb/smb-connection-types";
export * from "./models/providers/snowflake/snowflake-connection-schemas";
export * from "./models/providers/snowflake/snowflake-connection-types";
export * from "./models/providers/spacelift/spacelift-connection-schemas";
export * from "./models/providers/spacelift/spacelift-connection-types";
export * from "./models/providers/ssh/ssh-connection-schemas";
export * from "./models/providers/ssh/ssh-connection-types";
export * from "./models/providers/stripe/stripe-connection-schemas";
export * from "./models/providers/stripe/stripe-connection-types";
export * from "./models/providers/supabase/supabase-connection-schemas";
export * from "./models/providers/supabase/supabase-connection-types";
export * from "./models/providers/teamcity/teamcity-connection-schemas";
export * from "./models/providers/teamcity/teamcity-connection-types";
export * from "./models/providers/terraform-cloud/terraform-cloud-connection-schemas";
export * from "./models/providers/terraform-cloud/terraform-cloud-connection-types";
export * from "./models/providers/travis-ci/travis-ci-connection-schemas";
export * from "./models/providers/travis-ci/travis-ci-connection-types";
export * from "./models/providers/trigger-dev/trigger-dev-connection-schemas";
export * from "./models/providers/trigger-dev/trigger-dev-connection-types";
export * from "./models/providers/ultradns/ultradns-connection-schema";
export * from "./models/providers/ultradns/ultradns-connection-types";
export * from "./models/providers/venafi-tpp/venafi-tpp-connection-schemas";
export * from "./models/providers/venafi-tpp/venafi-tpp-connection-types";
export * from "./models/providers/venafi/venafi-connection-schema";
export * from "./models/providers/venafi/venafi-connection-types";
export * from "./models/providers/vercel/vercel-connection-schemas";
export * from "./models/providers/vercel/vercel-connection-types";
export * from "./models/providers/windmill/windmill-connection-schemas";
export * from "./models/providers/windmill/windmill-connection-types";
export * from "./models/providers/winrm/winrm-connection-schemas";
export * from "./models/providers/winrm/winrm-connection-types";
export * from "./models/providers/zabbix/zabbix-connection-schemas";
export * from "./models/providers/zabbix/zabbix-connection-types";
export * from "./models/providers/zerossl/zerossl-connection-schemas";
export * from "./models/providers/zerossl/zerossl-connection-types";
export * from "./clients/1password/client";
export * from "./clients/1password/lookups";
export * from "./clients/adcs/errors";
export * from "./clients/adcs/client";
export * from "./clients/adcs/lookups";
export * from "./clients/anthropic/errors";
export * from "./clients/anthropic/client";
export * from "./clients/anthropic/lookups";
export * from "./clients/auth0/client";
export * from "./clients/auth0/lookups";
export * from "./clients/aws/client";
export * from "./clients/aws/lookups";
export * from "./clients/azure-adcs/client";
export * from "./clients/azure-adcs/lookups";
export * from "./clients/azure-app-configuration/client";
export * from "./clients/azure-blob-storage/errors";
export * from "./clients/azure-blob-storage/client";
export * from "./clients/azure-client-secrets/client";
export * from "./clients/azure-client-secrets/lookups";
export * from "./clients/azure-devops/client";
export * from "./clients/azure-devops/lookups";
export * from "./clients/azure-dns/client";
export * from "./clients/azure-dns/lookups";
export * from "./clients/azure-entra-id/client";
export * from "./clients/azure-entra-id/lookups";
export * from "./clients/azure-key-vault/client";
export * from "./clients/bitbucket/client";
export * from "./clients/bitbucket/lookups";
export * from "./clients/buildkite/errors";
export * from "./clients/buildkite/client";
export * from "./clients/buildkite/lookups";
export * from "./clients/camunda/client";
export * from "./clients/camunda/lookups";
export * from "./clients/checkly/client";
export * from "./clients/checkly/lookups";
export * from "./clients/circleci/client";
export * from "./clients/circleci/lookups";
export * from "./clients/clickhouse/client";
export * from "./clients/cloud-66/client";
export * from "./clients/cloud-66/lookups";
export * from "./clients/cloudflare/errors";
export * from "./clients/cloudflare/client";
export * from "./clients/cloudflare/lookups";
export * from "./clients/connection-provider-registry";
export * from "./clients/convex/errors";
export * from "./clients/convex/client";
export * from "./clients/convex/lookups";
export * from "./clients/coolify/errors";
export * from "./clients/coolify/client";
export * from "./clients/coolify/lookups";
export * from "./clients/credential-rotation/azure-client-secret/provider";
export * from "./clients/credential-rotation/credential-rotation-providers";
export * from "./clients/credential-rotation/ldap/provider";
export * from "./clients/databricks/client";
export * from "./clients/databricks/lookups";
export * from "./clients/datadog/errors";
export * from "./clients/datadog/client";
export * from "./clients/datadog/lookups";
export * from "./clients/daytona/client";
export * from "./clients/dbt/errors";
export * from "./clients/dbt/client";
export * from "./clients/dbt/lookups";
export * from "./clients/devin/client";
export * from "./clients/digicert/errors";
export * from "./clients/digicert/client";
export * from "./clients/digicert/lookups";
export * from "./clients/digital-ocean/client";
export * from "./clients/digital-ocean/lookups";
export * from "./clients/dns-made-easy/client";
export * from "./clients/dns-made-easy/lookups";
export * from "./clients/doppler/client";
export * from "./clients/external-infisical/client";
export * from "./clients/external-infisical/lookups";
export * from "./clients/f5-big-ip/client";
export * from "./clients/fireworks/client";
export * from "./clients/fireworks/lookups";
export * from "./clients/flyio/client";
export * from "./clients/flyio/lookups";
export * from "./clients/gcp/errors";
export * from "./clients/gcp/client";
export * from "./clients/gcp/lookups";
export * from "./clients/github-iac/client";
export * from "./clients/github-iac/lookups";
export * from "./clients/github-radar/client";
export * from "./clients/github-radar/lookups";
export * from "./clients/github/errors";
export * from "./clients/github/client";
export * from "./clients/github/lookups";
export * from "./clients/gitlab/errors";
export * from "./clients/gitlab/client";
export * from "./clients/gitlab/lookups";
export * from "./clients/godaddy/errors";
export * from "./clients/godaddy/client";
export * from "./clients/hasura-cloud/client";
export * from "./clients/hasura-cloud/lookups";
export * from "./clients/hc-vault/errors";
export * from "./clients/hc-vault/client";
export * from "./clients/hc-vault/lookups";
export * from "./clients/heroku/client";
export * from "./clients/heroku/lookups";
export * from "./clients/humanitec/client";
export * from "./clients/humanitec/lookups";
export * from "./clients/imperva/errors";
export * from "./clients/imperva/client";
export * from "./clients/imperva/lookups";
export * from "./clients/incident-io/errors";
export * from "./clients/incident-io/client";
export * from "./clients/jenkins/errors";
export * from "./clients/jenkins/client";
export * from "./clients/jenkins/lookups";
export * from "./clients/jira/errors";
export * from "./clients/jira/client";
export * from "./clients/keeper/errors";
export * from "./clients/keeper/client";
export * from "./clients/keeper/lookups";
export * from "./clients/kemp-loadmaster/client";
export * from "./clients/kemp-loadmaster/lookups";
export * from "./clients/kubernetes/errors";
export * from "./clients/kubernetes/client";
export * from "./clients/laravel-forge/client";
export * from "./clients/laravel-forge/lookups";
export * from "./clients/ldap/errors";
export * from "./clients/ldap/client";
export * from "./clients/ldap/lookups";
export * from "./clients/linear/errors";
export * from "./clients/linear/client";
export * from "./clients/litellm/errors";
export * from "./clients/litellm/client";
export * from "./clients/litellm/lookups";
export * from "./clients/microsoft-intune/client";
export * from "./clients/mongodb/client";
export * from "./clients/mssql/client";
export * from "./clients/mysql/client";
export * from "./clients/netlify/client";
export * from "./clients/netlify/lookups";
export * from "./clients/netscaler/client";
export * from "./clients/northflank/client";
export * from "./clients/northflank/lookups";
export * from "./clients/nutanix-prism-central/client";
export * from "./clients/nutanix-prism-central/lookups";
export * from "./clients/octopus-deploy/client";
export * from "./clients/octopus-deploy/lookups";
export * from "./clients/okta/client";
export * from "./clients/okta/lookups";
export * from "./clients/ona/client";
export * from "./clients/ona/lookups";
export * from "./clients/open-router/client";
export * from "./clients/open-router/lookups";
export * from "./clients/openai/errors";
export * from "./clients/openai/client";
export * from "./clients/openai/lookups";
export * from "./clients/ovh/client";
export * from "./clients/palo-alto-networks/errors";
export * from "./clients/palo-alto-networks/client";
export * from "./clients/palo-alto-networks/lookups";
export * from "./clients/portainer/errors";
export * from "./clients/portainer/client";
export * from "./clients/portainer/lookups";
export * from "./clients/postgres/client";
export * from "./clients/powerdns/errors";
export * from "./clients/powerdns/client";
export * from "./clients/powerdns/lookups";
export * from "./clients/provider-lookups";
export * from "./clients/qovery/client";
export * from "./clients/qovery/lookups";
export * from "./clients/railway/client";
export * from "./clients/railway/lookups";
export * from "./clients/redfish/errors";
export * from "./clients/redfish/client";
export * from "./clients/redis/client";
export * from "./clients/render/client";
export * from "./clients/render/lookups";
export * from "./clients/rfc2136/errors";
export * from "./clients/rfc2136/client";
export * from "./clients/rundeck/client";
export * from "./clients/rundeck/lookups";
export * from "./clients/s3-compatible/client";
export * from "./clients/salesforce/client";
export * from "./clients/salesforce/lookups";
export * from "./clients/sentinelone/errors";
export * from "./clients/sentinelone/client";
export * from "./clients/servicenow/errors";
export * from "./clients/servicenow/client";
export * from "./clients/shared-azure/client";
export * from "./clients/shared-gateway/gateway-request";
export * from "./clients/shared-azure/client-assertion";
export * from "./clients/shared-azure/graph-client";
export * from "./clients/shared-sql/client";
export * from "./clients/smb/client";
export * from "./clients/snowflake/errors";
export * from "./clients/snowflake/client";
export * from "./clients/snowflake/lookups";
export * from "./clients/spacelift/client";
export * from "./clients/spacelift/lookups";
export * from "./clients/ssh/client";
export * from "./clients/stripe/errors";
export * from "./clients/stripe/client";
export * from "./clients/supabase/client";
export * from "./clients/supabase/lookups";
export * from "./clients/teamcity/client";
export * from "./clients/teamcity/lookups";
export * from "./clients/terraform-cloud/client";
export * from "./clients/terraform-cloud/lookups";
export * from "./clients/travis-ci/client";
export * from "./clients/travis-ci/lookups";
export * from "./clients/trigger-dev/client";
export * from "./clients/trigger-dev/lookups";
export * from "./clients/ultradns/errors";
export * from "./clients/ultradns/client";
export * from "./clients/ultradns/lookups";
export * from "./clients/venafi-tpp/client";
export * from "./clients/venafi/client";
export * from "./clients/venafi/lookups";
export * from "./clients/vercel/client";
export * from "./clients/vercel/lookups";
export * from "./clients/windmill/client";
export * from "./clients/windmill/lookups";
export * from "./clients/winrm/client";
export * from "./clients/zabbix/client";
export * from "./clients/zabbix/lookups";
export * from "./clients/zerossl/errors";
export * from "./clients/zerossl/client";
export * from "./services/app-connections/service";
export * from "./services/connection-access/service";
export * from "./services/credential-rotation/service";
export * from "./services/dependencies";
export * from "./services/github-app-credentials/service";
export * from "./services/github-apps/service";
export type {
  TAppConnectionCredentialRotationRotateJobPayload,
  TAppConnectionCredentialRotationSendNotificationJobPayload
} from "./services/scheduled-rotation/service";
export * from "./router/app-connection-router";
export * from "./router/github-app-router";
export * from "./router/index";

export type { TAppConnectionsInstanceCountService };

export type TAppConnectionsDeps = {
  db: TDbClient;
  keyStore: TDomainKeyStore;
  queueService: TDomainQueue;
  cronJob: TDomainCron;
  mailer: TDomainMailer;
  orgPermissionService: TOrgPermissionService;
  projectPermissionService: TProjectPermissionService;
  projectsService: TProjectsService;
  kmsDataKeyService: TKmsDataKeyService;
  instanceConfigService: TInstanceConfigService;
  licenseService: TLicenseService;
  universalAuthService: Pick<TUniversalAuthService, "clientIdExists">;
  inAppNotificationService: TInAppNotificationService;
  // The manifest callback has no session, so we look the user up again.
  userService: Pick<TUserService, "findUser">;
  gateway: TGatewayServices;
  config: TAppConnectionsConfig;
};

export type TAppConnectionsConfig = {
  // Runs rotations minutes apart instead of days, so they can be watched.
  isRotationDevelopmentMode: boolean;
  isTestMode: boolean;
  siteUrl?: string;
  // Signs the manifest state that round-trips through GitHub.
  authSecret: string;
};

const QUEUE_ROTATIONS_CRON = CronJobName.AppConnectionCredentialRotationQueueRotations;

export class AppConnectionsModule {
  readonly appConnectionsInstanceCountService: TAppConnectionsInstanceCountService;

  readonly appConnectionsService: TAppConnectionsService;

  readonly connectionAccessService: TConnectionAccessService;

  readonly gitHubAppCredentialsService: TGitHubAppCredentialsService;

  readonly gitHubAppsService: TGitHubAppsService;

  readonly providerRegistry: ConnectionProviderRegistry;

  private readonly scheduledRotationService: ScheduledRotationService;

  readonly providerLookups: TProviderLookups;

  private readonly legacyPorts = new LegacyPorts();

  private readonly dependents = new AppConnectionsDependents();

  constructor(private readonly deps: TAppConnectionsDeps) {
    const { db, config } = deps;
    const rotationTiming = { isDevelopmentMode: config.isRotationDevelopmentMode, isTestMode: config.isTestMode };
    const stores = {
      appConnectionStore: new AppConnectionStore(poolStoreConnection(db)),
      gitHubAppStore: new GitHubAppStore(poolStoreConnection(db)),
      connectionUsageStore: new ConnectionUsageStore(poolStoreConnection(db)),
      credentialRotationStore: new CredentialRotationStore(poolStoreConnection(db))
    };
    this.gitHubAppCredentialsService = new GitHubAppCredentialsService(
      stores.gitHubAppStore,
      deps.kmsDataKeyService,
      deps.instanceConfigService
    );
    this.appConnectionsInstanceCountService = new AppConnectionsInstanceCountService(
      new AppConnectionsInstanceCountStore(poolStoreConnection(db))
    );
    const transactionRunner = new TransactionRunner<TAppConnectionsStores>(db, (trx, locks) => ({
      appConnectionStore: new AppConnectionStore(singleStoreConnection(trx)),
      gitHubAppStore: new GitHubAppStore(singleStoreConnection(trx)),
      connectionUsageStore: new ConnectionUsageStore(singleStoreConnection(trx)),
      credentialRotationStore: new CredentialRotationStore(singleStoreConnection(trx)),
      locks
    }));

    const credentialRotationService = new CredentialRotationService(
      stores,
      transactionRunner,
      deps.kmsDataKeyService,
      deps.keyStore,
      deps.queueService,
      deps.gateway,
      CREDENTIAL_ROTATION_PROVIDERS,
      rotationTiming
    );
    this.providerRegistry = new ConnectionProviderRegistry({
      instanceConfigService: deps.instanceConfigService,
      gitHubAppCredentials: this.gitHubAppCredentialsService,
      universalAuthService: deps.universalAuthService,
      gateway: deps.gateway,
      legacyPorts: this.legacyPorts,
      dependents: this.dependents
    });
    const connectionPermissions = new ConnectionPermissions(deps.orgPermissionService, deps.projectPermissionService);
    this.connectionAccessService = new ConnectionAccessService(
      stores.appConnectionStore,
      transactionRunner,
      deps.orgPermissionService,
      deps.projectPermissionService,
      deps.projectsService,
      deps.kmsDataKeyService,
      deps.licenseService,
      connectionPermissions,
      new ConnectionJobSlotCache(deps.keyStore)
    );
    this.appConnectionsService = new AppConnectionsService(
      stores,
      transactionRunner,
      deps.orgPermissionService,
      deps.projectPermissionService,
      deps.projectsService,
      deps.kmsDataKeyService,
      deps.licenseService,
      credentialRotationService,
      CREDENTIAL_ROTATION_PROVIDERS,
      this.providerRegistry,
      deps.gateway,
      this.dependents,
      connectionPermissions,
      rotationTiming
    );
    this.providerLookups = buildProviderLookups({
      connect: (provider, connectionId, actor) => this.connectionAccessService.connect(provider, connectionId, actor),
      connectionAccessService: this.connectionAccessService,
      kmsDataKeyService: deps.kmsDataKeyService,
      instanceConfigService: deps.instanceConfigService,
      licenseService: deps.licenseService,
      keyStore: deps.keyStore,
      gateway: deps.gateway,
      legacyPorts: this.legacyPorts.deferred(),
      gitHubAppCredentials: this.gitHubAppCredentialsService
    });
    this.gitHubAppsService = new GitHubAppsService(
      stores,
      transactionRunner,
      deps.orgPermissionService,
      connectionPermissions,
      deps.userService,
      deps.kmsDataKeyService,
      deps.licenseService,
      deps.gateway,
      this.providerRegistry,
      this.gitHubAppCredentialsService,
      new GitHubManifestClaimCache(deps.keyStore),
      new GitHubManifestStateSigner(config.authSecret),
      { siteUrl: config.siteUrl }
    );
    this.scheduledRotationService = new ScheduledRotationService(
      stores.credentialRotationStore,
      credentialRotationService,
      deps.queueService,
      deps.mailer,
      deps.inAppNotificationService,
      this.legacyPorts,
      rotationTiming,
      config.siteUrl
    );
  }

  // The OIDC issuer and rotation failure recipients are built after the domains, so routes/index.ts hands them in.
  // start() refuses to run without it.
  registerLegacyPorts(ports: TAppConnectionsLegacyPorts): void {
    this.legacyPorts.register(ports);
  }

  // Which providers each product's projects may use. start() refuses to run without it.
  register(dependents: TAppConnectionsDependents): void {
    this.dependents.register(dependents);
  }

  start(): void {
    this.legacyPorts.assertRegistered();
    this.dependents.assertRegistered();
    const { queueService, cronJob, config } = this.deps;

    if (config.isRotationDevelopmentMode) {
      logger.warn("App Connection Credential Rotation is in development mode.");
    }

    queueService.start(CredentialRotationQueues.rotate, (job) => this.scheduledRotationService.rotate(job));

    queueService.start(CredentialRotationQueues.schedule, async (job) => {
      if (job.name === CredentialRotationQueues.queueRotationsJob) {
        await this.scheduledRotationService.queueDueRotations();
      } else if (job.name === CredentialRotationQueues.sendNotificationJob) {
        await this.scheduledRotationService.sendFailureNotification(
          job.data as TAppConnectionCredentialRotationSendNotificationJobPayload
        );
      }
    });

    cronJob.register({
      name: QUEUE_ROTATIONS_CRON,
      pattern: config.isRotationDevelopmentMode ? "* * * * *" : "0 0 * * *",
      runHashTtlS: 3 * 24 * 60 * 60,
      handler: async () => {
        await queueService.queue(
          CredentialRotationQueues.schedule,
          CredentialRotationQueues.queueRotationsJob,
          undefined as never,
          { jobId: QUEUE_ROTATIONS_CRON }
        );
      }
    });
  }
}
