import type { TMetadataScope } from "@app/domains/platform/audit-log-streams/ce/module";

export type TPamAuditLogAccessRecord = {
  accountIds: string[];
  folderIds: string[];
  isProductAdmin: boolean;
};

// The PAM audit logs an actor may read: an account's logs by its ViewAuditLogs grant, a folder's own logs (those of
// no account) by its grant on the folder, and the logs of neither an account nor a folder by being the product admin.
export class PamAuditLogAccess {
  private constructor(
    private readonly accountIds: string[],
    private readonly folderIds: string[],
    private readonly isProductAdmin: boolean
  ) {}

  // A grant on a folder also covers the logs of the accounts in it.
  static create({
    grantedAccountIds,
    folderIds,
    accountIdsInFolders,
    isProductAdmin
  }: {
    grantedAccountIds: string[];
    folderIds: string[];
    accountIdsInFolders: string[];
    isProductAdmin: boolean;
  }): PamAuditLogAccess {
    const accountIds = folderIds.length
      ? [...new Set([...grantedAccountIds, ...accountIdsInFolders])]
      : grantedAccountIds;
    return new PamAuditLogAccess(accountIds, folderIds, isProductAdmin);
  }

  // No grant and no admin role is an empty scope, which matches no log.
  toMetadataScope(): TMetadataScope {
    return {
      anyOf: [
        ...(this.accountIds.length ? [{ kind: "value" as const, key: "accountId", values: this.accountIds }] : []),
        ...(this.folderIds.length
          ? [{ kind: "value" as const, key: "folderId", values: this.folderIds, withoutKeys: ["accountId"] }]
          : []),
        ...(this.isProductAdmin ? [{ kind: "withoutKeys" as const, keys: ["accountId", "folderId"] }] : [])
      ]
    };
  }

  toJSON(): TPamAuditLogAccessRecord {
    return { accountIds: this.accountIds, folderIds: this.folderIds, isProductAdmin: this.isProductAdmin };
  }
}
