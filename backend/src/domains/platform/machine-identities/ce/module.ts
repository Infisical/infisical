import { TDbClient } from "@app/db";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import { TransactionRunner, TTransactionRunner } from "@app/domains/lib/transactions";
import { TActorGrantsService, TMembershipService, TRoleService } from "@app/domains/platform/access-control/ce/module";
import { TAlertLifecycleService } from "@app/domains/platform/alerting/ce/module";
import { TEventEmitterService } from "@app/domains/platform/events/ce/module";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TLicenseService, TUsageMeteringService } from "@app/domains/platform/license/ce/module";
import {
  TActorContextService,
  TOrganizationsService,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import { TProjectPermissionService, TProjectsService } from "@app/domains/platform/projects/ce/module";

import { AccessTokenSigner } from "./clients/access-token/signer";
import { AccessTokenStore } from "./data-access/access-token-store";
import { IdentityListingStore } from "./data-access/identity-listing-store";
import { IdentityStore } from "./data-access/identity-store";
import { LastLoginDebounceCache } from "./data-access/last-login-debounce-cache";
import { LockoutCache } from "./data-access/lockout-cache";
import { RevocationCache } from "./data-access/revocation-cache";
import { RevocationStore } from "./data-access/revocation-store";
import { TokenUsesCache } from "./data-access/token-uses-cache";
import { TrustedIpCache } from "./data-access/trusted-ip-cache";
import { AccessTokenService } from "./services/access-tokens/service";
import {
  TAccessTokenService,
  TAccessTokenStore,
  TIdentityService,
  TIdentityStore,
  TLastLoginDebounceCache,
  TLockoutCache,
  TMachineIdentitiesDependents,
  TMachineIdentitiesStores,
  TProjectIdentityService,
  TRevocationCache,
  TRevocationStore,
  TTokenUsesCache,
  TTrustedIpCache
} from "./services/dependencies";
import { IdentityLifecycle } from "./services/helpers/identity-lifecycle";
import { MachineIdentitiesDependents } from "./services/helpers/machine-identities-dependents";
import { IdentityService } from "./services/identities/service";
import { ProjectIdentityService } from "./services/project-identities/service";

export * from "./models/access-token";
export { AccessTokenClaims } from "./models/access-token-claims";
export * from "./models/access-token-policy";
export * from "./models/identity";
export * from "./models/lockout-policy";
export * from "./models/revocation-marker";
export {
  IDENTITY_AUTH_METHOD_CHANGED_EVENT,
  IDENTITY_AUTHENTICATION_RESOURCE_TYPE,
  IdentityAuthMethodChange,
  IdentityAuthMethodChangePayloadSchema
} from "./models/identity-events";
export { readClientCertificateHeader } from "./router/client-certificate-header";
export {
  registerIdentityAccessTokenRouter,
  type TIdentityAccessTokenRouterServices
} from "./router/identity-access-token-router";
export { registerIdentityRouter, registerIdentityV2Router } from "./router/identity-router";
export { registerOrgIdentityRouter } from "./router/org-identity-router";
export { registerOrgIdentityMembershipsRouter } from "./router/org-identity-memberships-router";
export { registerProjectIdentityRouter } from "./router/project-identity-router";
export type { TMachineIdentitiesRouterDeps } from "./router/types";
export {
  AuthTemplateMethod,
  OrgIdentityOrderBy,
  OrgIdentitySearchOrderBy,
  SearchIdentitiesScope
} from "./services/dependencies";
export type {
  TProjectIdentityService,
  TAccessTokenService,
  TAccessTokenTransaction,
  TAuthMethodAction,
  TAuthMethodAdminService,
  TAuthMethodChange,
  TAuthTemplateLinks,
  TAuthTemplateLinksTransaction,
  TFolderGrantPermissions,
  TIdentityAuthClaims,
  TIdentityAuthRefusal,
  TIdentityLdapClient,
  TIdentityLdapServer,
  TIdentityLdapTlsOptions,
  TIdentityLoginService,
  TIdentityService,
  TIdentityTransaction,
  TIssueAccessTokenInput,
  TIssuedAccessToken,
  TLinkedAuthTemplate,
  TLoginClient,
  TLoginOrg,
  TMachineIdentitiesDependents,
  TManagedIdentity,
  TValidatedAccessToken,
  TVerifiedLogin
} from "./services/dependencies";

export type TMachineIdentitiesConfig = {
  // AUTH_SECRET: signs identity access tokens.
  authSecret: string;
  // MAX_MACHINE_IDENTITY_TOKEN_AGE, in seconds: how long a revocation marker outlives the tokens it can block.
  maxMachineIdentityTokenAgeSeconds: number;
  // LEGACY_IDENTITY_ACCESS_TOKEN_EXPIRATION_ENFORCED_AT: when tokens issued without an exp start counting their age.
  legacyAccessTokenExpirationEnforcedAt: Date;
};

export type TMachineIdentitiesDeps = {
  db: TDbClient;
  keyStore: TDomainKeyStore;
  membershipService: TMembershipService;
  actorGrantsService: TActorGrantsService;
  orgPermissionService: TOrgPermissionService;
  // Reads the scope org of a token signed before JWTs carried every claim.
  actorContextService: Pick<TActorContextService, "findActorOrg">;
  projectPermissionService: TProjectPermissionService;
  instanceConfigService: TInstanceConfigService;
  licenseService: TLicenseService;
  usageMeteringService: TUsageMeteringService;
  organizationsService: TOrganizationsService;
  alertLifecycleService: TAlertLifecycleService;
  roleService: TRoleService;
  projectsService: TProjectsService;
  eventEmitterService: TEventEmitterService;
  config: TMachineIdentitiesConfig;
};

export class MachineIdentitiesModule {
  private readonly dependents = new MachineIdentitiesDependents();

  private started = false;

  readonly identityService: TIdentityService;

  readonly projectIdentityService: TProjectIdentityService;

  private readonly identityStore: TIdentityStore;

  private readonly accessTokenStore: TAccessTokenStore;

  private readonly revocationStore: TRevocationStore;

  private readonly transactionRunner: TTransactionRunner<TMachineIdentitiesStores>;

  private readonly revocationCache: TRevocationCache;

  private readonly tokenUsesCache: TTokenUsesCache;

  private readonly trustedIpCache: TTrustedIpCache;

  private readonly lockoutCache: TLockoutCache;

  private readonly lastLoginDebounceCache: TLastLoginDebounceCache;

  readonly accessTokenService: TAccessTokenService;

  constructor(private readonly deps: TMachineIdentitiesDeps) {
    const connection = poolStoreConnection(deps.db);
    this.identityStore = new IdentityStore(connection);
    this.accessTokenStore = new AccessTokenStore(connection);
    this.revocationStore = new RevocationStore(connection);
    this.transactionRunner = new TransactionRunner<TMachineIdentitiesStores>(deps.db, (trx, locks) => ({
      identityStore: new IdentityStore(singleStoreConnection(trx)),
      accessTokenStore: new AccessTokenStore(singleStoreConnection(trx)),
      revocationStore: new RevocationStore(singleStoreConnection(trx)),
      locks
    }));
    this.revocationCache = new RevocationCache(deps.keyStore);
    this.tokenUsesCache = new TokenUsesCache(deps.keyStore);
    this.trustedIpCache = new TrustedIpCache(deps.keyStore);
    this.lockoutCache = new LockoutCache(deps.keyStore);
    this.lastLoginDebounceCache = new LastLoginDebounceCache(deps.keyStore);
    this.accessTokenService = new AccessTokenService(
      this.accessTokenStore,
      this.revocationStore,
      this.identityStore,
      this.transactionRunner,
      this.revocationCache,
      this.tokenUsesCache,
      this.trustedIpCache,
      new AccessTokenSigner(deps.config.authSecret),
      deps.membershipService,
      deps.actorContextService,
      {
        maxMachineIdentityTokenAgeSeconds: deps.config.maxMachineIdentityTokenAgeSeconds,
        legacyAccessTokenExpirationEnforcedAt: deps.config.legacyAccessTokenExpirationEnforcedAt
      }
    );

    const listingStore = new IdentityListingStore(connection);
    const lifecycle = new IdentityLifecycle({
      transactionRunner: this.transactionRunner,
      membershipService: deps.membershipService,
      accessTokenService: this.accessTokenService,
      alertLifecycleService: deps.alertLifecycleService,
      usageMeteringService: deps.usageMeteringService,
      instanceConfigService: deps.instanceConfigService
    });
    this.identityService = new IdentityService({
      transactionRunner: this.transactionRunner,
      identityStore: this.identityStore,
      listingStore,
      lockoutCache: this.lockoutCache,
      lifecycle,
      membershipService: deps.membershipService,
      orgPermissionService: deps.orgPermissionService,
      folderGrantPermissions: this.dependents.folderGrantPermissions,
      licenseService: deps.licenseService,
      usageMeteringService: deps.usageMeteringService,
      organizationsService: deps.organizationsService
    });
    this.projectIdentityService = new ProjectIdentityService({
      identityStore: this.identityStore,
      listingStore,
      lockoutCache: this.lockoutCache,
      lifecycle,
      membershipService: deps.membershipService,
      folderGrantPermissions: this.dependents.folderGrantPermissions,
      projectPermissionService: deps.projectPermissionService,
      projectMemberPolicy: this.dependents.projectMemberPolicy,
      projectsService: deps.projectsService,
      roleService: deps.roleService,
      licenseService: deps.licenseService
    });
  }

  // Secrets is built after this domain, so createDomains hands its folder grants in here, once. start() refuses to run
  // without them.
  register(dependents: TMachineIdentitiesDependents): void {
    this.dependents.register(dependents);
  }

  start(): void {
    if (this.started) throw new Error("Machine Identities was already started");
    this.dependents.assertRegistered();
    this.started = true;
  }

  stop(): void {
    this.started = false;
  }
}
