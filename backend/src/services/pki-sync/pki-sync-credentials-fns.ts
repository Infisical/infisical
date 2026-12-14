import {
  TConnectionAccessService,
  decryptAppConnectionCredentials
} from "@app/domains/platform/app-connections/ce/module";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TProjectDALFactory } from "@app/services/project/project-dal";

import { TPkiSyncRaw, TPkiSyncWithCredentials } from "./pki-sync-types";

export type TPkiSyncCredentials = {
  exportPassword?: string;
};

export const encryptPkiSyncCredentials = async ({
  orgId,
  projectId,
  credentials,
  kmsDataKeyService
}: {
  orgId: string;
  projectId: string | null | undefined;
  credentials: TPkiSyncCredentials;
  kmsDataKeyService: TKmsDataKeyService;
}): Promise<Buffer> => {
  const { encryptor } = await kmsDataKeyService.createCipherPairWithDataKey(
    projectId ? { type: KmsDataKey.SecretManager, projectId } : { type: KmsDataKey.Organization, orgId }
  );

  const { cipherTextBlob } = encryptor({ plainText: Buffer.from(JSON.stringify(credentials)) });
  return cipherTextBlob;
};

const decryptPkiSyncCredentials = async ({
  orgId,
  projectId,
  encryptedCredentials,
  kmsDataKeyService
}: {
  orgId: string;
  projectId: string | null | undefined;
  encryptedCredentials: Buffer;
  kmsDataKeyService: TKmsDataKeyService;
}): Promise<TPkiSyncCredentials> => {
  const { decryptor } = await kmsDataKeyService.createCipherPairWithDataKey(
    projectId ? { type: KmsDataKey.SecretManager, projectId } : { type: KmsDataKey.Organization, orgId }
  );

  const decrypted = decryptor({ cipherTextBlob: encryptedCredentials });
  return JSON.parse(decrypted.toString()) as TPkiSyncCredentials;
};

export const hydratePkiSyncCredentials = async ({
  pkiSync,
  connectionAccessService,
  projectDAL,
  kmsDataKeyService
}: {
  pkiSync: TPkiSyncRaw;
  connectionAccessService: Pick<TConnectionAccessService, "findById" | "saveRefreshedCredentials">;
  projectDAL: Pick<TProjectDALFactory, "findById">;
  kmsDataKeyService: TKmsDataKeyService;
}): Promise<TPkiSyncWithCredentials> => {
  const {
    connection: { id: connectionId, orgId, projectId: appConnectionProjectId }
  } = pkiSync;

  const appConnection = await connectionAccessService.findById(connectionId);
  if (!appConnection) {
    throw new Error(`App connection not found: ${connectionId}`);
  }

  const project = appConnectionProjectId ? await projectDAL.findById(appConnectionProjectId) : null;

  const credentials = await decryptAppConnectionCredentials({
    orgId,
    encryptedCredentials: appConnection.encryptedCredentials,
    kmsDataKeyService,
    projectId: appConnectionProjectId
  });

  const syncCredentials = pkiSync.encryptedCredentials
    ? await decryptPkiSyncCredentials({
        orgId,
        projectId: pkiSync.projectId,
        encryptedCredentials: pkiSync.encryptedCredentials,
        kmsDataKeyService
      })
    : undefined;

  return {
    ...pkiSync,
    connection: {
      ...pkiSync.connection,
      credentials,
      projectType: project?.type
    },
    syncCredentials
  } as TPkiSyncWithCredentials;
};
