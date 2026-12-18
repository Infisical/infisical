import { useParams } from "@tanstack/react-router";

import {
  ProjectPermissionCmekActions,
  ProjectPermissionSub
} from "@app/context/ProjectPermissionContext/types";
import { decodeBase64ByteLength, isAsymmetricKmsKey } from "@app/helpers/kms";
import { KmsKeyUsage, type TCmek, type TCmekBulkExportedKey } from "@app/hooks/api/cmeks/types";

import { useProjectPermission } from "../../access/permissions";

export const RESTRICTED = "You don't have permission to do this";

export const usageLabel: Record<KmsKeyUsage, string> = {
  [KmsKeyUsage.ENCRYPT_DECRYPT]: "Encrypt and decrypt",
  [KmsKeyUsage.SIGN_VERIFY]: "Sign and verify",
  [KmsKeyUsage.GENERATE_VERIFY_MAC]: "Generate and verify MAC",
  [KmsKeyUsage.ENCAPSULATE_DECAPSULATE]: "Encapsulate and decapsulate"
};

export const algorithmLabel = (algorithm: string) => algorithm.replaceAll("_", "-").toUpperCase();

export const isAsymmetricKey = (key: TCmek) => isAsymmetricKmsKey(key.algorithm);

export const base64ByteLength = (value: string) => decodeBase64ByteLength(value);

export const isBase64 = (value: string) => base64ByteLength(value) !== null;

export const decodeBase64Text = (value: string) => Buffer.from(value, "base64").toString("utf8");

export const useKmsProjectId = () =>
  useParams({ from: "/v4/organizations/$orgId/projects/kms/$projectId/overview" });

export const useKeyPermissions = (projectId: string) => {
  const { permission, isPending } = useProjectPermission(projectId);
  const can = (action: ProjectPermissionCmekActions) =>
    permission.can(action, ProjectPermissionSub.Cmek);
  return {
    isPending,
    read: can(ProjectPermissionCmekActions.Read),
    create: can(ProjectPermissionCmekActions.Create),
    edit: can(ProjectPermissionCmekActions.Edit),
    remove: can(ProjectPermissionCmekActions.Delete),
    encrypt: can(ProjectPermissionCmekActions.Encrypt),
    decrypt: can(ProjectPermissionCmekActions.Decrypt),
    sign: can(ProjectPermissionCmekActions.Sign),
    verify: can(ProjectPermissionCmekActions.Verify),
    generateMac: can(ProjectPermissionCmekActions.GenerateMac),
    verifyMac: can(ProjectPermissionCmekActions.VerifyMac),
    encapsulate: can(ProjectPermissionCmekActions.Encapsulate),
    decapsulate: can(ProjectPermissionCmekActions.Decapsulate),
    rotate: can(ProjectPermissionCmekActions.Rotate),
    exportPrivateKey: can(ProjectPermissionCmekActions.ExportPrivateKey),
    publishPublicKey: can(ProjectPermissionCmekActions.PublishPublicKey)
  };
};

export type KeyPermissions = ReturnType<typeof useKeyPermissions>;

export const keysToExportJson = (keys: TCmekBulkExportedKey[]) =>
  keys.map((key) => {
    if (
      key.keyUsage === KmsKeyUsage.SIGN_VERIFY ||
      key.keyUsage === KmsKeyUsage.ENCAPSULATE_DECAPSULATE
    )
      return {
        name: key.name,
        keyType: key.keyUsage,
        algorithm: key.algorithm,
        privateKey: key.privateKey,
        publicKey: key.publicKey ?? ""
      };
    return {
      name: key.name,
      keyType: key.keyUsage,
      algorithm: key.algorithm,
      keyMaterial: key.privateKey
    };
  });
