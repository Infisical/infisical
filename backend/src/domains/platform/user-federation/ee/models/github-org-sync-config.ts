import { randomUUID } from "node:crypto";

import { TGithubOrgSyncConfigs } from "@app/db/schemas";
import { asDate } from "@app/lib/fn/dates";

export type TGithubOrgSyncConfigRecord = TGithubOrgSyncConfigs;

// What an admin sets. The access token arrives encrypted under the org's data key.
export type TGithubOrgSyncSettings = {
  githubOrgName: string;
  isActive: boolean;
  encryptedGithubOrgAccessToken?: Buffer | null;
};

// Syncs the teams of one GitHub organization into the org's groups when members sign in with GitHub. One per org.
export class GithubOrgSyncConfig {
  private constructor(private record: TGithubOrgSyncConfigRecord) {}

  static create(
    { orgId, githubOrgName, isActive, encryptedGithubOrgAccessToken }: { orgId: string } & TGithubOrgSyncSettings,
    now: Date = new Date()
  ): GithubOrgSyncConfig {
    return new GithubOrgSyncConfig({
      id: randomUUID(),
      orgId,
      githubOrgName,
      isActive,
      encryptedGithubOrgAccessToken: encryptedGithubOrgAccessToken ?? null,
      createdAt: now,
      updatedAt: now
    });
  }

  static restore(record: TGithubOrgSyncConfigRecord): GithubOrgSyncConfig {
    return new GithubOrgSyncConfig({
      ...record,
      createdAt: asDate(record.createdAt),
      updatedAt: asDate(record.updatedAt)
    });
  }

  get id(): string {
    return this.record.id;
  }

  get orgId(): string {
    return this.record.orgId;
  }

  get githubOrgName(): string {
    return this.record.githubOrgName;
  }

  get isSyncEnabled(): boolean {
    return Boolean(this.record.isActive);
  }

  get encryptedAccessToken(): Buffer | null {
    return this.record.encryptedGithubOrgAccessToken ?? null;
  }

  // GitHub logins are case-insensitive, so this is how a fetched organization is checked against the configured name.
  namesOrganization(login: string): boolean {
    return login.toLowerCase() === this.record.githubOrgName.toLowerCase();
  }

  // An empty name or token keeps the current one. Returns whether the organization or token changed, so the caller
  // must check the token can read that organization before saving.
  reconfigure(patch: Partial<TGithubOrgSyncSettings>): { mustVerifyAccess: boolean } {
    const mustVerifyAccess = Boolean(patch.githubOrgName || patch.encryptedGithubOrgAccessToken);
    this.record = {
      ...this.record,
      githubOrgName: patch.githubOrgName || this.record.githubOrgName,
      isActive: patch.isActive ?? this.record.isActive,
      encryptedGithubOrgAccessToken: patch.encryptedGithubOrgAccessToken || this.record.encryptedGithubOrgAccessToken
    };
    return { mustVerifyAccess };
  }

  toJSON(): TGithubOrgSyncConfigRecord {
    return { ...this.record };
  }
}
