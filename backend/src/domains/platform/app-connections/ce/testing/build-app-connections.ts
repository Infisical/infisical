import { TDomainQueue } from "@app/domains/lib/jobs";
import { TDomainKeyStore } from "@app/domains/lib/key-store";
import { InMemoryTransactionRunner } from "@app/domains/lib/transactions/testing/in-memory-transaction-runner";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { TOrgPermissionService } from "@app/domains/platform/organizations/ce/module";
import { TProjectPermissionService, TProjectsService } from "@app/domains/platform/projects/ce/module";
import { TKeyStoreFactory } from "@app/keystore/keystore";

import { ConnectionProviderRegistry } from "../clients/connection-provider-registry";
import { CREDENTIAL_ROTATION_PROVIDERS } from "../clients/credential-rotation/credential-rotation-providers";
import { AppConnectionsService } from "../services/app-connections/service";
import { ConnectionAccessService } from "../services/connection-access/service";
import { CredentialRotationService } from "../services/credential-rotation/service";
import { TAppConnectionsStores, TConnectionProviderRegistry, TGatewayServices } from "../services/dependencies";
import { LegacyPorts } from "../services/helpers/legacy-ports";
import {
  InMemoryAppConnectionsState,
  InMemoryAppConnectionStore,
  InMemoryConnectionUsageStore,
  InMemoryCredentialRotationStore
} from "./in-memory-app-connections-stores";

/** Thrown by the permission stand-ins when a test grants nothing, to show a call got as far as the check. */
export class PermissionCheckReached extends Error {}

type TBuildOptions = {
  // What the permission services answer with, such as `Permission.fromRules(...)`. Left out, the lookup throws.
  orgPermission?: object;
  projectPermission?: object;
  gateway?: Partial<TGatewayServices>;
  licenseService?: FakeLicenseService;
  providers?: Partial<TConnectionProviderRegistry>;
};

const unused = <T extends object>(name: string) =>
  new Proxy({} as T, {
    get: (_target, key) => () => {
      throw new Error(`${name}.${String(key)} is not set up in this test`);
    }
  });

// The real services on in-memory stores. Credentials are stored as plain JSON, and other domains are stand-ins.
export const buildAppConnections = ({
  orgPermission,
  projectPermission,
  gateway,
  licenseService = new FakeLicenseService(),
  providers
}: TBuildOptions = {}) => {
  const state = new InMemoryAppConnectionsState();
  const stores = {
    appConnectionStore: new InMemoryAppConnectionStore(state),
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
    findProject: async (id: string) => ({ id, type: "cert-manager" })
  } as unknown as Pick<TProjectsService, "findProject">;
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
    gitHubAppDAL: unused("gitHubAppDAL"),
    identityUaDAL: unused("identityUaDAL"),
    oidcIssuerService: unused("oidcIssuerService"),
    findRotationFailureRecipients: async () => ({ emails: [], userIds: [] }),
    productConnectionCatalog: unused("productConnectionCatalog")
  });

  const keyStore = unused<TDomainKeyStore>("keyStore");
  const credentialRotationService = new CredentialRotationService(
    stores,
    transactionRunner,
    kmsDataKeyService,
    keyStore,
    unused<TDomainQueue>("queueService"),
    gatewayServices,
    CREDENTIAL_ROTATION_PROVIDERS
  );
  const registry = new ConnectionProviderRegistry({
    instanceConfigService: unused<TInstanceConfigService>("instanceConfigService"),
    kmsDataKeyService,
    keyStore: unused<TKeyStoreFactory>("keyStore"),
    gateway: gatewayServices,
    legacyPorts
  });
  // The real registry, with any method a test replaces.
  const providerRegistry: TConnectionProviderRegistry = {
    listOptions: (projectType) => registry.listOptions(projectType),
    validateCredentials: (config, actorId) => registry.validateCredentials(config, actorId),
    gatewayPoolFilter: (provider, method) => registry.gatewayPoolFilter(provider, method),
    transitionCredentialsToPlatform: (config, save) => registry.transitionCredentialsToPlatform(config, save),
    withFederatedCredential: (connection) => registry.withFederatedCredential(connection),
    ...providers
  };
  const connectionAccessService = new ConnectionAccessService(
    stores.appConnectionStore,
    transactionRunner,
    orgPermissionService,
    projectPermissionService,
    projectsService,
    kmsDataKeyService,
    licenseService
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
    providerRegistry,
    gatewayServices,
    legacyPorts
  );

  return {
    appConnectionsService,
    connectionAccessService,
    credentialRotationService,
    state,
    stores,
    transactionRunner,
    licenseService
  };
};
