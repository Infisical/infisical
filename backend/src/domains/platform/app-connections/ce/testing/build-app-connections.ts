import { TDomainQueue } from "@app/domains/lib/jobs";
import { TDomainKeyStore } from "@app/domains/lib/key-store";
import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { InMemoryTransactionRunner } from "@app/domains/lib/transactions/testing/in-memory-transaction-runner";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { TOrgPermissionService } from "@app/domains/platform/organizations/ce/module";
import { TProjectPermissionService, TProjectsService } from "@app/domains/platform/projects/ce/module";
import { TUserService, User } from "@app/domains/platform/user-accounts/ce/module";

import { ConnectionProviderRegistry } from "../clients/connection-provider-registry";
import { CREDENTIAL_ROTATION_PROVIDERS } from "../clients/credential-rotation/credential-rotation-providers";
import { GitHubManifestStateSigner } from "../clients/github-manifest-state/signer";
import { ConnectionJobSlotCache } from "../data-access/connection-job-slot-cache";
import { GitHubManifestClaimCache } from "../data-access/github-manifest-claim-cache";
import { TRotationTiming } from "../models/credential-rotation/rotation-schedule";
import { AppConnectionsService } from "../services/app-connections/service";
import { ConnectionAccessService } from "../services/connection-access/service";
import { CredentialRotationService } from "../services/credential-rotation/service";
import { TAppConnectionsStores, TConnectionProviderRegistry, TGatewayServices } from "../services/dependencies";
import { GitHubAppCredentialsService, TGitHubAppCredentialsService } from "../services/github-app-credentials/service";
import { GitHubAppsService } from "../services/github-apps/service";
import { AppConnectionsDependents } from "../services/helpers/app-connections-dependents";
import { ConnectionPermissions } from "../services/helpers/connection-permissions";
import { LegacyPorts } from "../services/helpers/legacy-ports";
import {
  InMemoryAppConnectionsState,
  InMemoryAppConnectionStore,
  InMemoryConnectionUsageStore,
  InMemoryCredentialRotationStore,
  InMemoryGitHubAppStore
} from "./in-memory-app-connections-stores";

/** Thrown by the fake permission services when a test grants nothing, so you know the call reached the check. */
export class PermissionCheckReached extends Error {}

type TBuildOptions = {
  // e.g. `Permission.fromRules(...)`. Leave it out and the lookup throws.
  orgPermission?: object;
  projectPermission?: object;
  gateway?: Partial<TGatewayServices>;
  licenseService?: FakeLicenseService;
  providers?: Partial<TConnectionProviderRegistry>;
  projectExists?: boolean;
  keyStore?: Partial<TDomainKeyStore>;
  queueService?: TDomainQueue;
  rotationTiming?: TRotationTiming;
  gitHubAppCredentials?: Partial<TGitHubAppCredentialsService>;
  // The accounts a manifest callback can find by id.
  users?: User[];
  instanceConfig?: Partial<TInstanceConfigService>;
  gitHubAppsConfig?: { authSecret?: string; siteUrl?: string };
};

const unused = <T extends object>(name: string, overrides: Partial<T> = {}) =>
  new Proxy({} as T, {
    get: (_target, key) =>
      (overrides as Record<PropertyKey, unknown>)[key] ??
      (() => {
        throw new Error(`${name}.${String(key)} is not set up in this test`);
      })
  });

// Real services on in-memory stores. Creds are plain JSON and other domains are fakes.
export const buildAppConnections = ({
  orgPermission,
  projectPermission,
  gateway,
  licenseService = new FakeLicenseService(),
  providers,
  projectExists = true,
  keyStore: keyStoreOverrides,
  queueService = unused<TDomainQueue>("queueService"),
  rotationTiming = { isDevelopmentMode: false, isTestMode: false },
  gitHubAppCredentials,
  instanceConfig,
  gitHubAppsConfig,
  users = []
}: TBuildOptions = {}) => {
  const state = new InMemoryAppConnectionsState();
  const stores = {
    appConnectionStore: new InMemoryAppConnectionStore(state),
    gitHubAppStore: new InMemoryGitHubAppStore(state),
    connectionUsageStore: new InMemoryConnectionUsageStore(state),
    credentialRotationStore: new InMemoryCredentialRotationStore(state)
  };
  const transactionRunner = new InMemoryTransactionRunner<TAppConnectionsStores>(state, (locks) => ({
    ...stores,
    locks
  }));

  const orgPermissionService = {
    getOrgPermission: async () => {
      if (!orgPermission) throw new PermissionCheckReached();
      return orgPermission;
    }
  } as unknown as TOrgPermissionService;
  const projectPermissionService = {
    getProjectPermission: async () => {
      if (!projectPermission) throw new PermissionCheckReached();
      return projectPermission;
    }
  } as unknown as TProjectPermissionService;
  const projectsService = {
    findProject: async (id: string) => (projectExists ? { id, type: "cert-manager" } : null)
  } as unknown as TProjectsService;
  const cipherPairSource = {
    createCipherPairWithDataKey: async () => ({
      encryptor: ({ plainText }: { plainText: Buffer }) => ({ cipherTextBlob: plainText }),
      decryptor: ({ cipherTextBlob }: { cipherTextBlob: Buffer }) => cipherTextBlob
    })
  };
  const kmsDataKeyService = { ...cipherPairSource, within: () => cipherPairSource } as unknown as TKmsDataKeyService;

  const gatewayServices: TGatewayServices = {
    gatewayConnectionService: unused("gatewayConnectionService"),
    gatewayReadService: unused("gatewayReadService"),
    gatewayRoutingService: unused("gatewayRoutingService"),
    gatewayAttachService: unused("gatewayAttachService"),
    ...gateway
  };
  const legacyPorts = new LegacyPorts();
  legacyPorts.register({
    oidcIssuerService: unused("oidcIssuerService"),
    findRotationFailureRecipients: async () => ({ emails: [], userIds: [] })
  });
  const dependents = new AppConnectionsDependents();
  dependents.register({ productConnectionCatalog: unused("productConnectionCatalog") });

  const keyStore = unused<TDomainKeyStore>("keyStore", keyStoreOverrides);
  const credentialRotationService = new CredentialRotationService(
    stores,
    transactionRunner,
    kmsDataKeyService,
    keyStore,
    queueService,
    gatewayServices,
    CREDENTIAL_ROTATION_PROVIDERS,
    rotationTiming
  );
  const gitHubAppCredentialsSource = unused<TGitHubAppCredentialsService>("gitHubAppCredentials", {
    findInstanceApp: () =>
      new GitHubAppCredentialsService(
        stores.gitHubAppStore,
        kmsDataKeyService,
        unused<TInstanceConfigService>("instanceConfigService", instanceConfig)
      ).findInstanceApp(),
    ...gitHubAppCredentials
  });
  const userService: Pick<TUserService, "findUser"> = {
    findUser: async (userId) => users.find((user) => user.id === userId) ?? null
  };
  const registry = new ConnectionProviderRegistry({
    instanceConfigService: unused<TInstanceConfigService>("instanceConfigService"),
    gitHubAppCredentials: gitHubAppCredentialsSource,
    universalAuthService: unused("universalAuthService"),
    gateway: gatewayServices,
    legacyPorts,
    dependents
  });
  // Real registry, with whatever methods a test overrides.
  const providerRegistry: TConnectionProviderRegistry = {
    listOptions: (projectType) => registry.listOptions(projectType),
    validateCredentials: (config) => registry.validateCredentials(config),
    gatewayPoolFilter: (provider, method) => registry.gatewayPoolFilter(provider, method),
    transitionCredentialsToPlatform: (config, save) => registry.transitionCredentialsToPlatform(config, save),
    withFederatedCredential: (connection) => registry.withFederatedCredential(connection),
    assertGitHubHostAllowed: (host) => registry.assertGitHubHostAllowed(host),
    buildGitHubAppRegistration: (input) => registry.buildGitHubAppRegistration(input),
    convertGitHubAppManifest: (input) => registry.convertGitHubAppManifest(input),
    uninstallGitHubAppInstallations: (credentials, gitHubAppId) =>
      registry.uninstallGitHubAppInstallations(credentials, gitHubAppId),
    ...providers
  };
  const connectionPermissions = new ConnectionPermissions(orgPermissionService, projectPermissionService);
  const connectionAccessService = new ConnectionAccessService(
    stores.appConnectionStore,
    transactionRunner,
    orgPermissionService,
    projectPermissionService,
    projectsService,
    kmsDataKeyService,
    licenseService,
    connectionPermissions,
    new ConnectionJobSlotCache(keyStore)
  );
  const appConnectionsService = new AppConnectionsService(
    stores,
    transactionRunner,
    orgPermissionService,
    projectPermissionService,
    projectsService,
    kmsDataKeyService,
    licenseService,
    credentialRotationService,
    CREDENTIAL_ROTATION_PROVIDERS,
    providerRegistry,
    gatewayServices,
    dependents,
    connectionPermissions,
    rotationTiming
  );

  const gitHubManifestKeyStore = new InMemoryKeyStore();
  const gitHubManifestClaimCache = new GitHubManifestClaimCache(gitHubManifestKeyStore);
  const gitHubAppsService = new GitHubAppsService(
    stores,
    transactionRunner,
    orgPermissionService,
    connectionPermissions,
    userService,
    kmsDataKeyService,
    licenseService,
    gatewayServices,
    providerRegistry,
    gitHubAppCredentialsSource,
    gitHubManifestClaimCache,
    new GitHubManifestStateSigner(gitHubAppsConfig?.authSecret ?? "test-auth-secret"),
    {
      siteUrl: gitHubAppsConfig && "siteUrl" in gitHubAppsConfig ? gitHubAppsConfig.siteUrl : "https://app.example.com"
    }
  );

  return {
    appConnectionsService,
    gitHubAppsService,
    gitHubManifestKeyStore,
    gitHubManifestClaimCache,
    connectionAccessService,
    credentialRotationService,
    state,
    stores,
    transactionRunner,
    licenseService,
    kmsDataKeyService
  };
};
