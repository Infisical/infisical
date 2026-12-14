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
import type { TOrgPermissionService } from "@app/domains/platform/organizations/ce/module";
import type { TProjectPermissionService, TProjectsService } from "@app/domains/platform/projects/ce/module";
import { getConfig } from "@app/lib/config/env";
import { CronJobName } from "@app/lib/cron/cron-job";
import { logger } from "@app/lib/logger";

import { ConnectionProviderRegistry } from "./clients/connection-provider-registry";
import { CREDENTIAL_ROTATION_PROVIDERS } from "./clients/credential-rotation/credential-rotation-providers";
import { buildProviderConnectionServices, TProviderConnectionServices } from "./clients/provider-connection-services";
import { AppConnectionStore } from "./data-access/app-connection-store";
import { ConnectionUsageStore } from "./data-access/connection-usage-store";
import { CredentialRotationStore } from "./data-access/credential-rotation-store";
import { TAppConnectionCredentialRotationSendNotificationJobPayload } from "./models/credential-rotation/app-connection-credential-rotation-types";
import { AppConnectionsService, TAppConnectionsService } from "./services/app-connections/service";
import { ConnectionAccessService, TConnectionAccessService } from "./services/connection-access/service";
import { CredentialRotationWorkerService } from "./services/credential-rotation-worker/service";
import { CredentialRotationQueues, CredentialRotationService } from "./services/credential-rotation/service";
import { TAppConnectionsLegacyPorts, TAppConnectionsStores, TGatewayServices } from "./services/dependencies";
import { LegacyPorts } from "./services/helpers/legacy-ports";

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
export * from "./models/app-connection-credential-cipher";
export * from "./models/app-connection-credential-schema-map";
export * from "./models/app-connection-federated-credential";
export * from "./models/app-connection-method-names";
export * from "./models/app-connection-rules";
export * from "./models/app-connection-schemas";
export * from "./models/app-connection-types";
export * from "./models/providers/shared-azure/azure-managed-identity-schemas";
export * from "./models/providers/shared-sql/sql-connection-schemas";
export * from "./models/providers/shared-sql/sql-connection-types";
export * from "./models/app-connection";
export * from "./models/connection-scope";
export * from "./models/connection-usage";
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
export * from "./data-access/app-connection-store";
export * from "./data-access/connection-usage-store";
export * from "./data-access/credential-rotation-store";
export * from "./clients/1password/1password-connection-fns";
export * from "./clients/1password/1password-connection-service";
export * from "./clients/adcs/adcs-connection-errors";
export * from "./clients/adcs/adcs-connection-fns";
export * from "./clients/adcs/adcs-connection-service";
export * from "./clients/anthropic/anthropic-connection-fns";
export * from "./clients/anthropic/anthropic-connection-service";
export * from "./clients/app-connection-ai-tools";
export * from "./clients/auth0/auth0-connection-fns";
export * from "./clients/auth0/auth0-connection-service";
export * from "./clients/aws/aws-connection-fns";
export * from "./clients/aws/aws-connection-service";
export * from "./clients/azure-adcs/azure-adcs-connection-fns";
export * from "./clients/azure-adcs/azure-adcs-connection-service";
export * from "./clients/azure-app-configuration/azure-app-configuration-connection-fns";
export * from "./clients/azure-blob-storage/azure-blob-storage-connection-fns";
export * from "./clients/azure-client-secrets/azure-client-secrets-connection-fns";
export * from "./clients/azure-client-secrets/azure-client-secrets-service";
export * from "./clients/azure-devops/azure-devops-fns";
export * from "./clients/azure-devops/azure-devops-service";
export * from "./clients/azure-dns/azure-dns-connection-fns";
export * from "./clients/azure-dns/azure-dns-connection-service";
export * from "./clients/azure-entra-id/azure-entra-id-connection-fns";
export * from "./clients/azure-entra-id/azure-entra-id-connection-service";
export * from "./clients/azure-key-vault/azure-key-vault-connection-fns";
export * from "./clients/bitbucket/bitbucket-connection-fns";
export * from "./clients/bitbucket/bitbucket-connection-service";
export * from "./clients/buildkite/buildkite-connection-fns";
export * from "./clients/buildkite/buildkite-connection-service";
export * from "./clients/camunda/camunda-connection-fns";
export * from "./clients/camunda/camunda-connection-service";
export * from "./clients/checkly/checkly-connection-fns";
export * from "./clients/checkly/checkly-connection-public-client";
export * from "./clients/checkly/checkly-connection-service";
export * from "./clients/circleci/circleci-connection-fns";
export * from "./clients/circleci/circleci-connection-service";
export * from "./clients/clickhouse/clickhouse-connection-fns";
export * from "./clients/cloud-66/cloud-66-connection-fns";
export * from "./clients/cloud-66/cloud-66-connection-service";
export * from "./clients/cloudflare/cloudflare-connection-fns";
export * from "./clients/cloudflare/cloudflare-connection-service";
export * from "./clients/connection-provider-registry";
export * from "./clients/convex/convex-connection-fns";
export * from "./clients/convex/convex-connection-service";
export * from "./clients/coolify/coolify-connection-fns";
export * from "./clients/coolify/coolify-connection-service";
export * from "./clients/credential-rotation/azure-client-secret/azure-client-secret-credential-rotation-fns";
export * from "./clients/credential-rotation/credential-rotation-providers";
export * from "./clients/credential-rotation/ldap/ldap-credential-rotation-fns";
export * from "./clients/databricks/databricks-connection-fns";
export * from "./clients/databricks/databricks-connection-service";
export * from "./clients/datadog/datadog-connection-fns";
export * from "./clients/datadog/datadog-connection-service";
export * from "./clients/daytona/daytona-connection-fns";
export * from "./clients/dbt/dbt-connection-fns";
export * from "./clients/dbt/dbt-connection-service";
export * from "./clients/devin/devin-connection-fns";
export * from "./clients/digicert/digicert-connection-errors";
export * from "./clients/digicert/digicert-connection-fns";
export * from "./clients/digicert/digicert-connection-service";
export * from "./clients/digital-ocean/digital-ocean-connection-fns";
export * from "./clients/digital-ocean/digital-ocean-connection-public-client";
export * from "./clients/digital-ocean/digital-ocean-connection-service";
export * from "./clients/dns-made-easy/dns-made-easy-connection-fns";
export * from "./clients/dns-made-easy/dns-made-easy-connection-service";
export * from "./clients/doppler/doppler-connection-fns";
export * from "./clients/doppler/doppler-connection-service";
export * from "./clients/external-infisical/external-infisical-connection-fns";
export * from "./clients/external-infisical/external-infisical-connection-service";
export * from "./clients/f5-big-ip/f5-big-ip-connection-fns";
export * from "./clients/fireworks/fireworks-connection-fns";
export * from "./clients/fireworks/fireworks-connection-service";
export * from "./clients/flyio/flyio-connection-fns";
export * from "./clients/flyio/flyio-connection-service";
export * from "./clients/gcp/gcp-connection-auth-deps";
export * from "./clients/gcp/gcp-connection-errors";
export * from "./clients/gcp/gcp-connection-fns";
export * from "./clients/gcp/gcp-connection-service";
export * from "./clients/github-radar/github-radar-connection-fns";
export * from "./clients/github-radar/github-radar-connection-service";
export * from "./clients/github/github-connection-fns";
export * from "./clients/github/github-connection-service";
export * from "./clients/gitlab/gitlab-connection-fns";
export * from "./clients/gitlab/gitlab-connection-service";
export * from "./clients/godaddy/godaddy-connection-errors";
export * from "./clients/godaddy/godaddy-connection-fns";
export * from "./clients/hasura-cloud/hasura-cloud-connection-fns";
export * from "./clients/hasura-cloud/hasura-cloud-connection-service";
export * from "./clients/hc-vault/hc-vault-connection-fns";
export * from "./clients/hc-vault/hc-vault-connection-service";
export * from "./clients/heroku/heroku-connection-fns";
export * from "./clients/heroku/heroku-connection-service";
export * from "./clients/humanitec/humanitec-connection-fns";
export * from "./clients/humanitec/humanitec-connection-service";
export * from "./clients/imperva/imperva-connection-fns";
export * from "./clients/imperva/imperva-connection-service";
export * from "./clients/incident-io/incident-io-connection-fns";
export * from "./clients/jenkins/jenkins-connection-fns";
export * from "./clients/jenkins/jenkins-connection-service";
export * from "./clients/jira/jira-ai-tools";
export * from "./clients/jira/jira-connection-fns";
export * from "./clients/keeper/keeper-connection-fns";
export * from "./clients/keeper/keeper-connection-service";
export * from "./clients/kemp-loadmaster/kemp-loadmaster-connection-fns";
export * from "./clients/kemp-loadmaster/kemp-loadmaster-connection-service";
export * from "./clients/kubernetes/kubernetes-connection-fns";
export * from "./clients/laravel-forge/laravel-forge-connection-fns";
export * from "./clients/laravel-forge/laravel-forge-connection-service";
export * from "./clients/ldap/ldap-connection-fns";
export * from "./clients/ldap/ldap-connection-service";
export * from "./clients/ldap/ldap-directory-fns";
export * from "./clients/linear/linear-ai-tools";
export * from "./clients/linear/linear-connection-fns";
export * from "./clients/litellm/litellm-connection-fns";
export * from "./clients/litellm/litellm-connection-service";
export * from "./clients/microsoft-intune/microsoft-intune-connection-fns";
export * from "./clients/mongodb/mongodb-connection-fns";
export * from "./clients/mssql/mssql-connection-fns";
export * from "./clients/mysql/mysql-connection-fns";
export * from "./clients/netlify/netlify-connection-fns";
export * from "./clients/netlify/netlify-connection-public-client";
export * from "./clients/netlify/netlify-connection-service";
export * from "./clients/netscaler/netscaler-connection-fns";
export * from "./clients/northflank/northflank-connection-fns";
export * from "./clients/northflank/northflank-connection-service";
export * from "./clients/nutanix-prism-central/nutanix-prism-central-connection-fns";
export * from "./clients/nutanix-prism-central/nutanix-prism-central-connection-service";
export * from "./clients/octopus-deploy/octopus-deploy-connection-fns";
export * from "./clients/octopus-deploy/octopus-deploy-connection-service";
export * from "./clients/okta/okta-connection-fns";
export * from "./clients/okta/okta-connection-service";
export * from "./clients/ona/ona-connection-fns";
export * from "./clients/ona/ona-connection-service";
export * from "./clients/open-router/open-router-connection-fns";
export * from "./clients/open-router/open-router-connection-service";
export * from "./clients/openai/openai-connection-fns";
export * from "./clients/openai/openai-connection-service";
export * from "./clients/ovh/ovh-connection-fns";
export * from "./clients/palo-alto-networks/palo-alto-networks-connection-fns";
export * from "./clients/palo-alto-networks/palo-alto-networks-connection-service";
export * from "./clients/portainer/portainer-connection-fns";
export * from "./clients/portainer/portainer-connection-service";
export * from "./clients/postgres/postgres-connection-fns";
export * from "./clients/powerdns/powerdns-connection-fns";
export * from "./clients/powerdns/powerdns-connection-service";
export * from "./clients/provider-connection-services";
export * from "./clients/qovery/qovery-connection-fns";
export * from "./clients/qovery/qovery-connection-service";
export * from "./clients/railway/railway-connection-fns";
export * from "./clients/railway/railway-connection-public-client";
export * from "./clients/railway/railway-connection-service";
export * from "./clients/redfish/redfish-connection-fns";
export * from "./clients/redis/redis-connection-fns";
export * from "./clients/render/render-connection-fns";
export * from "./clients/render/render-connection-service";
export * from "./clients/rfc2136/rfc2136-connection-fns";
export * from "./clients/rundeck/rundeck-connection-fns";
export * from "./clients/rundeck/rundeck-connection-service";
export * from "./clients/s3-compatible/s3-compatible-connection-fns";
export * from "./clients/salesforce/salesforce-connection-fns";
export * from "./clients/salesforce/salesforce-connection-service";
export * from "./clients/sentinelone/sentinelone-connection-fns";
export * from "./clients/servicenow/servicenow-connection-fns";
export * from "./clients/shared-azure/azure-managed-identity-fns";
export * from "./clients/shared-azure/generate-client-assertion";
export * from "./clients/shared-sql/sql-connection-fns";
export * from "./clients/smb/smb-connection-fns";
export * from "./clients/snowflake/snowflake-connection-fns";
export * from "./clients/snowflake/snowflake-connection-service";
export * from "./clients/spacelift/spacelift-connection-fns";
export * from "./clients/spacelift/spacelift-connection-service";
export * from "./clients/ssh/ssh-connection-fns";
export * from "./clients/ssh/ssh-host-key-fns";
export * from "./clients/stripe/stripe-connection-fns";
export * from "./clients/stripe/stripe-connection-public-client";
export * from "./clients/supabase/supabase-connection-fns";
export * from "./clients/supabase/supabase-connection-public-client";
export * from "./clients/supabase/supabase-connection-service";
export * from "./clients/teamcity/teamcity-connection-fns";
export * from "./clients/teamcity/teamcity-connection-service";
export * from "./clients/terraform-cloud/terraform-cloud-connection-fns";
export * from "./clients/terraform-cloud/terraform-cloud-connection-service";
export * from "./clients/travis-ci/travis-ci-connection-fns";
export * from "./clients/travis-ci/travis-ci-connection-service";
export * from "./clients/trigger-dev/trigger-dev-connection-fns";
export * from "./clients/trigger-dev/trigger-dev-connection-service";
export * from "./clients/ultradns/ultradns-connection-fns";
export * from "./clients/ultradns/ultradns-connection-service";
export * from "./clients/venafi-tpp/venafi-tpp-connection-fns";
export * from "./clients/venafi/venafi-connection-fns";
export * from "./clients/venafi/venafi-connection-service";
export * from "./clients/vercel/vercel-connection-fns";
export * from "./clients/vercel/vercel-connection-service";
export * from "./clients/windmill/windmill-connection-fns";
export * from "./clients/windmill/windmill-connection-service";
export * from "./clients/winrm/winrm-connection-fns";
export * from "./clients/zabbix/zabbix-connection-fns";
export * from "./clients/zabbix/zabbix-connection-service";
export * from "./clients/zerossl/zerossl-connection-errors";
export * from "./clients/zerossl/zerossl-connection-fns";
export * from "./services/app-connections/app-connection-concurrency-fns";
export * from "./services/app-connections/service";
export * from "./services/connection-access/service";
export * from "./services/credential-rotation-worker/service";
export * from "./services/credential-rotation/app-connection-credential-rotation-fns";
export * from "./services/credential-rotation/service";
export * from "./services/dependencies";
export * from "./services/helpers/decrypt-app-connection";
export * from "./services/helpers/enterprise-app-check";
export * from "./services/helpers/legacy-ports";
export * from "./router/1password-connection-router";
export * from "./router/adcs-connection-router";
export * from "./router/anthropic-connection-router";
export * from "./router/app-connection-endpoints";
export * from "./router/app-connection-router";
export * from "./router/auth0-connection-router";
export * from "./router/aws-connection-router";
export * from "./router/azure-adcs-connection-router";
export * from "./router/azure-app-configuration-connection-router";
export * from "./router/azure-blob-storage-connection-router";
export * from "./router/azure-client-secrets-connection-router";
export * from "./router/azure-devops-connection-router";
export * from "./router/azure-dns-connection-router";
export * from "./router/azure-entra-id-connection-router";
export * from "./router/azure-key-vault-connection-router";
export * from "./router/bitbucket-connection-router";
export * from "./router/buildkite-connection-router";
export * from "./router/camunda-connection-router";
export * from "./router/checkly-connection-router";
export * from "./router/circleci-connection-router";
export * from "./router/clickhouse-connection-router";
export * from "./router/cloud-66-connection-router";
export * from "./router/cloudflare-connection-router";
export * from "./router/convex-connection-router";
export * from "./router/coolify-connection-router";
export * from "./router/databricks-connection-router";
export * from "./router/datadog-connection-router";
export * from "./router/daytona-connection-router";
export * from "./router/dbt-connection-router";
export * from "./router/devin-connection-router";
export * from "./router/digicert-connection-router";
export * from "./router/digital-ocean-connection-router";
export * from "./router/dns-made-easy-connection-router";
export * from "./router/doppler-connection-router";
export * from "./router/external-infisical-connection-router";
export * from "./router/f5-big-ip-connection-router";
export * from "./router/fireworks-connection-router";
export * from "./router/flyio-connection-router";
export * from "./router/gcp-connection-router";
export * from "./router/github-connection-router";
export * from "./router/github-radar-connection-router";
export * from "./router/gitlab-connection-router";
export * from "./router/godaddy-connection-router";
export * from "./router/hasura-cloud-connection-router";
export * from "./router/hc-vault-connection-router";
export * from "./router/heroku-connection-router";
export * from "./router/humanitec-connection-router";
export * from "./router/imperva-connection-router";
export * from "./router/incident-io-connection-router";
export * from "./router/index";
export * from "./router/jenkins-connection-router";
export * from "./router/jira-connection-router";
export * from "./router/keeper-connection-router";
export * from "./router/kemp-loadmaster-connection-router";
export * from "./router/kubernetes-connection-router";
export * from "./router/laravel-forge-connection-router";
export * from "./router/ldap-connection-router";
export * from "./router/linear-connection-router";
export * from "./router/litellm-connection-router";
export * from "./router/microsoft-intune-connection-router";
export * from "./router/mongodb-connection-router";
export * from "./router/mssql-connection-router";
export * from "./router/mysql-connection-router";
export * from "./router/netlify-connection-router";
export * from "./router/netscaler-connection-router";
export * from "./router/northflank-connection-router";
export * from "./router/nutanix-prism-central-connection-router";
export * from "./router/octopus-deploy-connection-router";
export * from "./router/okta-connection-router";
export * from "./router/ona-connection-router";
export * from "./router/open-router-connection-router";
export * from "./router/openai-connection-router";
export * from "./router/ovh-connection-router";
export * from "./router/palo-alto-networks-connection-router";
export * from "./router/portainer-connection-router";
export * from "./router/postgres-connection-router";
export * from "./router/powerdns-connection-router";
export * from "./router/qovery-connection-router";
export * from "./router/railway-connection-router";
export * from "./router/redfish-connection-router";
export * from "./router/redis-connection-router";
export * from "./router/render-connection-router";
export * from "./router/rfc2136-connection-router";
export * from "./router/rundeck-connection-router";
export * from "./router/s3-compatible-connection-router";
export * from "./router/salesforce-connection-router";
export * from "./router/sentinelone-connection-router";
export * from "./router/servicenow-connection-router";
export * from "./router/smb-connection-router";
export * from "./router/snowflake-connection-router";
export * from "./router/spacelift-connection-router";
export * from "./router/ssh-connection-router";
export * from "./router/stripe-connection-router";
export * from "./router/supabase-connection-router";
export * from "./router/teamcity-connection-router";
export * from "./router/terraform-cloud-router";
export * from "./router/travis-ci-connection-router";
export * from "./router/trigger-dev-connection-router";
export * from "./router/types";
export * from "./router/ultradns-connection-router";
export * from "./router/venafi-connection-router";
export * from "./router/venafi-tpp-connection-router";
export * from "./router/vercel-connection-router";
export * from "./router/windmill-connection-router";
export * from "./router/winrm-connection-router";
export * from "./router/zabbix-connection-router";
export * from "./router/zerossl-connection-router";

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
  inAppNotificationService: TInAppNotificationService;
  gateway: TGatewayServices;
};

const QUEUE_ROTATIONS_CRON = CronJobName.AppConnectionCredentialRotationQueueRotations;

export class AppConnectionsModule {
  readonly appConnectionsService: TAppConnectionsService;

  readonly connectionAccessService: TConnectionAccessService;

  readonly providerRegistry: ConnectionProviderRegistry;

  private readonly credentialRotationWorkerService: CredentialRotationWorkerService;

  private readonly legacyPorts = new LegacyPorts();

  private providerServices?: TProviderConnectionServices;

  constructor(private readonly deps: TAppConnectionsDeps) {
    const { db } = deps;
    const stores = {
      appConnectionStore: new AppConnectionStore(poolStoreConnection(db)),
      connectionUsageStore: new ConnectionUsageStore(poolStoreConnection(db)),
      credentialRotationStore: new CredentialRotationStore(poolStoreConnection(db))
    };
    const transactionRunner = new TransactionRunner<TAppConnectionsStores>(db, (trx, locks) => ({
      appConnectionStore: new AppConnectionStore(singleStoreConnection(trx)),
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
      CREDENTIAL_ROTATION_PROVIDERS
    );
    this.providerRegistry = new ConnectionProviderRegistry({
      instanceConfigService: deps.instanceConfigService,
      kmsDataKeyService: deps.kmsDataKeyService,
      keyStore: deps.keyStore,
      gateway: deps.gateway,
      legacyPorts: this.legacyPorts
    });
    this.connectionAccessService = new ConnectionAccessService(
      stores.appConnectionStore,
      transactionRunner,
      deps.orgPermissionService,
      deps.projectPermissionService,
      deps.projectsService,
      deps.kmsDataKeyService,
      deps.licenseService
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
      this.providerRegistry,
      deps.gateway,
      this.legacyPorts
    );
    this.credentialRotationWorkerService = new CredentialRotationWorkerService(
      stores.credentialRotationStore,
      credentialRotationService,
      deps.queueService,
      deps.mailer,
      deps.inAppNotificationService,
      this.legacyPorts
    );
  }

  // The GitHub App, identity and OIDC issuer services are built after the domains, so
  // server/routes/index.ts hands them in here, once. start() refuses to run without it.
  registerLegacyPorts(ports: TAppConnectionsLegacyPorts): void {
    this.legacyPorts.register(ports);
    this.providerServices = buildProviderConnectionServices({
      connect: (provider, connectionId, actor) => this.connectionAccessService.connect(provider, connectionId, actor),
      connectionAccessService: this.connectionAccessService,
      kmsDataKeyService: this.deps.kmsDataKeyService,
      instanceConfigService: this.deps.instanceConfigService,
      licenseService: this.deps.licenseService,
      keyStore: this.deps.keyStore,
      gateway: this.deps.gateway,
      legacyPorts: ports
    });
  }

  get providerConnectionServices(): TProviderConnectionServices {
    if (!this.providerServices) throw new Error("AppConnectionsModule.registerLegacyPorts has not been called");
    return this.providerServices;
  }

  // Call once at boot.
  start(): void {
    this.legacyPorts.assertRegistered();
    const { queueService, cronJob } = this.deps;
    const appCfg = getConfig();

    if (appCfg.isRotationDevelopmentMode) {
      logger.warn("App Connection Credential Rotation is in development mode.");
    }

    queueService.start(CredentialRotationQueues.rotate, (job) => this.credentialRotationWorkerService.rotate(job));

    queueService.start(CredentialRotationQueues.schedule, async (job) => {
      if (job.name === CredentialRotationQueues.queueRotationsJob) {
        await this.credentialRotationWorkerService.queueDueRotations();
      } else if (job.name === CredentialRotationQueues.sendNotificationJob) {
        await this.credentialRotationWorkerService.sendFailureNotification(
          job.data as TAppConnectionCredentialRotationSendNotificationJobPayload
        );
      }
    });

    cronJob.register({
      name: QUEUE_ROTATIONS_CRON,
      pattern: appCfg.isRotationDevelopmentMode ? "* * * * *" : "0 0 * * *",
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
