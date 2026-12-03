import { randomUUID } from "node:crypto";

import { TUserEncryptionKeys, TUsers, TUsersInsert, UsersSchema } from "@app/db/schemas";
import { AuthMethod } from "@app/lib/auth/actor-types";

import { User } from "../models/user";
import { TUserAccount, TUserProfile, TUserStore } from "../services/dependencies";

type TKeyMaterial = Partial<
  Pick<
    TUserEncryptionKeys,
    "publicKey" | "encryptedPrivateKey" | "iv" | "tag" | "salt" | "protectedKey" | "protectedKeyIV" | "protectedKeyTag"
  >
>;

export class InMemoryUserStore implements TUserStore {
  private readonly rows = new Map<string, TUsers>();

  private readonly keys = new Map<string, TKeyMaterial>();

  // userId -> the orgs listAccountsByEmail reports; tests set it.
  readonly organizations = new Map<string, { name: string; slug: string }[]>();

  // Fills what the database defaults, like the integration factory.
  add(overrides: Partial<TUsersInsert> & { id?: string } = {}, keyMaterial?: TKeyMaterial): TUsers {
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

  snapshot(): unknown {
    return new Map([...this.rows].map(([id, row]) => [id, { ...row }]));
  }

  restore(snapshot: unknown): void {
    this.rows.clear();
    (snapshot as Map<string, TUsers>).forEach((row, id) => this.rows.set(id, { ...row }));
  }

  private update(id: string, changes: Partial<TUsers>): User {
    const row = { ...(this.rows.get(id) as TUsers), ...changes, updatedAt: new Date() };
    this.rows.set(id, row);
    return User.restore(row);
  }
}
