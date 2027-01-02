import type { ClickHouseClient } from "@clickhouse/client";
import type { Knex } from "knex";

import { TDbClient } from "@app/db";
import { ProjectType } from "@app/db/schemas";
import { KeyStoreTtls } from "@app/keystore/keystore";
import { getOriginalConfig, TEnvConfig } from "@app/lib/config/env";
import { startLocalRefresh } from "@app/lib/cron/local-refresh";
import { crypto } from "@app/lib/crypto/cryptography";

import { AgentVaultEeModule, AgentVaultProjectRoles } from "./agent-vault/agent-vault/ee/module";
import { CertManagerModule } from "./certificates/cert-manager/ce/module";
import { CertManagerEeModule } from "./certificates/cert-manager/ee/module";
import { CodeSigningModule } from "./certificates/code-signing/ce/module";
import { iacBuiltInRoles, IacManagementEeModule, iacProjectRoles } from "./iac/iac-management/ee/module";
import { KmsModule, kmsProjectRoles } from "./kms/kms/ce/module";
import { TDomainCron, TDomainQueue } from "./lib/jobs";
import { TDomainKeyStore } from "./lib/key-store";
import { TDomainMailer } from "./lib/mail";
import { PamModule, PamProjectRoles } from "./pam/pam/ce/module";
import { PamEeModule } from "./pam/pam/ee/module";
import { AccessControlModule } from "./platform/access-control/ce/module";
import { AccessControlEeModule } from "./platform/access-control/ee/module";
import { AiModule } from "./platform/ai/ce/module";
import { AlertingModule } from "./platform/alerting/ce/module";
import { AppConnectionsModule } from "./platform/app-connections/ce/module";
import { ApprovalsModule } from "./platform/approvals/ce/module";
import { AuditLogCoreModule } from "./platform/audit-log-core/ce/module";
import { AuditLogStorageEeModule } from "./platform/audit-log-storage/ee/module";
import { BillingEeModule } from "./platform/billing/ee/module";
import { BlocklistEeModule } from "./platform/blocklist/ee/module";
import { EventsModule } from "./platform/events/ce/module";
import { GatewayEeModule } from "./platform/gateway/ee/module";
import { InAppNotificationsModule } from "./platform/in-app-notifications/ce/module";
import { InstanceConfigCoreModule } from "./platform/instance-config-core/ce/module";
import { KmsCoreModule } from "./platform/kms-core/ce/module";
import { ExternalKmsEeModule } from "./platform/kms-core/ee/external-kms-module";
import {
  defaultExternalKmsProviders,
  KmsCoreEeModule,
  standaloneExternalKmsProviders,
  TExternalKmsProviders
} from "./platform/kms-core/ee/module";
import { InstanceFeature, LicenseModule, PlanFeature } from "./platform/license/ce/module";
import { LicenseEeModule } from "./platform/license/ee/module";
import { MachineIdentitiesModule } from "./platform/machine-identities/ce/module";
import { MachineIdentitiesEeModule } from "./platform/machine-identities/ee/module";
import { OauthServerModule } from "./platform/oauth-server/ce/module";
import { OrgManagementModule } from "./platform/org-management/ce/module";
import { OrgManagementEeModule } from "./platform/org-management/ee/module";
import { OrganizationsModule } from "./platform/organizations/ce/module";
import { OrganizationsEeModule } from "./platform/organizations/ee/module";
import {
  ProjectManagementModule,
  ProjectMemberRules,
  ProjectProductPolicy
} from "./platform/project-management/ce/module";
import { ProjectManagementEeModule } from "./platform/project-management/ee/module";
import { ProjectsModule, TProjectAccessListener } from "./platform/projects/ce/module";
import { ResourceAuthEeModule } from "./platform/resource-auth/ee/module";
import { TCurrentOrgName, TelemetryCoreModule } from "./platform/telemetry-core/ce/module";
import { TelemetryReportingModule } from "./platform/telemetry-reporting/ce/module";
import { UserAccountsModule } from "./platform/user-accounts/ce/module";
import { UserAccountsEeModule } from "./platform/user-accounts/ee/module";
import { UserFederationModule } from "./platform/user-federation/ce/module";
import { UserFederationEeModule } from "./platform/user-federation/ee/module";
import { WorkflowIntegrationsModule } from "./platform/workflow-integrations/ce/module";
import { SecretsModule } from "./secrets-manager/secrets/ce/module";

type TKmsCoreEnvConfig = Pick<
  TEnvConfig,
  | "ENCRYPTION_KEY"
  | "ROOT_ENCRYPTION_KEY"
  | "KMS_ROOT_KEY_RETENTION_DAYS"
  | "isHsmConfigured"
  | "HSM_PIN"
  | "HSM_SLOT"
  | "HSM_LIB_PATH"
  | "HSM_KEY_LABEL"
>;

export type TDomainDeps = {
  db: TDbClient;
  // A separate database for audit logs, when one is configured.
  auditLogDb?: TDbClient;
  clickhouse: ClickHouseClient | null;
  keyStore: TDomainKeyStore;
  mailer: TDomainMailer;
  queueService: TDomainQueue;
  cronJob: TDomainCron;
  envConfig: Pick<
    TEnvConfig,
    | "LICENSE_KEY"
    | "LICENSE_KEY_OFFLINE"
    | "LICENSE_SERVER_V2_SERVICE_KEY"
    | "LICENSE_SERVER_URL"
    | "INTERNAL_REGION"
    | "isCloud"
    | "isDevelopmentMode"
    | "ALLOW_INTERNAL_IP_CONNECTIONS"
    | "SITE_URL"
    | "MCP_SERVER_URL"
    | "isSmtpConfigured"
    | "isProductionMode"
    | "isTestMode"
    | "isRotationDevelopmentMode"
    | "isSecondaryInstance"
    | "ALERT_WEBHOOK_ALLOW_HTTP"
    | "ALERT_WEBHOOK_ALLOW_INTERNAL_IP"
    | "EXTERNAL_KMS_ALLOW_INTERNAL_IP"
    | "isGeneralWorkerRunModeEnabled"
    | "OTEL_TELEMETRY_COLLECTION_ENABLED"
    | "CLICKHOUSE_AUDIT_LOG_ENABLED"
    | "DISABLE_AUDIT_LOG_GENERATION"
    | "CLICKHOUSE_AUDIT_LOG_TABLE_NAME"
    | "CLICKHOUSE_AUDIT_LOG_INSERT_SETTINGS"
    | "JWT_REFRESH_LIFETIME"
    | "JWT_AUTH_LIFETIME"
    | "JWT_MFA_LIFETIME"
    | "AUTH_SECRET"
    | "SALT_ROUNDS"
    | "JWT_SIGNUP_LIFETIME"
    | "CAPTCHA_SECRET"
    | "CAPTCHA_SITE_KEY"
    | "PYLON_API_KEY"
    | "SECRETS_ACTIVATION_ORG_MAX_AGE_MONTHS"
    | "SECRETS_ACTIVATION_ORG_MAX_MEMBERS"
    | "MAX_MACHINE_IDENTITY_TOKEN_AGE"
    | "LEGACY_IDENTITY_ACCESS_TOKEN_EXPIRATION_ENFORCED_AT"
    | "IDENTITY_TLS_CERT_AUTH_CLIENT_CERTIFICATE_HEADER_KEY"
    | "IDENTITY_TLS_CERT_AUTH_CLIENT_CERTIFICATE_CHAIN_HEADER_KEY"
    | "AUDIT_LOG_STREAMS_ENABLED"
    | "AUDIT_LOG_STREAM_ALLOW_INTERNAL_IP"
    | "NODE_ENV"
    | "isDailyResourceCleanUpDevelopmentMode"
    | "INFISICAL_CLOUD"
    | "INFISICAL_DEDICATED"
    | "INFISICAL_PLATFORM_VERSION"
    | "TELEMETRY_ENABLED"
    | "POSTHOG_HOST"
    | "POSTHOG_PROJECT_API_KEY"
    | "LOOPS_API_KEY"
    | "HUBSPOT_PORTAL_ID"
    | "HUBSPOT_SIGNUP_FORM_ID"
  > &
    TKmsCoreEnvConfig;
  // Gets each actor's project access as it resolves, feeding the request's audit context.
  onProjectAccess?: TProjectAccessListener;
  // The name of the org the current request is for. Domains can't read the request context themselves.
  currentOrgName?: TCurrentOrgName;
};

const kmsCoreEnv = (envConfig: TKmsCoreEnvConfig) => ({
  ENCRYPTION_KEY: envConfig.ENCRYPTION_KEY,
  ROOT_ENCRYPTION_KEY: envConfig.ROOT_ENCRYPTION_KEY,
  KMS_ROOT_KEY_RETENTION_DAYS: envConfig.KMS_ROOT_KEY_RETENTION_DAYS,
  isHsmConfigured: envConfig.isHsmConfigured
});

// EE module first: the HSM may be what unwraps the root key.
const buildKmsCore = async ({
  db,
  readKnex,
  envConfig,
  isHsmEntitled,
  externalKmsProviders,
  keyStore,
  skipRotationState
}: {
  db: TDbClient;
  readKnex: () => Knex;
  envConfig: TKmsCoreEnvConfig;
  isHsmEntitled: () => boolean;
  externalKmsProviders: TExternalKmsProviders;
  keyStore?: TDomainKeyStore;
  skipRotationState?: boolean;
}) => {
  const kmsCoreEe = await KmsCoreEeModule.create({
    hsmConfig: envConfig,
    isHsmEntitled,
    providers: externalKmsProviders
  });
  const kmsCore = await KmsCoreModule.create({
    db,
    readKnex,
    env: kmsCoreEnv(envConfig),
    originalEnv: skipRotationState ? undefined : getOriginalConfig(),
    hooks: kmsCoreEe.hooks,
    keyStore,
    skipRotationState
  });
  return { kmsCoreEe, kmsCore };
};

// KMS Core for migrations and seed scripts. Every query runs on `db` (in a migration, its own transaction) and only
// the root key loads, since historical migrations predate rotation state. HSM counts as entitled: the license isn't
// read yet.
export const startStandaloneKmsCore = async ({
  db,
  envConfig
}: {
  db: Knex;
  envConfig: TKmsCoreEnvConfig;
}): Promise<KmsCoreModule> => {
  const { kmsCore } = await buildKmsCore({
    db,
    readKnex: () => db,
    envConfig,
    isHsmEntitled: () => true,
    externalKmsProviders: standaloneExternalKmsProviders(),
    skipRotationState: true
  });
  return kmsCore;
};

// Code outside a domain never imports ee/ directly, so EE stuff goes through here.
export * from "./platform/app-connections/ee/module";
export { registerEmailDomainRouter } from "./platform/organizations/ee/module";
export type { TEmailDomainService } from "./platform/organizations/ee/module";
export {
  registerOrgGroupRouter,
  registerOrgRoleRouter,
  registerSubOrgRouter,
  registerUserGroupMemberRouter
} from "./platform/org-management/ee/module";
export type { TSubOrgService } from "./platform/org-management/ee/module";

export {
  InfisicalProjectTemplate,
  registerDeprecatedProjectRoleRouter,
  registerDeprecatedProjectRoleV2Router,
  registerIdentityProjectPrivilegeV2Router,
  registerProjectKmsRouter,
  registerProjectPermissionsRouter,
  registerProjectRoleRouter,
  registerProjectTemplateRouter,
  registerUserProjectPrivilegeRouter
} from "./platform/project-management/ee/module";
export type {
  TProjectPrivilegeService,
  TProjectTemplateForProject,
  TProjectTemplateService
} from "./platform/project-management/ee/module";

export {
  IAC_JOB_TOKEN_HEADER,
  IacRun,
  IacRunKind,
  IacRunStatus,
  IacRunTrigger,
  IacVcsConnection,
  registerIacExecutorRouter,
  registerIacRouter,
  registerIacWebhookRouter
} from "./iac/iac-management/ee/module";
export type {
  TIacExecutorService,
  TIacIntegrations,
  TIacRouterServices,
  TIacRunService,
  TIacStackService,
  TIacVcsConnectionService,
  TIacProjectSettingsService
} from "./iac/iac-management/ee/module";
// Billing is EE only, with no ce/module, so routes/index.ts reaches its routers here.
export { registerBillingRouter } from "./platform/billing/ee/router/billing-router";
export { registerOrgPlanRouter } from "./platform/billing/ee/router/org-plan-router";
// Blocklist is EE only too; the auth middleware checks every request against it.
export { BlockScope } from "./platform/blocklist/ee/module";
export type { TBlocklistService } from "./platform/blocklist/ee/module";

// User Federation's pure helper for the machine-identity LDAP code, which never imports ee/.
export { isValidLdapFilter } from "./platform/user-federation/ee/module";
// User Federation's SSO config enums and audit fields, for the SAML seed and the audit log catalog test.
export { IdpMfaSignal, SamlProviders } from "./platform/user-federation/ee/module";
export type { TLdapConfigAuditFields, TSamlConfigAuditFields } from "./platform/user-federation/ee/module";
// User Federation's EE routers, for the same reason as Organizations'.
export {
  githubOrgSyncSignInHook,
  registerGithubOrgSyncConfigRouter,
  registerLdapConfigRouter,
  registerLdapSignInRouter,
  registerOidcConfigRouter,
  registerOidcSignInRouter,
  registerSamlConfigRouter,
  registerSamlSignInRouter,
  registerScimRouter,
  registerScimTokenRouter,
  ScimEventType
} from "./platform/user-federation/ee/module";
export type {
  TLdapClient,
  TLdapLoginConfig,
  TScimService,
  TSsoSignUpTelemetry
} from "./platform/user-federation/ee/module";

// Gateway's EE routers, for the same reason as Organizations'.
export {
  registerGatewayPoolRouter,
  registerGatewayV2Router,
  registerGatewayV3Router,
  registerRelayV1Router,
  registerRelayV2Router
} from "./platform/gateway/ee/module";
export type { TCliReleaseReader, TResourceLoginTelemetry } from "./platform/gateway/ee/module";
// Machine Identities' EE router, for the same reason as Organizations'.
export { registerIdentityTemplateRouter } from "./platform/machine-identities/ee/module";
// Audit Log Storage is EE only; the daily notification cron runs its volume alert, the MCP server reads logs and
// checks their secret filters, the queue types its flush job, Insights and audit reports count logs, recording reads
// the event-class settings and PAM session activity goes straight to streams.
export type {
  TAuditLogAnalyticsService,
  TAuditLogQueryService,
  TAuditLogStorageService,
  TAuditRecordingSettings,
  TAuditRecordingSettingsService,
  TStreamActivityTarget,
  TStreamEventService,
  TStreamFlushJob
} from "./platform/audit-log-storage/ee/module";
export { AuditLogFilter } from "./platform/audit-log-storage/ee/module";
// Audit Log Storage's routers, for the same reason as Organizations'.
export {
  AUDIT_LOG_STREAM_REGISTER_ROUTER_MAP,
  registerAuditLogAiFilterRouter,
  registerAuditLogStreamRouter,
  registerDeprecatedProjectAuditLogRouter,
  registerOrgAuditLogRouter,
  registerProjectAuditLogSettingsRouter
} from "./platform/audit-log-storage/ee/module";
export type {
  TAuditLogAiFilterRouterServices,
  TAuditLogRouterServices,
  TAuditLogStreamRouterServices
} from "./platform/audit-log-storage/ee/module";

// PAM's session activity event, for the export job that builds it from recording chunks.
export {
  PamSessionActivityEvent,
  PamSessionActivityEventType,
  PamSessionActivitySkipReason
} from "./pam/pam/ee/module";
export type { TPamSessionActivityEventRecord, TPamSessionActivitySession } from "./pam/pam/ee/module";

// Only file outside a domain that imports ee/.
export const createDomains = async (deps: TDomainDeps) => {
  // Foundations first. One never takes a domain built after it: those hand it what it needs in a register call.

  const events = new EventsModule({
    db: deps.db,
    queueService: deps.queueService,
    cronJob: deps.cronJob,
    isSecondaryInstance: deps.envConfig.isSecondaryInstance,
    isGeneralWorkerRunModeEnabled: deps.envConfig.isGeneralWorkerRunModeEnabled,
    isTelemetryEnabled: deps.envConfig.OTEL_TELEMETRY_COLLECTION_ENABLED
  });

  const inAppNotifications = new InAppNotificationsModule({ db: deps.db, queueService: deps.queueService });

  // Built right after Events: any domain may record audit logs through it.
  const isClickHouseAuditLogEnabled = Boolean(deps.clickhouse && deps.envConfig.CLICKHOUSE_AUDIT_LOG_ENABLED);
  const auditLogCore = new AuditLogCoreModule({
    keyStore: deps.keyStore,
    useTimeOrderedIds: isClickHouseAuditLogEnabled,
    isGenerationDisabled: deps.envConfig.DISABLE_AUDIT_LOG_GENERATION
  });

  const licenseEe = new LicenseEeModule({
    envConfig: deps.envConfig,
    instanceOrgs: OrganizationsModule.instanceOrgReader(deps.db)
  });
  const license = await LicenseModule.create({
    keyStore: deps.keyStore,
    queueService: deps.queueService,
    cronJob: deps.cronJob,
    isProductionMode: deps.envConfig.isProductionMode,
    startLocalRefresh,
    licensePolicyService: licenseEe.licensePolicyService,
    licenseServer: licenseEe.licenseServerClient
  });

  // Before KMS Core writes the root key on a fresh instance: an unlicensed FIPS instance must refuse to boot before
  // anything gets wrapped with its FIPS-format key.
  crypto.verifyFipsLicense(license.licenseService.getInstanceEntitlements().has(InstanceFeature.Fips));

  // After License: the EE edition reads the HSM entitlement from it.
  // One set for both: using an external key and managing it share the Azure token cache inside.
  const externalKmsProviders = defaultExternalKmsProviders({
    allowPrivateVaultAddresses: deps.envConfig.EXTERNAL_KMS_ALLOW_INTERNAL_IP
  });
  const { kmsCoreEe, kmsCore } = await buildKmsCore({
    db: deps.db,
    readKnex: () => deps.db.replicaNode(),
    envConfig: deps.envConfig,
    isHsmEntitled: () => license.licenseService.getInstanceEntitlements().plan().has(PlanFeature.Hsm),
    externalKmsProviders,
    keyStore: deps.keyStore
  });
  const externalKms = new ExternalKmsEeModule({
    db: deps.db,
    readKnex: () => deps.db.replicaNode(),
    kmsDataKeyService: kmsCore.kmsDataKeyService,
    providers: externalKmsProviders
  });

  const resourceAuthEe = new ResourceAuthEeModule({
    db: deps.db,
    kmsDataKeyService: kmsCore.kmsDataKeyService,
    envConfig: deps.envConfig
  });

  const instanceConfigCore = await InstanceConfigCoreModule.create({
    db: deps.db,
    keyStore: deps.keyStore,
    kmsRootKeyService: kmsCore.kmsRootKeyService,
    // A copy taken at boot: the values an admin can override are parsed from it, overrides on top.
    processEnv: { ...process.env }
  });

  const blocklist = await BlocklistEeModule.create({
    licenseBlocklist: licenseEe.licenseServerClient,
    isCloud: deps.envConfig.isCloud,
    startLocalRefresh
  });

  const accessControl = new AccessControlModule({
    db: deps.db,
    keyStore: deps.keyStore,
    eventEmitterService: events.eventEmitterService,
    // Marker off in tests so a grant change shows up on the very next request.
    cacheMarkerTtlSeconds: deps.envConfig.isTestMode ? 0 : undefined
  });
  const accessControlEe = new AccessControlEeModule({ db: deps.db });
  const organizations = new OrganizationsModule({
    db: deps.db,
    actorGrantsService: accessControl.actorGrantsService,
    roleService: accessControl.roleService,
    groupService: accessControl.groupService,
    membershipService: accessControl.membershipService,
    licenseService: license.licenseService,
    eventEmitterService: events.eventEmitterService,
    defaultUserTokenExpiration: deps.envConfig.JWT_REFRESH_LIFETIME,
    actorOrgCacheTtlSeconds: deps.envConfig.isTestMode ? 0 : undefined
  });
  const { organizationsService } = organizations;
  const organizationsEe = new OrganizationsEeModule({
    db: deps.db,
    orgPermissionService: organizations.orgPermissionService,
    licenseService: license.licenseService,
    membershipService: accessControl.membershipService
  });
  const telemetryCore = new TelemetryCoreModule({
    keyStore: deps.keyStore,
    cronJob: deps.cronJob,
    licenseService: license.licenseService,
    instanceConfigService: instanceConfigCore.instanceConfigService,
    organizationsService,
    emailDomainService: organizationsEe.emailDomainService,
    currentOrgName: deps.currentOrgName ?? (() => undefined),
    config: {
      isTelemetryEnabled: deps.envConfig.TELEMETRY_ENABLED,
      isProductionMode: deps.envConfig.isProductionMode,
      isInfisicalCloud: deps.envConfig.INFISICAL_CLOUD,
      isDedicated: deps.envConfig.INFISICAL_DEDICATED,
      region: deps.envConfig.INTERNAL_REGION,
      siteUrl: deps.envConfig.SITE_URL,
      postHog: { apiKey: deps.envConfig.POSTHOG_PROJECT_API_KEY, host: deps.envConfig.POSTHOG_HOST },
      loopsApiKey: deps.envConfig.LOOPS_API_KEY,
      hubSpot: { portalId: deps.envConfig.HUBSPOT_PORTAL_ID, signupFormId: deps.envConfig.HUBSPOT_SIGNUP_FORM_ID }
    }
  });
  const userAccounts = new UserAccountsModule({
    db: deps.db,
    keyStore: deps.keyStore,
    actorContextService: organizations.actorContextService,
    membershipService: accessControl.membershipService,
    groupService: accessControl.groupService,
    orgPermissionService: organizations.orgPermissionService,
    organizationsService,
    ssoSessionService: organizations.ssoSessionService,
    instanceConfigService: instanceConfigCore.instanceConfigService,
    inAppNotificationService: inAppNotifications.inAppNotificationService,
    eventEmitterService: events.eventEmitterService,
    licenseService: license.licenseService,
    mailer: deps.mailer,
    managedEmailPolicy: organizationsEe.emailDomainService,
    emailDomainOwnership: organizationsEe.emailDomainService,
    ssoEnforcedDomains: organizationsEe.emailDomainService,
    secretsActivation: {
      orgMaxAgeMonths: deps.envConfig.SECRETS_ACTIVATION_ORG_MAX_AGE_MONTHS,
      orgMaxMembers: deps.envConfig.SECRETS_ACTIVATION_ORG_MAX_MEMBERS
    },
    sessions: {
      authSecret: deps.envConfig.AUTH_SECRET,
      accessTokenLifetime: deps.envConfig.JWT_AUTH_LIFETIME,
      refreshTokenLifetime: deps.envConfig.JWT_REFRESH_LIFETIME
    },
    oneTimeTokens: {
      authSecret: deps.envConfig.AUTH_SECRET,
      saltRounds: deps.envConfig.SALT_ROUNDS,
      emailSignupOtpTtlInSeconds: KeyStoreTtls.EmailSignupOtpInSeconds
    },
    kmsRootKeyService: kmsCore.kmsRootKeyService,
    mfa: {
      isSmtpConfigured: deps.envConfig.isSmtpConfigured,
      siteUrl: deps.envConfig.SITE_URL,
      isFipsEnabled: () => crypto.isFipsModeEnabled()
    },
    credentials: {
      authSecret: deps.envConfig.AUTH_SECRET,
      saltRounds: deps.envConfig.SALT_ROUNDS,
      recoveryTokenLifetime: deps.envConfig.JWT_SIGNUP_LIFETIME,
      siteUrl: deps.envConfig.SITE_URL,
      isCloud: deps.envConfig.isCloud
    },
    emailDispatch: { authSecret: deps.envConfig.AUTH_SECRET },
    captcha: { secret: deps.envConfig.CAPTCHA_SECRET, siteKey: deps.envConfig.CAPTCHA_SITE_KEY },
    signIn: {
      authSecret: deps.envConfig.AUTH_SECRET,
      mfaTokenLifetime: deps.envConfig.JWT_MFA_LIFETIME,
      signupTokenLifetime: deps.envConfig.JWT_SIGNUP_LIFETIME,
      siteUrl: deps.envConfig.SITE_URL,
      isCloud: deps.envConfig.isCloud,
      isTelemetryEnabled: deps.envConfig.OTEL_TELEMETRY_COLLECTION_ENABLED
    },
    signup: {
      siteUrl: deps.envConfig.SITE_URL,
      isCloud: deps.envConfig.isCloud,
      authSecret: deps.envConfig.AUTH_SECRET,
      signupTokenLifetime: deps.envConfig.JWT_SIGNUP_LIFETIME
    },
    pylonApiKey: deps.envConfig.PYLON_API_KEY
  });
  // Built on User Accounts, which reads from it only through what it registers there.
  const gatewayEe = new GatewayEeModule({
    db: deps.db,
    cronJob: deps.cronJob,
    mailer: deps.mailer,
    isCloud: deps.envConfig.isCloud,
    isSecondaryInstance: deps.envConfig.isSecondaryInstance,
    siteUrl: deps.envConfig.SITE_URL,
    keyStore: deps.keyStore,
    kmsDataKeyService: kmsCore.kmsDataKeyService,
    kmsRootKeyService: kmsCore.kmsRootKeyService,
    orgPermissionService: organizations.orgPermissionService,
    organizationsService,
    licenseService: license.licenseService,
    eventEmitterService: events.eventEmitterService,
    inAppNotificationService: inAppNotifications.inAppNotificationService,
    serverAdminService: userAccounts.serverAdminService,
    membershipService: accessControl.membershipService,
    userService: userAccounts.userService,
    resourceAuthMethodService: resourceAuthEe.resourceAuthMethodService,
    resourceLoginService: resourceAuthEe.resourceLoginService,
    resourceTokenService: resourceAuthEe.resourceTokenService
  });

  const userFederation = new UserFederationModule({
    db: deps.db,
    orgPermissionService: organizations.orgPermissionService,
    licenseService: license.licenseService,
    roleService: accessControl.roleService,
    federatedAccountService: userAccounts.federatedAccountService,
    instanceConfigService: instanceConfigCore.instanceConfigService,
    organizationsService,
    orgUserMembershipService: organizations.orgUserMembershipService,
    membershipService: accessControl.membershipService,
    smtpHealth: deps.mailer,
    isCloud: deps.envConfig.isCloud
  });
  // User Federation EE syncs SSO group memberships through it.
  const userAccountsEe = new UserAccountsEeModule({
    db: deps.db,
    groupMemberService: accessControl.groupMemberService,
    usageMeteringService: license.usageMeteringService,
    organizationsService
  });
  const userFederationEe = new UserFederationEeModule({
    db: deps.db,
    envConfig: deps.envConfig,
    keyStore: deps.keyStore,
    orgPermissionService: organizations.orgPermissionService,
    licenseService: license.licenseService,
    usageMeteringService: license.usageMeteringService,
    kmsDataKeyService: kmsCore.kmsDataKeyService,
    organizationsService,
    orgSsoSettingsService: userFederation.orgSsoSettingsService,
    verifiedEmailDomains: organizationsEe.emailDomainService,
    smtpHealth: deps.mailer,
    mailer: deps.mailer,
    groupManagementService: accessControlEe.groupManagementService,
    membershipService: accessControl.membershipService,
    groupService: accessControl.groupService,
    groupMemberService: accessControl.groupMemberService,
    instanceConfigService: instanceConfigCore.instanceConfigService,
    federatedAccountService: userAccounts.federatedAccountService,
    userService: userAccounts.userService,
    orgUserMembershipService: organizations.orgUserMembershipService,
    userGroupMemberships: userAccountsEe.userGroupMembershipService
  });
  userFederation.register({ ssoMethodDirectory: userFederationEe.ssoMethodService });
  userAccounts.register({ googleSsoLogins: userFederation.orgSsoSettingsService });
  ProjectProductPolicy.useRoleRules(ProjectType.IacManagement, iacBuiltInRoles);
  const projects = new ProjectsModule({
    db: deps.db,
    keyStore: deps.keyStore,
    actorGrantsService: accessControl.actorGrantsService,
    roleService: accessControl.roleService,
    groupService: accessControl.groupService,
    orgPermissionService: organizations.orgPermissionService,
    projectRoles: [new PamProjectRoles(), new AgentVaultProjectRoles(), kmsProjectRoles, iacProjectRoles],
    cacheMarkerTtlSeconds: deps.envConfig.isTestMode ? 0 : undefined,
    onProjectAccess: deps.onProjectAccess
  });
  const { projectsService } = projects;
  const { projectPermissionService, projectResourcePermissionService } = projects;

  const workflowIntegrations = new WorkflowIntegrationsModule({
    db: deps.db,
    orgPermissionService: organizations.orgPermissionService,
    kmsDataKeyService: kmsCore.kmsDataKeyService,
    instanceConfigService: instanceConfigCore.instanceConfigService,
    licenseService: license.licenseService,
    siteUrl: deps.envConfig.SITE_URL,
    authSecret: deps.envConfig.AUTH_SECRET,
    isCloud: deps.envConfig.isCloud,
    isProductionMode: deps.envConfig.isProductionMode,
    startLocalRefresh
  });
  const alerting = new AlertingModule({
    db: deps.db,
    keyStore: deps.keyStore,
    queue: deps.queueService,
    cronJob: deps.cronJob,
    mailer: deps.mailer,
    config: {
      siteUrl: deps.envConfig.SITE_URL,
      isCloud: deps.envConfig.isCloud,
      isDevelopmentMode: deps.envConfig.isDevelopmentMode,
      isSecondaryInstance: deps.envConfig.isSecondaryInstance,
      allowHttpWebhooks: deps.envConfig.ALERT_WEBHOOK_ALLOW_HTTP,
      allowInternalIpWebhooks: deps.envConfig.ALERT_WEBHOOK_ALLOW_INTERNAL_IP
    },
    eventEmitterService: events.eventEmitterService,
    kmsDataKeyService: kmsCore.kmsDataKeyService,
    orgPermissionService: organizations.orgPermissionService,
    workflowIntegrationService: workflowIntegrations.workflowIntegrationService,
    slackIntegrationService: workflowIntegrations.slackIntegrationService,
    chatDeliveryService: workflowIntegrations.chatDeliveryService,
    userService: userAccounts.userService,
    membershipService: accessControl.membershipService,
    groupMemberService: accessControl.groupMemberService,
    projectsService,
    emailDomainService: organizationsEe.emailDomainService,
    licenseService: license.licenseService
  });
  alerting.registerProvider(gatewayEe.alertProvider);
  const machineIdentities = new MachineIdentitiesModule({
    db: deps.db,
    keyStore: deps.keyStore,
    membershipService: accessControl.membershipService,
    actorGrantsService: accessControl.actorGrantsService,
    orgPermissionService: organizations.orgPermissionService,
    actorContextService: organizations.actorContextService,
    projectPermissionService,
    instanceConfigService: instanceConfigCore.instanceConfigService,
    licenseService: license.licenseService,
    usageMeteringService: license.usageMeteringService,
    organizationsService,
    orgIdentityMembershipService: organizations.orgIdentityMembershipService,
    alertLifecycleService: alerting.alertLifecycleService,
    roleService: accessControl.roleService,
    projectsService,
    userService: userAccounts.userService,
    eventEmitterService: events.eventEmitterService,
    kmsDataKeyService: kmsCore.kmsDataKeyService,
    gatewayConnectionService: gatewayEe.gatewayConnectionService,
    gatewayReadService: gatewayEe.gatewayReadService,
    gatewayRoutingService: gatewayEe.gatewayRoutingService,
    gatewayAttachService: gatewayEe.gatewayAttachService,
    ldapClient: userFederationEe.ldapClient,
    config: {
      authSecret: deps.envConfig.AUTH_SECRET,
      maxMachineIdentityTokenAgeSeconds: deps.envConfig.MAX_MACHINE_IDENTITY_TOKEN_AGE,
      legacyAccessTokenExpirationEnforcedAt: deps.envConfig.LEGACY_IDENTITY_ACCESS_TOKEN_EXPIRATION_ENFORCED_AT,
      isTelemetryEnabled: deps.envConfig.OTEL_TELEMETRY_COLLECTION_ENABLED,
      saltRounds: deps.envConfig.SALT_ROUNDS,
      siteUrl: deps.envConfig.SITE_URL,
      isCloud: deps.envConfig.isCloud,
      clientCertificateHeaderKeys: {
        leafHeaderKey: deps.envConfig.IDENTITY_TLS_CERT_AUTH_CLIENT_CERTIFICATE_HEADER_KEY,
        chainHeaderKey: deps.envConfig.IDENTITY_TLS_CERT_AUTH_CLIENT_CERTIFICATE_CHAIN_HEADER_KEY
      }
    }
  });
  alerting.registerProvider(machineIdentities.alertProvider);
  gatewayEe.registerUsageProvider(machineIdentities.gatewayUsageProvider);
  const secrets = new SecretsModule({
    db: deps.db,
    keyStore: deps.keyStore,
    projectPermissionService,
    actorGrantsService: accessControl.actorGrantsService,
    groupService: accessControl.groupService,
    projectsService,
    workflowIntegrationService: workflowIntegrations.workflowIntegrationService,
    chatDeliveryService: workflowIntegrations.chatDeliveryService,
    siteUrl: deps.envConfig.SITE_URL,
    cacheMarkerTtlSeconds: deps.envConfig.isTestMode ? 0 : undefined
  });
  machineIdentities.register({
    folderGrantPermissions: secrets.secretsPermissionService,
    projectMemberPolicy: {
      assertAllowsRoleSlugs: (projectType, roles) =>
        ProjectProductPolicy.forType(projectType).assertAllowsRoleSlugs(roles),
      retainAdminIn: (project) => ProjectMemberRules.retainAdminIn(project)
    }
  });
  const machineIdentitiesEe = new MachineIdentitiesEeModule({
    db: deps.db,
    orgPermissionService: organizations.orgPermissionService,
    projectPermissionService,
    folderGrantPermissions: secrets.secretsPermissionService,
    actorGrantsService: accessControl.actorGrantsService,
    instanceConfigService: instanceConfigCore.instanceConfigService,
    licenseService: license.licenseService,
    kmsDataKeyService: kmsCore.kmsDataKeyService,
    gatewayReadService: gatewayEe.gatewayReadService,
    gatewayAttachService: gatewayEe.gatewayAttachService
  });
  machineIdentities.registerAuthTemplateResolver(machineIdentitiesEe.authTemplateService);
  const pam = new PamModule({
    projectsService,
    projectResourcePermissionService,
    actorGrantsService: accessControl.actorGrantsService
  });
  const pamEe = new PamEeModule({
    db: deps.db,
    projectsService,
    projectPermissionService,
    pamPermissionService: pam.pamPermissionService
  });
  const certManager = new CertManagerModule({
    db: deps.db,
    organizationsService,
    projectResourcePermissionService,
    actorGrantsService: accessControl.actorGrantsService
  });
  const certManagerEe = new CertManagerEeModule({ db: deps.db });
  const codeSigning = new CodeSigningModule({ db: deps.db, projectResourcePermissionService });
  const kms = new KmsModule({ db: deps.db, projectPermissionService });
  const agentVault = new AgentVaultEeModule({
    db: deps.db,
    keyStore: deps.keyStore,
    licenseService: license.licenseService,
    usageMeteringService: license.usageMeteringService,
    organizationsService,
    projectPermissionService,
    actorGrantsService: accessControl.actorGrantsService
  });
  const iacManagement = new IacManagementEeModule({
    db: deps.db,
    projectPermissionService,
    projectsService,
    kmsDataKeyService: kmsCore.kmsDataKeyService
  });
  gatewayEe.registerUsageProvider(iacManagement.gatewayUsageProvider);

  const appConnections = new AppConnectionsModule({
    db: deps.db,
    keyStore: deps.keyStore,
    queueService: deps.queueService,
    cronJob: deps.cronJob,
    mailer: deps.mailer,
    orgPermissionService: organizations.orgPermissionService,
    projectPermissionService,
    projectsService,
    kmsDataKeyService: kmsCore.kmsDataKeyService,
    instanceConfigService: instanceConfigCore.instanceConfigService,
    licenseService: license.licenseService,
    universalAuthService: machineIdentities.universalAuthService,
    inAppNotificationService: inAppNotifications.inAppNotificationService,
    userService: userAccounts.userService,
    gateway: {
      gatewayConnectionService: gatewayEe.gatewayConnectionService,
      gatewayReadService: gatewayEe.gatewayReadService,
      gatewayRoutingService: gatewayEe.gatewayRoutingService,
      gatewayAttachService: gatewayEe.gatewayAttachService
    },
    config: {
      isRotationDevelopmentMode: Boolean(deps.envConfig.isRotationDevelopmentMode),
      isTestMode: deps.envConfig.isTestMode,
      siteUrl: deps.envConfig.SITE_URL,
      authSecret: deps.envConfig.AUTH_SECRET
    }
  });

  const ai = new AiModule({
    orgPermissionService: organizations.orgPermissionService,
    organizationsService,
    connectionAccessService: appConnections.connectionAccessService
  });

  const approvals = new ApprovalsModule({
    db: deps.db,
    eventEmitterService: events.eventEmitterService,
    orgPermissionService: organizations.orgPermissionService,
    projectPermissionService,
    groupService: accessControl.groupService,
    groupMemberService: accessControl.groupMemberService,
    membershipService: accessControl.membershipService,
    userService: userAccounts.userService,
    projectsService,
    connectionAccessService: appConnections.connectionAccessService,
    aiService: ai.aiService,
    gatewayConnectionService: gatewayEe.gatewayConnectionService,
    gatewayRoutingService: gatewayEe.gatewayRoutingService,
    kmsDataKeyService: kmsCore.kmsDataKeyService,
    organizationsService: organizations.organizationsService,
    workflowIntegrationService: workflowIntegrations.workflowIntegrationService,
    chatDeliveryService: workflowIntegrations.chatDeliveryService,
    inAppNotificationService: inAppNotifications.inAppNotificationService,
    mailer: deps.mailer,
    isSmtpConfigured: deps.envConfig.isSmtpConfigured,
    alertProviderRegistry: alerting.alertProviderRegistry,
    blocklist: blocklist.blocklistService,
    siteUrl: deps.envConfig.SITE_URL
  });
  // Wired here, not inside Access Control, so Access Control never imports Approvals.
  accessControl.onPrivilegeGrantsDeleted((tx, grantIds) =>
    approvals.approvalLifecycleService.within(tx).revokeGrantsOfDeletedPrivileges(grantIds)
  );
  events.registerConsumer(approvals.delegatedApprovalDispatchConsumer);
  events.registerConsumer(approvals.delegatedApprovalDecisionConsumer);

  // Built after the products so it may depend on them. No product depends on it.
  const projectManagement = new ProjectManagementModule({
    db: deps.db,
    projectsService,
    projectPermissionService,
    orgPermissionService: organizations.orgPermissionService,
    membershipService: accessControl.membershipService,
    roleService: accessControl.roleService,
    eventEmitterService: events.eventEmitterService,
    licenseService: license.licenseService,
    organizationsService,
    secretsEnvironmentService: secrets.secretsEnvironmentService,
    secretsPermissionService: secrets.secretsPermissionService,
    keyStore: deps.keyStore,
    identityService: machineIdentities.identityService,
    usageMeteringService: license.usageMeteringService
  });
  const projectManagementEe = new ProjectManagementEeModule({
    db: deps.db,
    orgPermissionService: organizations.orgPermissionService,
    projectPermissionService,
    projectsService,
    licenseService: license.licenseService,
    kmsDataKeyService: kmsCore.kmsDataKeyService,
    kmsKeyService: kmsCore.kmsKeyService,
    actorContextService: organizations.actorContextService,
    membershipService: accessControl.membershipService,
    privilegeService: accessControl.privilegeService,
    identityService: machineIdentities.identityService,
    secretsPermissionService: secrets.secretsPermissionService
  });

  // The org admin plane, built last among the platform domains it orchestrates. Nothing depends on it.
  const orgManagement = new OrgManagementModule({
    db: deps.db,
    keyStore: deps.keyStore,
    orgPermissionService: organizations.orgPermissionService,
    orgUserMembershipService: organizations.orgUserMembershipService,
    orgIdentityMembershipService: organizations.orgIdentityMembershipService,
    organizationsService,
    membershipService: accessControl.membershipService,
    licenseService: license.licenseService,
    roleService: accessControl.roleService,
    instanceConfigService: instanceConfigCore.instanceConfigService,
    userService: userAccounts.userService,
    inviteeAccountService: userAccounts.inviteeAccountService,
    federatedAccountService: userAccounts.federatedAccountService,
    oneTimeTokenService: userAccounts.oneTimeTokenService,
    externalGroupRoleMappings: userFederation.externalGroupRoleMappingsService,
    emailDomainOwnership: organizationsEe.emailDomainService,
    oidcEmailPolicy: userFederationEe.oidcService,
    orgSsoMethods: userFederationEe.ssoMethodService,
    orgSsoSettings: userFederation.orgSsoSettingsService,
    mailer: deps.mailer,
    invitations: {
      siteUrl: deps.envConfig.SITE_URL,
      isCloud: deps.envConfig.isCloud,
      isSmtpConfigured: deps.envConfig.isSmtpConfigured,
      authSecret: deps.envConfig.AUTH_SECRET,
      signupTokenLifetime: deps.envConfig.JWT_SIGNUP_LIFETIME
    },
    identityService: machineIdentities.identityService,
    accessTokenService: machineIdentities.accessTokenService,
    projectsService,
    folderGrantPermissions: secrets.secretsPermissionService
  });
  const orgManagementEe = new OrgManagementEeModule({
    orgPermissionService: organizations.orgPermissionService,
    licenseService: license.licenseService,
    groupManagementService: accessControlEe.groupManagementService,
    actorContextService: organizations.actorContextService,
    membershipService: accessControl.membershipService,
    organizationsService,
    userService: userAccounts.userService,
    userGroupMemberships: userAccountsEe.userGroupMembershipService,
    oidcGroupSync: userFederationEe.oidcService
  });

  // The billing portal. It alone calls the License Server's billing endpoints; License never does.
  const billing = new BillingEeModule({
    orgPermissionService: organizations.orgPermissionService,
    organizationsService,
    projectsService,
    licenseService: license.licenseService,
    usageMeteringService: license.usageMeteringService,
    licenseBilling: licenseEe.licenseServerClient,
    config: { isCloud: deps.envConfig.isCloud, siteUrl: deps.envConfig.SITE_URL }
  });

  // Infisical as an OAuth provider. Nothing depends on it.
  const oauthServer = new OauthServerModule({
    db: deps.db,
    keyStore: deps.keyStore,
    organizationsService,
    actorContextService: organizations.actorContextService,
    orgPermissionService: organizations.orgPermissionService,
    membershipService: accessControl.membershipService,
    userService: userAccounts.userService,
    federatedAccountService: userAccounts.federatedAccountService,
    sessionService: userAccounts.sessionService,
    subjectTokenVerifier: userFederationEe.oidcService,
    licenseService: license.licenseService,
    config: {
      siteUrl: deps.envConfig.SITE_URL,
      mcpServerUrl: deps.envConfig.MCP_SERVER_URL,
      accessTokenLifetime: deps.envConfig.JWT_AUTH_LIFETIME,
      refreshTokenLifetime: deps.envConfig.JWT_REFRESH_LIFETIME,
      saltRounds: deps.envConfig.SALT_ROUNDS,
      authSecret: deps.envConfig.AUTH_SECRET
    }
  });

  // Name every meter instead of spreading a product's counters: only named keys refuse a duplicate or a counter for
  // another product's meter. License counts the seat meters itself.
  license.register({
    orgDirectory: organizationsService,
    usageCounters: {
      secret_identities: secrets.usageCounters.secret_identities,
      pam_identities: pam.usageCounters.pam_identities,
      internal_cas: certManager.usageCounters.internal_cas,
      active_certs: certManager.usageCounters.active_certs,
      wildcard_certs: certManager.usageCounters.wildcard_certs
    }
  });

  const auditLogStorageEe = new AuditLogStorageEeModule({
    db: deps.db,
    auditLogDb: deps.auditLogDb ?? deps.db,
    clickhouse: deps.clickhouse
      ? {
          driver: deps.clickhouse,
          tableName: deps.envConfig.CLICKHOUSE_AUDIT_LOG_TABLE_NAME,
          insertSettings: deps.envConfig.CLICKHOUSE_AUDIT_LOG_INSERT_SETTINGS,
          storesAuditLogs: deps.envConfig.CLICKHOUSE_AUDIT_LOG_ENABLED
        }
      : null,
    auditLogDrainBuffer: auditLogCore.auditLogDrainBuffer,
    keyStore: deps.keyStore,
    queueService: deps.queueService,
    cronJob: deps.cronJob,
    mailer: deps.mailer,
    instanceConfigService: instanceConfigCore.instanceConfigService,
    kmsDataKeyService: kmsCore.kmsDataKeyService,
    licenseService: license.licenseService,
    orgPermissionService: organizations.orgPermissionService,
    projectPermissionService,
    projectsService,
    organizationsService,
    serverAdminService: userAccounts.serverAdminService,
    inAppNotificationService: inAppNotifications.inAppNotificationService,
    eventEmitterService: events.eventEmitterService,
    productAuditLogScopes: { [ProjectType.PAM]: pamEe.pamAuditLogScopeService },
    certificateFilterResolver: certManagerEe.certificateAuditLogFilterService,
    auditStreamActivityPolicy: pamEe.pamStreamActivityPolicyService,
    aiService: ai.aiService,
    userService: userAccounts.userService,
    orgIdentitySearch: orgManagement.identityOrgMembershipService,
    projectIdentitySearch: projectManagement.identityProjectMembershipService,
    projectEnvironments: secrets.secretsEnvironmentService,
    config: {
      isAuditLogStreamsEnabled: deps.envConfig.AUDIT_LOG_STREAMS_ENABLED,
      allowInternalIpStreams: deps.envConfig.AUDIT_LOG_STREAM_ALLOW_INTERNAL_IP,
      siteUrl: deps.envConfig.SITE_URL,
      nodeEnv: deps.envConfig.NODE_ENV,
      isCloud: deps.envConfig.isCloud,
      isAuditLogGenerationDisabled: deps.envConfig.DISABLE_AUDIT_LOG_GENERATION,
      isSecondaryInstance: deps.envConfig.isSecondaryInstance,
      isGeneralWorkerRunModeEnabled: deps.envConfig.isGeneralWorkerRunModeEnabled,
      isDailyResourceCleanUpDevelopmentMode: Boolean(deps.envConfig.isDailyResourceCleanUpDevelopmentMode)
    }
  });
  alerting.registerProvider(auditLogStorageEe.alertProvider);

  // Last: it reads every product, and nothing takes it.
  const telemetryReporting = new TelemetryReportingModule({
    keyStore: deps.keyStore,
    cronJob: deps.cronJob,
    telemetryService: telemetryCore.telemetryService,
    groupPropertiesService: telemetryCore.groupPropertiesService,
    secretActivityService: telemetryCore.secretActivityService,
    instanceConfigService: instanceConfigCore.instanceConfigService,
    organizationsService,
    instanceCounts: {
      userAccounts: userAccounts.userAccountsInstanceCountService,
      machineIdentities: machineIdentities.machineIdentitiesInstanceCountService,
      accessControl: accessControl.accessControlInstanceCountService,
      projects: projects.projectsInstanceCountService,
      userFederation: userFederationEe.userFederationInstanceCountService,
      auditLogStorage: auditLogStorageEe.auditLogStorageInstanceCountService,
      appConnections: appConnections.appConnectionsInstanceCountService,
      approvals: approvals.approvalsInstanceCountService,
      gateway: gatewayEe.gatewayInstanceCountService,
      secrets: secrets.secretsInstanceCountService,
      certManager: certManager.certManagerInstanceCountService,
      codeSigning: codeSigning.codeSigningInstanceCountService,
      kms: kms.kmsInstanceCountService,
      pam: pamEe.pamInstanceCountService,
      agentVault: agentVault.agentVaultInstanceCountService
    },
    certManagerService: certManager.certManagerService,
    pamOrgUsageService: pamEe.pamOrgUsageService,
    gatewayReadService: gatewayEe.gatewayReadService,
    config: {
      isTelemetryEnabled: deps.envConfig.TELEMETRY_ENABLED,
      isProductionMode: deps.envConfig.isProductionMode,
      isInfisicalCloud: deps.envConfig.INFISICAL_CLOUD,
      infisicalVersion: deps.envConfig.INFISICAL_PLATFORM_VERSION
    }
  });

  return {
    accessControl,
    appConnections,
    ai,
    auditLogCore,
    auditLogStorageEe,
    telemetryCore,
    telemetryReporting,
    accessControlEe,
    events,
    inAppNotifications,
    license,
    billing,
    oauthServer,
    blocklist,
    kmsCoreEe,
    kmsCore,
    externalKms,
    instanceConfigCore,
    workflowIntegrations,
    alerting,
    approvals,
    organizations,
    organizationsEe,
    orgManagement,
    orgManagementEe,
    userAccounts,
    userAccountsEe,
    userFederation,
    userFederationEe,
    projects,
    projectManagement,
    projectManagementEe,
    secrets,
    pam,
    certManager,
    codeSigning,
    kms,
    agentVault,
    resourceAuthEe,
    gatewayEe,
    machineIdentities,
    machineIdentitiesEe,
    iacManagement
  };
};

export type TDomains = Awaited<ReturnType<typeof createDomains>>;
