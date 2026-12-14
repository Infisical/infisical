import { TAppConnections } from "@app/db/schemas";
import { crypto } from "@app/lib/crypto/cryptography";

import {
  decryptAppConnectionConfiguration,
  decryptAppConnectionCredentials,
  TCipherPairSource
} from "../../models/app-connection-credential-cipher";
import { TAppConnection } from "../../models/app-connection-types";
import { AppConnectionCredentialRotationStatus } from "../../models/credential-rotation/app-connection-credential-rotation-enums";
import { decryptRotationMessage } from "../credential-rotation/app-connection-credential-rotation-fns";

export const hashEncryptedCredentials = (encryptedCredentials: Buffer) =>
  crypto.nativeCrypto.createHash("sha256").update(encryptedCredentials).digest("hex");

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

  return {
    ...connectionWithoutEncrypted,
    rotation: appConnection.rotation
      ? {
          ...appConnection.rotation,
          lastRotationMessage: appConnection.rotation.encryptedLastRotationMessage
            ? await decryptRotationMessage({
                orgId: appConnection.orgId,
                projectId: appConnection.projectId,
                encryptedLastRotationMessage: appConnection.rotation.encryptedLastRotationMessage,
                kmsDataKeyService
              })
            : null
        }
      : undefined,
    credentials: await decryptAppConnectionCredentials({
      encryptedCredentials,
      orgId: appConnection.orgId,
      projectId: appConnection.projectId,
      kmsDataKeyService
    }),
    configuration: await decryptAppConnectionConfiguration({
      encryptedConfiguration,
      orgId: appConnection.orgId,
      projectId: appConnection.projectId,
      kmsDataKeyService
    }),
    credentialsHash: hashEncryptedCredentials(encryptedCredentials)
  } as TAppConnection;
};
