import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";

import { TAppConnection } from "../../models/app-connection-types";
import { ConnectionMethod } from "../../models/connection-method";
import { CredentialRotation } from "../../models/credential-rotation/credential-rotation";
import { TRotationTiming } from "../../models/credential-rotation/rotation-schedule";
import {
  TAppConnectionsStores,
  TCipherPairSource,
  TCredentialRotationProviders,
  TCredentialRotationProviderServices
} from "../dependencies";
import { decryptJson, encryptJson } from "./connection-cipher";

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
  timing: TRotationTiming;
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
  const connection = await stores.appConnectionStore.findById(connectionId);
  if (!connection) throw new EntityNotFoundError({ message: `Connection ${connectionId} not found` });
  connection.replaceCredentials(await encryptJson(dataKeyService, connection, credentials));
  await stores.appConnectionStore.save(connection);
};

// A connection deleted meanwhile has nothing left to turn on.
export const enableAutoRotation = async (stores: Pick<TRotationStores, "appConnectionStore">, connectionId: string) => {
  const connection = await stores.appConnectionStore.findById(connectionId);
  if (!connection) return;
  connection.enableAutoRotation();
  await stores.appConnectionStore.save(connection);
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
  const stored = await stores.appConnectionStore.findById(connectionId);
  if (!stored) throw new EntityNotFoundError({ message: `Connection ${connectionId} not found` });
  const connection = stored.toJSON();

  const strategy = ConnectionMethod.of(connection.app, connection.method).rotationStrategy;
  if (!strategy) {
    throw new RuleViolationError({
      message: `Credential rotation is not supported for ${connection.app} connections with ${connection.method} method`
    });
  }

  const provider = deps.rotationProviders[strategy](connection, deps.providerServices);

  if (await stores.credentialRotationStore.findByConnectionId(connectionId)) {
    throw new RuleViolationError({ message: "Credential rotation is already configured for this connection" });
  }

  const credentials = await decryptJson<Record<string, unknown>>(
    dataKeyService,
    connection,
    connection.encryptedCredentials
  );

  const { strategyConfig, generatedCredentials, updatedCredentials, postCommitCallback } =
    await provider.issueInitialCredentials(credentials, rotationInterval);

  const rotation = CredentialRotation.create({
    connectionId,
    strategy,
    encryptedStrategyConfig: await encryptJson(dataKeyService, connection, strategyConfig),
    encryptedGeneratedCredentials: await encryptJson(dataKeyService, connection, generatedCredentials),
    rotationInterval,
    rotateAtUtc,
    now: new Date(),
    timing: deps.timing
  });

  stored.replaceCredentials(await encryptJson(dataKeyService, connection, updatedCredentials));
  await stores.appConnectionStore.save(stored);
  await stores.credentialRotationStore.insert(rotation);

  return { postCommitCallback };
};

/** Pauses, resumes or reschedules a rotation. Database writes only, so it is safe in the caller's transaction. */
export const updateCredentialRotation = async (
  stores: TRotationStores,
  { connectionId, rotationInterval, rotateAtUtc, isAutoRotationEnabled }: TUpdateAppConnectionCredentialRotationDTO,
  timing: TRotationTiming
) => {
  const rotation = await findRotation(stores, connectionId);
  const schedule = { rotationInterval, rotateAtUtc };
  const now = new Date();

  if (isAutoRotationEnabled === undefined) {
    rotation.reschedule(schedule, now, timing);
    await stores.credentialRotationStore.save(rotation);
    return;
  }

  // The rotation row is deleted with its connection, so a connection deleted meanwhile leaves nothing to write.
  const connection = await stores.appConnectionStore.findById(connectionId);
  if (!connection) return;
  if (isAutoRotationEnabled) connection.resumeRotation(rotation, schedule, now, timing);
  else connection.pauseRotation(rotation);
  await stores.appConnectionStore.save(connection);
  await stores.credentialRotationStore.save(rotation);
};
