import { randomUUID } from "node:crypto";

import { TUserEncryptionKeys, TUsers, TUsersInsert, UsersSchema } from "@app/db/schemas";
import { StateConflictError } from "@app/domains/lib/errors";
import { AuthMethod } from "@app/lib/auth/actor-types";

import { User } from "../models/user";
import { TPasswordHandshakeKeys, TUserAccount, TUserProfile, TUserStore } from "../services/dependencies";

type TKeyMaterial = Partial<
  Pick<
    TUserEncryptionKeys,
    | "publicKey"
    | "encryptedPrivateKey"
    | "iv"
    | "tag"
    | "salt"
    | "protectedKey"
    | "protectedKeyIV"
    | "protectedKeyTag"
    | "verifier"
    | "clientPublicKey"
    | "serverPrivateKey"
  >
>;

const usernameTaken = () => new StateConflictError({ message: "An account with this username already exists" });

export class InMemoryUserStore implements TUserStore {
  private readonly rows = new Map<string, TUsers>();

  private readonly keys = new Map<string, TKeyMaterial>();

  // userId -> the orgs listAccountsByEmail reports; tests set it.
  readonly organizations = new Map<string, { name: string; slug: string }[]>();

  // Users holding a membership or a group membership, which Access Control owns; tests set it.
  readonly membershipHolders = new Set<string>();

  // Fills what the database defaults, like the integration factory.
  add(overrides: Partial<TUsersInsert> & { id?: string; updatedAt?: Date } = {}, keyMaterial?: TKeyMaterial): TUsers {
    const id = overrides.id ?? randomUUID();
    const email = `${id}@unit.test`;
    const now = new Date();
    const row = UsersSchema.parse({
      username: email,
      email,
      firstName: "Test",
      lastName: id,
      isAccepted: true,
      isEmailVerified: true,
      authMethods: [AuthMethod.EMAIL],
      createdAt: now,
      updatedAt: now,
      ...overrides,
      id
    });
    this.rows.set(id, row);
    if (keyMaterial) this.keys.set(id, keyMaterial);
    return row;
  }

  setPassword(userId: string, hashedPassword: string): void {
    this.rows.set(userId, { ...(this.rows.get(userId) as TUsers), hashedPassword });
  }

  row(userId: string): TUsers | undefined {
    const row = this.rows.get(userId);
    return row ? { ...row } : undefined;
  }

  async findById(userId: string): Promise<User | null> {
    const row = this.rows.get(userId);
    return row ? User.restore(row) : null;
  }

  async findByUsername(username: string): Promise<User | null> {
    const row = [...this.rows.values()].find((candidate) => candidate.username === username);
    return row ? User.restore(row) : null;
  }

  async findProfile(userId: string): Promise<Omit<TUserProfile, "encryptionVersion"> | null> {
    const row = this.rows.get(userId);
    if (!row) return null;
    const keys = this.keys.get(userId) ?? {};
    return {
      ...row,
      publicKey: keys.publicKey ?? null,
      encryptedPrivateKey: keys.encryptedPrivateKey ?? null,
      iv: keys.iv ?? null,
      tag: keys.tag ?? null,
      salt: keys.salt ?? null,
      protectedKey: keys.protectedKey ?? null,
      protectedKeyIV: keys.protectedKeyIV ?? null,
      protectedKeyTag: keys.protectedKeyTag ?? null,
      hashedPassword: null
    };
  }

  async listAccountsByEmail(email: string): Promise<TUserAccount[]> {
    return [...this.rows.values()]
      .filter((row) => row.email === email)
      .map((row) => ({ ...row, organizations: this.organizations.get(row.id) ?? [] }));
  }

  async saveName(user: User): Promise<User> {
    const { id, firstName, lastName } = user.toJSON();
    return this.update(id, { firstName, lastName });
  }

  async saveAuthMethods(user: User): Promise<User> {
    const { id, authMethods } = user.toJSON();
    const changes = user.isPasswordCleared ? { authMethods, hashedPassword: null } : { authMethods };
    return this.update(id, changes);
  }

  async saveMfaActivation(user: User): Promise<User> {
    const { id, isMfaEnabled, selectedMfaMethod } = user.toJSON();
    return this.update(id, { isMfaEnabled, selectedMfaMethod });
  }

  async saveMfaEnabled(user: User): Promise<User> {
    const { id, isMfaEnabled } = user.toJSON();
    return this.update(id, { isMfaEnabled });
  }

  async saveSelectedMfaMethod(user: User): Promise<User> {
    const { id, selectedMfaMethod } = user.toJSON();
    return this.update(id, { selectedMfaMethod });
  }

  async incrementFailedMfaAttempts(userId: string): Promise<User | null> {
    const row = this.rows.get(userId);
    if (!row) return null;
    return this.update(userId, { consecutiveFailedMfaAttempts: (row.consecutiveFailedMfaAttempts ?? 0) + 1 });
  }

  async saveMfaLock(user: User): Promise<User> {
    const { id, isLocked, temporaryLockDateEnd } = user.toJSON();
    return this.update(id, { isLocked, temporaryLockDateEnd });
  }

  async resetMfaFailures(userId: string): Promise<void> {
    this.update(userId, { consecutiveFailedMfaAttempts: 0, temporaryLockDateEnd: null });
  }

  async unlock(userId: string): Promise<void> {
    this.update(userId, { consecutiveFailedMfaAttempts: 0, isLocked: false, temporaryLockDateEnd: null });
  }

  async savePassword(user: User): Promise<User> {
    const { id, hashedPassword } = user.toJSON();
    return this.update(id, { hashedPassword });
  }

  async savePasswordSetup(user: User): Promise<User> {
    const { id, hashedPassword, authMethods } = user.toJSON();
    return this.update(id, { hashedPassword, authMethods });
  }

  async saveEmail(user: User): Promise<User> {
    const { id, email, username, authMethods } = user.toJSON();
    return this.update(id, { email, username, authMethods });
  }

  keyMaterial(userId: string): TKeyMaterial | undefined {
    const keys = this.keys.get(userId);
    return keys ? { ...keys } : undefined;
  }

  async listByIds(userIds: string[]): Promise<User[]> {
    return userIds
      .map((id) => this.rows.get(id))
      .filter((row): row is TUsers => Boolean(row && !row.isGhost))
      .map((row) => User.restore(row));
  }

  async deleteOrphans({ updatedBefore, limit }: { updatedBefore: Date; limit: number }): Promise<number> {
    const orphans = [...this.rows.values()]
      .filter(
        (row) =>
          !row.isAccepted &&
          !row.hashedPassword &&
          !row.isGhost &&
          !row.superAdmin &&
          new Date(row.updatedAt).getTime() < updatedBefore.getTime() &&
          !this.membershipHolders.has(row.id)
      )
      .slice(0, limit);
    orphans.forEach((row) => {
      this.rows.delete(row.id);
      this.keys.delete(row.id);
    });
    return orphans.length;
  }

  async listByUsernames(usernames: string[]): Promise<User[]> {
    return [...this.rows.values()].filter((row) => usernames.includes(row.username)).map((row) => User.restore(row));
  }

  async findOrInsertInvited(user: User): Promise<User> {
    const existing = [...this.rows.values()].find((row) => row.username === user.username);
    if (!existing) return this.insert(user);
    const touched = { ...existing, updatedAt: new Date() };
    this.rows.set(existing.id, touched);
    return User.restore(touched);
  }

  async ensureKeyPlaceholder(userId: string): Promise<void> {
    if (!this.keys.has(userId)) this.keys.set(userId, {});
  }

  hasKeyRow(userId: string): boolean {
    return this.keys.has(userId);
  }

  async insert(user: User): Promise<User> {
    const record = user.toJSON();
    if ([...this.rows.values()].some((row) => row.username === record.username)) throw usernameTaken();
    const row = UsersSchema.parse(record);
    this.rows.set(row.id, row);
    return User.restore(row);
  }

  async saveVerification(user: User): Promise<User> {
    const { id, isAccepted, isEmailVerified } = user.toJSON();
    return this.update(id, { isAccepted, isEmailVerified });
  }

  async touch(userId: string): Promise<boolean> {
    if (!this.rows.has(userId)) return false;
    this.update(userId, {});
    return true;
  }

  async saveEmailVerified(user: User): Promise<User> {
    const { id, isEmailVerified } = user.toJSON();
    return this.update(id, { isEmailVerified });
  }

  async saveSignupCompletion(user: User): Promise<User> {
    const { id, firstName, lastName, hashedPassword, isAccepted } = user.toJSON();
    return this.update(id, { firstName, lastName, hashedPassword, isAccepted });
  }

  async saveProviderVerification(user: User): Promise<User> {
    const { id, isAccepted, isEmailVerified, isGoogleVerified, isGitHubVerified, isGitLabVerified } = user.toJSON();
    return this.update(id, { isAccepted, isEmailVerified, isGoogleVerified, isGitHubVerified, isGitLabVerified });
  }

  async saveServerAdmin(user: User): Promise<User> {
    const { id, superAdmin } = user.toJSON();
    return this.update(id, { superAdmin });
  }

  async countServerAdmins(): Promise<number> {
    return [...this.rows.values()].filter((row) => row.superAdmin).length;
  }

  async listServerAdminEmails(): Promise<string[]> {
    return [...this.rows.values()].flatMap((row) => (row.superAdmin && row.email ? [row.email] : []));
  }

  async listServerAdminIds(): Promise<string[]> {
    return [...this.rows.values()].filter((row) => row.superAdmin).map((row) => row.id);
  }

  async listByEmail(email: string): Promise<User[]> {
    return [...this.rows.values()].filter((row) => row.email === email).map((row) => User.restore(row));
  }

  async saveUsername(user: User): Promise<User> {
    const { id, username } = user.toJSON();
    return this.update(id, { username });
  }

  async deleteByIds(userIds: string[]): Promise<User[]> {
    return [...new Set(userIds)].flatMap((id) => {
      const row = this.rows.get(id);
      if (!row) return [];
      this.rows.delete(id);
      this.keys.delete(id);
      return [User.restore(row)];
    });
  }

  async listForServerAdmin({
    limit,
    offset,
    searchTerm,
    adminsOnly
  }: {
    limit: number;
    offset: number;
    searchTerm: string;
    adminsOnly: boolean;
  }): Promise<{ users: TUsers[]; total: number }> {
    const term = searchTerm.toLowerCase();
    // Postgres compares lower("username") with the term as typed, so an upper-case term never matches the username.
    const matches = [...this.rows.values()]
      .filter((row) => !row.isGhost && (!adminsOnly || row.superAdmin))
      .filter(
        (row) =>
          !term ||
          [row.email, row.firstName, row.lastName].some((field) => field?.toLowerCase().includes(term)) ||
          row.username.toLowerCase().includes(searchTerm)
      )
      .sort((a, b) => a.username.localeCompare(b.username));
    return { users: matches.slice(offset, offset + limit).map((row) => ({ ...row })), total: matches.length };
  }

  async saveDevices(user: User): Promise<User> {
    const { id, devices } = user.toJSON();
    return this.update(id, { devices });
  }

  async saveProviderLink(user: User): Promise<User> {
    const { id, authMethods, firstName, lastName, isGoogleVerified, isGitHubVerified, isGitLabVerified } =
      user.toJSON();
    return this.update(id, { authMethods, firstName, lastName, isGoogleVerified, isGitHubVerified, isGitLabVerified });
  }

  async saveProviderEmail(user: User): Promise<User> {
    const { id, username, email, isGoogleVerified, isGitHubVerified, isGitLabVerified } = user.toJSON();
    return this.update(id, { username, email, isGoogleVerified, isGitHubVerified, isGitLabVerified });
  }

  async saveIdentity(user: User): Promise<User> {
    const { id, firstName, lastName, email, username } = user.toJSON();
    if ([...this.rows.values()].some((row) => row.username === username && row.id !== id)) throw usernameTaken();
    return this.update(id, { firstName, lastName, email, username });
  }

  async incrementFailedPasswordAttempts(userId: string): Promise<void> {
    const row = this.rows.get(userId);
    if (row)
      this.update(userId, { consecutiveFailedPasswordAttempts: (row.consecutiveFailedPasswordAttempts ?? 0) + 1 });
  }

  async resetFailedPasswordAttempts(userId: string): Promise<void> {
    if (this.rows.has(userId)) this.update(userId, { consecutiveFailedPasswordAttempts: 0 });
  }

  async listPasswordHandshakeKeys(username: string): Promise<TPasswordHandshakeKeys[]> {
    return [...this.rows.values()]
      .filter((row) => !row.isGhost && row.username.toLowerCase() === username.toLowerCase() && this.keys.has(row.id))
      .map((row) => {
        const keys = this.keys.get(row.id) as TKeyMaterial;
        return {
          userId: row.id,
          username: row.username,
          isAccepted: Boolean(row.isAccepted),
          authMethods: row.authMethods ?? [],
          salt: keys.salt ?? null,
          verifier: keys.verifier ?? null
        };
      });
  }

  async saveSrpHandshake({
    userId,
    clientPublicKey,
    serverPrivateKey
  }: {
    userId: string;
    clientPublicKey: string;
    serverPrivateKey: string;
  }): Promise<{ salt: string | null } | null> {
    const keys = this.keys.get(userId);
    if (!keys) return null;
    this.keys.set(userId, { ...keys, clientPublicKey, serverPrivateKey });
    return { salt: keys.salt ?? null };
  }

  snapshot(): unknown {
    return new Map([...this.rows].map(([id, row]) => [id, { ...row }]));
  }

  restore(snapshot: unknown): void {
    this.rows.clear();
    (snapshot as Map<string, TUsers>).forEach((row, id) => this.rows.set(id, { ...row }));
  }

  private update(id: string, changes: Partial<TUsers>): User {
    const { username } = changes;
    if (
      username !== undefined &&
      [...this.rows.values()].some((other) => other.id !== id && other.username === username)
    ) {
      throw usernameTaken();
    }
    const row = { ...(this.rows.get(id) as TUsers), ...changes, updatedAt: new Date() };
    this.rows.set(id, row);
    return User.restore(row);
  }
}
