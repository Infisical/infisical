import { StateConflictError } from "@app/domains/lib/errors";

import { ORG_SCOPED_USER_ALIAS_TYPES, TUserAliasRecord, UserAlias, UserAliasType } from "../models/user-alias";
import { TUserAliasStore } from "../services/dependencies";

const SOCIAL_ALIAS_TYPES: string[] = [UserAliasType.GOOGLE, UserAliasType.GITHUB, UserAliasType.GITLAB];

export class InMemoryUserAliasStore implements TUserAliasStore {
  private aliases: TUserAliasRecord[] = [];

  // A legacy-shaped alias for tests: SAML in no org unless given.
  add(
    userId: string,
    overrides: Partial<Pick<TUserAliasRecord, "aliasType" | "externalId" | "orgId" | "emails" | "isEmailVerified">> = {}
  ): UserAlias {
    const alias = UserAlias.create({
      userId,
      aliasType: (overrides.aliasType as UserAliasType) ?? UserAliasType.SAML,
      externalId: overrides.externalId ?? `external-${userId}`,
      emails: overrides.emails ?? [],
      orgId: overrides.orgId ?? null,
      isEmailVerified: overrides.isEmailVerified ?? false
    });
    this.aliases.push(alias.toJSON());
    return alias;
  }

  count(userId: string): number {
    return this.aliases.filter((alias) => alias.userId === userId).length;
  }

  all(): UserAlias[] {
    return this.aliases.map((alias) => UserAlias.restore(alias));
  }

  async deleteByUserId(userId: string): Promise<void> {
    this.aliases = this.aliases.filter((alias) => alias.userId !== userId);
  }

  async deleteInOrg({ userIds, orgId }: { userIds: string[]; orgId: string }): Promise<void> {
    this.aliases = this.aliases.filter((alias) => alias.orgId !== orgId || !userIds.includes(alias.userId));
  }

  async findByExternalId({
    externalId,
    aliasType,
    orgId
  }: {
    externalId: string;
    aliasType: string;
    orgId?: string;
  }): Promise<UserAlias | null> {
    const row = this.aliases.find(
      (alias) =>
        alias.externalId === externalId &&
        alias.aliasType === aliasType &&
        (orgId === undefined || alias.orgId === orgId)
    );
    return row ? UserAlias.restore(row) : null;
  }

  async findOfUser({ id, userId }: { id: string; userId: string }): Promise<UserAlias | null> {
    const row = this.aliases.find((alias) => alias.id === id && alias.userId === userId);
    return row ? UserAlias.restore(row) : null;
  }

  async findAnyByUserId(userId: string): Promise<UserAlias | null> {
    const row = this.aliases.find((alias) => alias.userId === userId);
    return row ? UserAlias.restore(row) : null;
  }

  async listBySsoExternalIds({ externalIds, orgIds }: { externalIds: string[]; orgIds: string[] }) {
    return this.aliases
      .filter(
        (alias) =>
          externalIds.includes(alias.externalId) &&
          (ORG_SCOPED_USER_ALIAS_TYPES as string[]).includes(alias.aliasType) &&
          Boolean(alias.orgId && orgIds.includes(alias.orgId))
      )
      .map((alias) => UserAlias.restore(alias));
  }

  async listTypesByUserId(userId: string): Promise<string[]> {
    return [...new Set(this.aliases.filter((alias) => alias.userId === userId).map((alias) => alias.aliasType))];
  }

  async listVerifiedByUserIds({ userIds, aliasType }: { userIds: string[]; aliasType: string }) {
    return this.aliases
      .filter((alias) => userIds.includes(alias.userId) && alias.aliasType === aliasType && alias.isEmailVerified)
      .map((alias) => UserAlias.restore(alias));
  }

  async insert(alias: UserAlias): Promise<UserAlias> {
    const record = alias.toJSON();
    const isTaken =
      SOCIAL_ALIAS_TYPES.includes(record.aliasType) &&
      this.aliases.some(
        (existing) => existing.externalId === record.externalId && existing.aliasType === record.aliasType
      );
    if (isTaken) throw new StateConflictError({ message: "This identity provider account is already linked" });
    this.aliases.push(record);
    return UserAlias.restore(record);
  }

  async saveEmailVerified(alias: UserAlias): Promise<UserAlias> {
    return this.update(alias.id, { isEmailVerified: alias.isEmailVerified });
  }

  async saveEmails(alias: UserAlias): Promise<UserAlias> {
    return this.update(alias.id, { emails: alias.emails, isEmailVerified: alias.isEmailVerified });
  }

  snapshot(): unknown {
    return this.aliases.map((alias) => ({ ...alias }));
  }

  restore(snapshot: unknown): void {
    this.aliases = (snapshot as TUserAliasRecord[]).map((alias) => ({ ...alias }));
  }

  private update(id: string, changes: Partial<TUserAliasRecord>): UserAlias {
    const index = this.aliases.findIndex((alias) => alias.id === id);
    this.aliases[index] = { ...this.aliases[index], ...changes, updatedAt: new Date() };
    return UserAlias.restore(this.aliases[index]);
  }
}
