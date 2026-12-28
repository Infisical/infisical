import { randomUUID } from "node:crypto";

import { asDate } from "@app/lib/fn/dates";

export type TGithubOrgSyncConfigRecord = {
  id: string;
  orgId: string;
  githubOrgName: string;
  isActive?: boolean | null;
  encryptedGithubOrgAccessToken?: Buffer | null;
  createdAt: Date;
  updatedAt: Date;
};

// What an admin sets. The access token arrives encrypted under the org's data key.
export type TGithubOrgSyncSettings = {
  githubOrgName: string;
  isActive: boolean;
  encryptedGithubOrgAccessToken?: Buffer | null;
};

// Syncs the teams of one GitHub organization into the org's groups when members sign in with GitHub. One per org.
export class GithubOrgSyncConfig {
  private constructor(
    readonly id: string,
    readonly orgId: string,
    private orgName: string,
    private isActive: boolean | null | undefined,
    private encryptedGithubOrgAccessToken: Buffer | null | undefined,
    private readonly createdAt: Date,
    private readonly updatedAt: Date
  ) {}

  static create(
    { orgId, githubOrgName, isActive, encryptedGithubOrgAccessToken }: { orgId: string } & TGithubOrgSyncSettings,
    now: Date = new Date()
  ): GithubOrgSyncConfig {
    return new GithubOrgSyncConfig(
      randomUUID(),
      orgId,
      githubOrgName,
      isActive,
      encryptedGithubOrgAccessToken ?? null,
      now,
      now
    );
  }

  static restore(record: TGithubOrgSyncConfigRecord): GithubOrgSyncConfig {
    return new GithubOrgSyncConfig(
      record.id,
      record.orgId,
      record.githubOrgName,
      record.isActive,
      record.encryptedGithubOrgAccessToken,
      asDate(record.createdAt),
      asDate(record.updatedAt)
    );
  }

  get githubOrgName(): string {
    return this.orgName;
  }

  get isSyncEnabled(): boolean {
    return Boolean(this.isActive);
  }

  get encryptedAccessToken(): Buffer | null {
    return this.encryptedGithubOrgAccessToken ?? null;
  }

  // An empty name or token keeps the current one. Returns whether the organization or token changed, so the caller
  // must check the token can read that organization before saving.
  reconfigure(patch: Partial<TGithubOrgSyncSettings>): { mustVerifyAccess: boolean } {
    const mustVerifyAccess = Boolean(patch.githubOrgName || patch.encryptedGithubOrgAccessToken);
    this.orgName = patch.githubOrgName || this.orgName;
    this.isActive = patch.isActive ?? this.isActive;
    this.encryptedGithubOrgAccessToken = patch.encryptedGithubOrgAccessToken || this.encryptedGithubOrgAccessToken;
    return { mustVerifyAccess };
  }

  toJSON(): TGithubOrgSyncConfigRecord {
    return {
      id: this.id,
      orgId: this.orgId,
      githubOrgName: this.orgName,
      isActive: this.isActive,
      encryptedGithubOrgAccessToken: this.encryptedGithubOrgAccessToken,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt
    };
  }
}
