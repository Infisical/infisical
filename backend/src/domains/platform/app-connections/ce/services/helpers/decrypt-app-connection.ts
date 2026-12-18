import { TAppConnections } from "@app/db/schemas";

import { TAppConnection, TAppConnectionConfiguration } from "../../models/app-connection-types";
import { AppConnectionCredentialRotationStatus } from "../../models/credential-rotation/app-connection-credential-rotation-enums";
import { TAppConnectionListing, TCipherPairSource, TRevealedAppConnection } from "../dependencies";
import { decryptJson, decryptText, hashEncryptedCredentials } from "./connection-cipher";

export const decryptAppConnection = async (
  appConnection: TAppConnections & {
    rotation?: {
      nextRotationAt?: Date | null;
      encryptedLastRotationMessage?: Buffer | null;
      rotationInterval: number;
      rotateAtUtc: { hours: number; minutes: number };
      rotationStatus: AppConnectionCredentialRotationStatus;
    };
    project?: { name: string; id: string; type: string; slug: string } | null;
  },
  kmsDataKeyService: TCipherPairSource
) => {
  const { encryptedCredentials, encryptedConfiguration, ...connectionWithoutEncrypted } = appConnection;
  const { rotation } = appConnection;

  return {
    ...connectionWithoutEncrypted,
    rotation: rotation
      ? {
          ...rotation,
          lastRotationMessage: rotation.encryptedLastRotationMessage
            ? await decryptText(kmsDataKeyService, appConnection, rotation.encryptedLastRotationMessage)
            : null
        }
      : undefined,
    credentials: await decryptJson<TAppConnection["credentials"]>(
      kmsDataKeyService,
      appConnection,
      encryptedCredentials
    ),
    configuration: encryptedConfiguration
      ? await decryptJson<TAppConnectionConfiguration>(kmsDataKeyService, appConnection, encryptedConfiguration)
      : undefined,
    credentialsHash: hashEncryptedCredentials(encryptedCredentials)
  } as TRevealedAppConnection;
};

/** A listed connection as the list endpoints return it, with the rotation schedule the list shows. */
export const decryptListedConnection = (
  { connection, rotation, project }: TAppConnectionListing,
  kmsDataKeyService: TCipherPairSource
) => {
  const schedule = rotation?.toJSON();
  return decryptAppConnection(
    {
      ...connection.toJSON(),
      rotation: schedule
        ? {
            rotationInterval: schedule.rotationInterval,
            nextRotationAt: schedule.nextRotationAt,
            encryptedLastRotationMessage: schedule.encryptedLastRotationMessage,
            rotationStatus: schedule.rotationStatus,
            rotateAtUtc: schedule.rotateAtUtc
          }
        : undefined,
      project
    },
    kmsDataKeyService
  );
};
