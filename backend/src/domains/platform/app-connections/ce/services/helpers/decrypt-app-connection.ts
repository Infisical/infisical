import { TAppConnections } from "@app/db/schemas";
import { crypto } from "@app/lib/crypto/cryptography";

import { TAppConnection } from "../../models/app-connection-types";
import { ConnectionScope } from "../../models/connection-scope";
import { AppConnectionCredentialRotationStatus } from "../../models/credential-rotation/app-connection-credential-rotation-enums";
import { decryptRotationMessage } from "../credential-rotation/app-connection-credential-rotation-fns";
import { TCipherPairSource } from "../dependencies";
import { decryptAppConnectionConfiguration, decryptAppConnectionCredentials } from "./app-connection-credential-cipher";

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
  const scope = ConnectionScope.of(appConnection);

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
      scope,
      kmsDataKeyService
    }),
    configuration: await decryptAppConnectionConfiguration({
      encryptedConfiguration,
      scope,
      kmsDataKeyService
    }),
    credentialsHash: hashEncryptedCredentials(encryptedCredentials)
  } as TAppConnection;
};
