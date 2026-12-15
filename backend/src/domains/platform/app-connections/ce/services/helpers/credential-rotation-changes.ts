import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TAppConnection } from "../../models/app-connection-types";
import { ConnectionScope } from "../../models/connection-scope";
import { AppConnectionCredentialRotationStrategy } from "../../models/credential-rotation/app-connection-credential-rotation-enums";
import { TCredentialRotationProviderServices } from "../../models/credential-rotation/app-connection-credential-rotation-types";
import { CredentialRotation } from "../../models/credential-rotation/credential-rotation";
import { AzureAppConfigurationConnectionMethod } from "../../models/providers/azure-app-configuration/azure-app-configuration-connection-enums";
import { AzureClientSecretsConnectionMethod } from "../../models/providers/azure-client-secrets/azure-client-secrets-connection-enums";
import { AzureDevOpsConnectionMethod } from "../../models/providers/azure-devops/azure-devops-enums";
import { AzureDnsConnectionMethod } from "../../models/providers/azure-dns/azure-dns-connection-enums";
import { AzureEntraIdConnectionMethod } from "../../models/providers/azure-entra-id/azure-entra-id-connection-enums";
import { AzureKeyVaultConnectionMethod } from "../../models/providers/azure-key-vault/azure-key-vault-connection-enums";
import { LdapConnectionMethod } from "../../models/providers/ldap/ldap-connection-enums";
import {
  encryptCredentialRotationGeneratedCredentials,
  encryptStrategyConfig,
  rotationTiming
} from "../credential-rotation/app-connection-credential-rotation-fns";
import { TAppConnectionsStores, TCipherPairSource, TCredentialRotationProviders } from "../dependencies";
import { decryptAppConnectionCredentials, encryptAppConnectionCredentials } from "./app-connection-credential-cipher";

export type TCreateAppConnectionCredentialRotationDTO = {
  connectionId: string;
  rotationInterval: number;
  rotateAtUtc: { hours: number; minutes: number };
};

export type TUpdateAppConnectionCredentialRotationDTO = {
  connectionId: string;
  rotationInterval?: number;
  rotateAtUtc?: { hours: number; minutes: number };
  isAutoRotationEnabled?: boolean;
};

type TRotationStores = Pick<TAppConnectionsStores, "appConnectionStore" | "credentialRotationStore">;

// Everything here runs inside the caller's transaction: pass its stores and a data key service joined to it.
export type TCredentialRotationChangeDeps = {
  stores: TRotationStores;
  dataKeyService: TCipherPairSource;
  rotationProviders: TCredentialRotationProviders;
  providerServices: TCredentialRotationProviderServices;
};

const STRATEGY_MAP: Record<
  AppConnectionCredentialRotationStrategy,
  {
    app: TAppConnection["app"];
    method: TAppConnection["method"];
  }[]
> = {
  [AppConnectionCredentialRotationStrategy.AzureClientSecret]: [
    {
      app: AppConnectionProvider.AzureKeyVault,
      method: AzureKeyVaultConnectionMethod.ClientSecret
    },
    {
      app: AppConnectionProvider.AzureClientSecrets,
      method: AzureClientSecretsConnectionMethod.ClientSecret
    },
    {
      app: AppConnectionProvider.AzureAppConfiguration,
      method: AzureAppConfigurationConnectionMethod.ClientSecret
    },
    {
      app: AppConnectionProvider.AzureDevOps,
      method: AzureDevOpsConnectionMethod.ClientSecret
    },
    {
      app: AppConnectionProvider.AzureDNS,
      method: AzureDnsConnectionMethod.ClientSecret
    },
    {
      app: AppConnectionProvider.AzureEntraId,
      method: AzureEntraIdConnectionMethod.ClientSecret
    }
  ],
  [AppConnectionCredentialRotationStrategy.LdapPassword]: [
    {
      app: AppConnectionProvider.LDAP,
      method: LdapConnectionMethod.SimpleBind
    }
  ]
};

const findConnection = async (stores: Pick<TRotationStores, "appConnectionStore">, connectionId: string) => {
  const connection = await stores.appConnectionStore.findById(connectionId);
  if (!connection) throw new EntityNotFoundError({ message: `Connection ${connectionId} not found` });
  return connection.toJSON();
};

const findRotation = async (stores: Pick<TRotationStores, "credentialRotationStore">, connectionId: string) => {
  const rotation = await stores.credentialRotationStore.findByConnectionId(connectionId);
  if (!rotation) {
    throw new EntityNotFoundError({ message: "Credential rotation is not configured for this connection" });
  }
  return rotation;
};

export const storeConnectionCredentials = async (
  { stores, dataKeyService }: Pick<TCredentialRotationChangeDeps, "stores" | "dataKeyService">,
  connectionId: string,
  credentials: TAppConnection["credentials"]
) => {
  const connection = await findConnection(stores, connectionId);
  const encryptedCredentials = await encryptAppConnectionCredentials({
    scope: ConnectionScope.of(connection),
    credentials,
    kmsDataKeyService: dataKeyService
  });
  await stores.appConnectionStore.replaceCredentials(connectionId, encryptedCredentials);
};

/**
 * Issues the first credential through the provider and stores the rotation. The provider call runs inside the
 * caller's transaction on purpose: the new credential and the schedule commit together. The caller runs the
 * returned postCommitCallback, which revokes the credential the rotation replaced, once that transaction commits.
 */
export const createCredentialRotation = async (
  deps: TCredentialRotationChangeDeps,
  { connectionId, rotationInterval, rotateAtUtc }: TCreateAppConnectionCredentialRotationDTO
) => {
  const { stores, dataKeyService } = deps;
  const connection = await findConnection(stores, connectionId);

  const strategy = Object.values(AppConnectionCredentialRotationStrategy).find((candidate) =>
    STRATEGY_MAP[candidate].some(({ app, method }) => app === connection.app && method === connection.method)
  );
  if (!strategy) {
    throw new RuleViolationError({
      message: `Credential rotation is not supported for ${connection.app} connections with ${connection.method} method`
    });
  }

  const provider = deps.rotationProviders[strategy](connection, deps.providerServices);
  provider.validateConnectionMethod(connection.method);

  if (await stores.credentialRotationStore.findByConnectionId(connectionId)) {
    throw new RuleViolationError({ message: "Credential rotation is already configured for this connection" });
  }

  const credentials = (await decryptAppConnectionCredentials({
    scope: ConnectionScope.of(connection),
    encryptedCredentials: connection.encryptedCredentials,
    kmsDataKeyService: dataKeyService
  })) as Record<string, unknown>;

  const { strategyConfig, generatedCredentials, updatedCredentials, postCommitCallback } =
    await provider.issueInitialCredentials(credentials, rotationInterval);

  const scope = { orgId: connection.orgId, projectId: connection.projectId, kmsDataKeyService: dataKeyService };
  const rotation = CredentialRotation.create({
    connectionId,
    strategy,
    encryptedStrategyConfig: await encryptStrategyConfig({ ...scope, config: strategyConfig }),
    encryptedGeneratedCredentials: await encryptCredentialRotationGeneratedCredentials({
      ...scope,
      generatedCredentials
    }),
    rotationInterval,
    rotateAtUtc,
    now: new Date(),
    timing: rotationTiming()
  });

  await storeConnectionCredentials(deps, connectionId, updatedCredentials as TAppConnection["credentials"]);
  await stores.credentialRotationStore.insert(rotation);

  return { postCommitCallback };
};

/** Pauses, resumes or reschedules a rotation. Database writes only, so it is safe in the caller's transaction. */
export const updateCredentialRotation = async (
  stores: TRotationStores,
  { connectionId, rotationInterval, rotateAtUtc, isAutoRotationEnabled }: TUpdateAppConnectionCredentialRotationDTO
) => {
  const rotation = await findRotation(stores, connectionId);
  const now = new Date();
  const timing = rotationTiming();

  if (isAutoRotationEnabled === false) {
    rotation.pause();
  } else if (isAutoRotationEnabled === true) {
    rotation.resume({ rotationInterval, rotateAtUtc }, now, timing);
  } else {
    rotation.reschedule({ rotationInterval, rotateAtUtc }, now, timing);
  }

  if (isAutoRotationEnabled !== undefined) {
    await stores.appConnectionStore.setAutoRotation(connectionId, isAutoRotationEnabled);
  }
  await stores.credentialRotationStore.save(rotation);
};
