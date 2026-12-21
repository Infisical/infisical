import { Permission } from "@app/domains/platform/access-control/ce/module";
import { ProjectPermissionSecretActions, ProjectPermissionSet } from "@app/domains/platform/projects/ce/module";
import { SecretReadAccess } from "@app/domains/secrets-manager/secrets/ce/module";
import { unique } from "@app/lib/fn";
import { toAuthorizingTagSets, toCommitOperation } from "@app/services/secret-import-version/secret-import-version-fns";
import { INFISICAL_SECRET_VALUE_HIDDEN_MASK } from "@app/services/secret/secret-fns";

import { TSecretChangeRequestImportVersionLine } from "./secret-change-request-dal";
import { TSecretApprovalBridgeCommit } from "./secret-change-request-merge-fns";

export type TSecretApprovalCommitValueAccess = (tags: { slug: string }[]) => boolean;

export type TImportPinLineValueAccess = (folderId: string, tags: { slug: string }[]) => boolean;

type TSecretApprovalCommitMetadata = { key: string; value?: string | null; encryptedValue?: string | null };

// Reviewers get temporary read access only while the request is open for review. Everyone else is
// bound by their own secret read permissions on the request's environment, path and tags.
export const buildSecretApprovalCommitValueAccess =
  ({
    permission,
    isReviewer,
    isRequestOpen,
    environment,
    secretPath
  }: {
    permission: Permission<ProjectPermissionSet>;
    isReviewer: boolean;
    isRequestOpen: boolean;
    environment: string;
    secretPath?: string | null;
  }): TSecretApprovalCommitValueAccess =>
  (tags) =>
    (isReviewer && isRequestOpen) ||
    SecretReadAccess.can(permission, ProjectPermissionSecretActions.ReadValue, {
      environment,
      secretPath: secretPath || "/",
      secretTags: tags.map((tag) => tag.slug)
    });

export const formatSecretApprovalCommitsV2Bridge = ({
  commits,
  decryptor,
  canReadSecretValue
}: {
  commits: TSecretApprovalBridgeCommit[];
  decryptor: (arg: { cipherTextBlob: Buffer }) => Buffer;
  canReadSecretValue: TSecretApprovalCommitValueAccess;
}) =>
  commits.map((el) => {
    const secretValueHidden = !canReadSecretValue(el.tags);
    const decryptValue = (encryptedValue?: Buffer | null) =>
      encryptedValue ? decryptor({ cipherTextBlob: encryptedValue }).toString() : "";
    const commitSecretValue = () => {
      if (secretValueHidden) return INFISICAL_SECRET_VALUE_HIDDEN_MASK;
      if (el.secret?.isRotatedSecret) return undefined;
      return el.encryptedValue !== undefined && el.encryptedValue !== null
        ? decryptor({ cipherTextBlob: el.encryptedValue }).toString()
        : undefined;
    };

    return {
      ...el,
      secretKey: el.key,
      id: el.id,
      version: el.version,
      secretMetadata: (Array.isArray(el.secretMetadata)
        ? (el.secretMetadata as TSecretApprovalCommitMetadata[])
        : []
      ).map((meta) => ({
        key: meta.key,
        isEncrypted: Boolean(meta.encryptedValue),
        value: meta.encryptedValue
          ? decryptor({ cipherTextBlob: Buffer.from(meta.encryptedValue, "base64") }).toString()
          : meta.value || ""
      })),
      isRotatedSecret: el.secret?.isRotatedSecret ?? false,
      secretValueHidden,
      secretValue: commitSecretValue(),
      secretComment:
        el.encryptedComment !== undefined && el.encryptedComment !== null
          ? decryptor({ cipherTextBlob: el.encryptedComment }).toString()
          : undefined,
      skipMultilineEncoding:
        el.skipMultilineEncoding !== undefined && el.skipMultilineEncoding !== null
          ? el.skipMultilineEncoding
          : undefined,
      secret: el.secret
        ? {
            secretKey: el.secret.key,
            id: el.secret.id,
            version: el.secret.version,
            secretValueHidden,
            secretValue: secretValueHidden
              ? INFISICAL_SECRET_VALUE_HIDDEN_MASK
              : decryptValue(el.secret.encryptedValue),
            secretComment: decryptValue(el.secret.encryptedComment)
          }
        : undefined,
      secretVersion: el.secretVersion
        ? {
            secretKey: el.secretVersion.key,
            id: el.secretVersion.id,
            version: el.secretVersion.version,
            secretValueHidden,
            secretValue: secretValueHidden
              ? INFISICAL_SECRET_VALUE_HIDDEN_MASK
              : decryptValue(el.secretVersion.encryptedValue),
            secretComment: decryptValue(el.secretVersion.encryptedComment),
            tags: el.secretVersion.tags,
            // The live secret's metadata is stored as raw ciphertext while the commit's proposed metadata is
            // base64 encoded, so the two decode differently.
            secretMetadata: el.oldSecretMetadata?.map((meta) => ({
              key: meta.key,
              isEncrypted: Boolean(meta.encryptedValue),
              value: meta.encryptedValue
                ? decryptor({ cipherTextBlob: Buffer.from(meta.encryptedValue) }).toString()
                : meta.value || ""
            })),
            skipMultilineEncoding: el.secretVersion.skipMultilineEncoding
          }
        : undefined
    };
  });

export type TFormattedSecretApprovalCommitV2Bridge = ReturnType<typeof formatSecretApprovalCommitsV2Bridge>[number];

export const formatImportPinLinesAsCommits = ({
  lines,
  tagsBySecretId,
  lastRecordedTagsBySecretId,
  decryptor,
  canReadSecretValue
}: {
  lines: TSecretChangeRequestImportVersionLine[];
  tagsBySecretId: Record<string, { slug: string }[] | undefined>;
  lastRecordedTagsBySecretId: Record<string, { slug: string }[] | undefined>;
  decryptor: (arg: { cipherTextBlob: Buffer }) => Buffer;
  canReadSecretValue: TImportPinLineValueAccess;
}) =>
  lines.flatMap((line) => {
    const shownVersion = line.toVersion ?? line.fromVersion;
    if (!shownVersion) return [];

    const authorizingTagSets = toAuthorizingTagSets({
      tags: (line.secretId && tagsBySecretId[line.secretId]) || [],
      lastRecordedTags: (line.secretId && lastRecordedTagsBySecretId[line.secretId]) || []
    });
    const versionFolderIds = unique(
      [line.toVersion, line.fromVersion].flatMap((version) => (version ? [version.folderId] : []))
    );
    const secretValueHidden = !versionFolderIds.every((folderId) =>
      authorizingTagSets.every((tags) => canReadSecretValue(folderId, tags))
    );
    const decryptValue = (encryptedValue?: Buffer | null) =>
      encryptedValue ? decryptor({ cipherTextBlob: encryptedValue }).toString() : "";
    const readValue = (encryptedValue?: Buffer | null) =>
      secretValueHidden ? INFISICAL_SECRET_VALUE_HIDDEN_MASK : decryptValue(encryptedValue);

    const previousVersion = line.fromVersion
      ? {
          id: line.fromVersion.id,
          version: line.fromVersion.version,
          secretKey: line.fromVersion.key,
          secretValueHidden,
          secretValue: readValue(line.fromVersion.encryptedValue),
          secretComment: decryptValue(line.fromVersion.encryptedComment),
          tags: [],
          secretMetadata: [],
          skipMultilineEncoding: line.fromVersion.skipMultilineEncoding
        }
      : undefined;

    return [
      {
        id: line.id,
        op: toCommitOperation(line.op),
        secretKey: shownVersion.key,
        secretValueHidden,
        secretValue: line.toVersion ? readValue(line.toVersion.encryptedValue) : undefined,
        secretComment: line.toVersion ? decryptValue(line.toVersion.encryptedComment) : undefined,
        skipMultilineEncoding: line.toVersion?.skipMultilineEncoding ?? undefined,
        isRotatedSecret: false,
        tags: [],
        secretMetadata: [],
        createdAt: line.createdAt,
        updatedAt: line.updatedAt,
        secret:
          previousVersion && line.secretId
            ? {
                id: line.secretId,
                version: previousVersion.version,
                secretKey: previousVersion.secretKey,
                secretValueHidden,
                secretValue: previousVersion.secretValue,
                secretComment: previousVersion.secretComment
              }
            : undefined,
        secretVersion: previousVersion
      }
    ];
  });

export type TFormattedImportPinCommit = ReturnType<typeof formatImportPinLinesAsCommits>[number];
