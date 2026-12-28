import { TableName, TUsers } from "@app/db/schemas";
import { inList, toCount, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { StateConflictError } from "@app/domains/lib/errors";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import { DatabaseError } from "@app/lib/errors";
import { hasPostgresErrorCode } from "@app/lib/errors/postgres";
import { sanitizeSqlLikeString } from "@app/lib/fn";
import { selectAllTableCols } from "@app/lib/knex";

import { User } from "../models/user";
import { TPasswordHandshakeKeys, TUserNameMatch, TUserProfile, TUserStore } from "../services/dependencies";

const usernameTaken = () => new StateConflictError({ message: "An account with this username already exists" });

export class UserStore implements TUserStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findById(userId: string, options?: TReadOptions): Promise<User | null> {
    try {
      const row = (await this.connection.reader(options)(TableName.Users).where("id", userId).first()) as
        | TUsers
        | undefined;
      return row ? User.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find user by id" });
    }
  }

  async findByUsername(username: string, options?: TReadOptions): Promise<User | null> {
    try {
      const row = (await this.connection.reader(options)(TableName.Users).where({ username }).first()) as
        | TUsers
        | undefined;
      return row ? User.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find user by username" });
    }
  }

  async findProfile(userId: string, options?: TReadOptions): Promise<Omit<TUserProfile, "encryptionVersion"> | null> {
    try {
      const knex = this.connection.reader(options);
      const row = (await knex(TableName.Users)
        .leftJoin(TableName.UserEncryptionKey, `${TableName.Users}.id`, `${TableName.UserEncryptionKey}.userId`)
        .where(`${TableName.Users}.id`, userId)
        .select(selectAllTableCols(TableName.Users))
        .select(
          knex.ref("publicKey").withSchema(TableName.UserEncryptionKey),
          knex.ref("iv").withSchema(TableName.UserEncryptionKey),
          knex.ref("salt").withSchema(TableName.UserEncryptionKey),
          knex.ref("tag").withSchema(TableName.UserEncryptionKey),
          knex.ref("protectedKey").withSchema(TableName.UserEncryptionKey),
          knex.ref("protectedKeyIV").withSchema(TableName.UserEncryptionKey),
          knex.ref("protectedKeyTag").withSchema(TableName.UserEncryptionKey),
          knex.ref("encryptedPrivateKey").withSchema(TableName.UserEncryptionKey)
        )
        .first()) as Omit<TUserProfile, "encryptionVersion" | "hashedPassword"> | undefined;
      return row ? { ...row, hashedPassword: null } : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find user profile" });
    }
  }

  async saveName(user: User): Promise<User> {
    const { id, firstName, lastName } = user.toJSON();
    return this.update(id, { firstName, lastName }, "Save user name");
  }

  async saveAuthMethods(user: User): Promise<User> {
    const { id, authMethods } = user.toJSON();
    const changes = user.isPasswordCleared ? { authMethods, hashedPassword: null } : { authMethods };
    return this.update(id, changes, "Save user auth methods");
  }

  async saveMfaActivation(user: User): Promise<User> {
    const { id, isMfaEnabled, selectedMfaMethod } = user.toJSON();
    return this.update(id, { isMfaEnabled, selectedMfaMethod }, "Save user MFA activation");
  }

  async saveMfaEnabled(user: User): Promise<User> {
    const { id, isMfaEnabled } = user.toJSON();
    return this.update(id, { isMfaEnabled }, "Save user MFA enabled");
  }

  async saveSelectedMfaMethod(user: User): Promise<User> {
    const { id, selectedMfaMethod } = user.toJSON();
    return this.update(id, { selectedMfaMethod }, "Save user selected MFA method");
  }

  async incrementFailedMfaAttempts(userId: string): Promise<User | null> {
    try {
      const [row] = (await this.connection
        .writer()(TableName.Users)
        .where("id", userId)
        .increment("consecutiveFailedMfaAttempts", 1)
        .returning("*")) as TUsers[];
      return row ? User.restore(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Increment failed MFA attempts" });
    }
  }

  async saveMfaLock(user: User): Promise<User> {
    const { id, isLocked, temporaryLockDateEnd } = user.toJSON();
    return this.update(id, { isLocked, temporaryLockDateEnd }, "Save user MFA lock");
  }

  async resetMfaFailures(userId: string): Promise<void> {
    await this.update(userId, { consecutiveFailedMfaAttempts: 0, temporaryLockDateEnd: null }, "Reset MFA failures");
  }

  async unlock(userId: string): Promise<void> {
    await this.update(
      userId,
      { consecutiveFailedMfaAttempts: 0, isLocked: false, temporaryLockDateEnd: null },
      "Unlock user"
    );
  }

  async savePassword(user: User): Promise<User> {
    const { id, hashedPassword } = user.toJSON();
    return this.update(id, { hashedPassword }, "Save user password");
  }

  async savePasswordSetup(user: User): Promise<User> {
    const { id, hashedPassword, authMethods } = user.toJSON();
    return this.update(id, { hashedPassword, authMethods }, "Save user password setup");
  }

  async saveEmail(user: User): Promise<User> {
    const { id, email, username, authMethods } = user.toJSON();
    return this.update(id, { email, username, authMethods }, "Save user email");
  }

  async listByIds(userIds: string[], options?: TReadOptions): Promise<User[]> {
    if (!userIds.length) return [];
    try {
      const rows = (await this.connection
        .reader(options)(TableName.Users)
        .whereIn("id", userIds)
        .where({ isGhost: false })) as TUsers[];
      return rows.map((row) => User.restore(row));
    } catch (error) {
      throw new DatabaseError({ error, name: "List users by ids" });
    }
  }

  async searchByIds(
    { userIds, search, limit }: { userIds: string[]; search?: string; limit: number },
    options?: TReadOptions
  ): Promise<TUserNameMatch[]> {
    if (!userIds.length) return [];
    try {
      const knex = this.connection.reader(options);
      const query = knex(TableName.Users)
        .where(inList(knex, "id", userIds, "uuid"))
        .where({ isGhost: false })
        .limit(limit)
        .select("id", "email", "username", "firstName", "lastName");
      if (search) {
        void query.whereRaw(`CONCAT_WS(' ', "firstName", "lastName", "username", "email") ilike ?`, [
          `%${sanitizeSqlLikeString(search)}%`
        ]);
      }
      return (await query) as TUserNameMatch[];
    } catch (error) {
      throw new DatabaseError({ error, name: "Search users by ids" });
    }
  }

  async listByUsernames(usernames: string[], options?: TReadOptions): Promise<User[]> {
    if (!usernames.length) return [];
    try {
      const rows = (await this.connection.reader(options)(TableName.Users).whereIn("username", usernames)) as TUsers[];
      return rows.map((row) => User.restore(row));
    } catch (error) {
      throw new DatabaseError({ error, name: "List users by usernames" });
    }
  }

  async findOrInsertInvited(user: User): Promise<User> {
    try {
      const { devices: _devices, ...record } = user.toJSON();
      const knex = this.connection.writer();
      const [row] = (await knex(TableName.Users)
        .insert(record)
        .onConflict("username")
        // Rewrites the username it already holds, so the existing row comes back from RETURNING.
        .merge(["username"])
        .returning("*")) as TUsers[];
      return User.restore(row);
    } catch (error) {
      throw new DatabaseError({ error, name: "Find or create invited user" });
    }
  }

  async ensureKeyPlaceholder(userId: string): Promise<void> {
    try {
      await this.connection
        .writer()(TableName.UserEncryptionKey)
        .insert({ userId, encryptionVersion: 2 })
        .onConflict("userId")
        .ignore();
    } catch (error) {
      throw new DatabaseError({ error, name: "Create user encryption key placeholder" });
    }
  }

  async insert(user: User): Promise<User> {
    try {
      const { devices, ...record } = user.toJSON();
      const [row] = (await this.connection
        .writer()(TableName.Users)
        .insert({ ...record, ...(devices ? { devices: JSON.stringify(devices) } : {}) })
        .returning("*")) as TUsers[];
      return User.restore(row);
    } catch (error) {
      if (hasPostgresErrorCode(error, DatabaseErrorCode.UniqueViolation)) throw usernameTaken();
      throw new DatabaseError({ error, name: "Create user" });
    }
  }

  async saveVerification(user: User): Promise<User> {
    const { id, isAccepted, isEmailVerified } = user.toJSON();
    return this.update(id, { isAccepted, isEmailVerified }, "Save user verification");
  }

  async saveEmailVerified(user: User): Promise<User> {
    const { id, isEmailVerified } = user.toJSON();
    return this.update(id, { isEmailVerified }, "Save user email verification");
  }

  async saveSignupCompletion(user: User): Promise<User> {
    const { id, firstName, lastName, hashedPassword, isAccepted } = user.toJSON();
    return this.update(id, { firstName, lastName, hashedPassword, isAccepted }, "Save user signup completion");
  }

  async saveProviderVerification(user: User): Promise<User> {
    const { id, isAccepted, isEmailVerified, isGoogleVerified, isGitHubVerified, isGitLabVerified } = user.toJSON();
    return this.update(
      id,
      { isAccepted, isEmailVerified, isGoogleVerified, isGitHubVerified, isGitLabVerified },
      "Save user provider verification"
    );
  }

  async saveServerAdmin(user: User): Promise<User> {
    const { id, superAdmin } = user.toJSON();
    return this.update(id, { superAdmin }, "Save user server admin access");
  }

  async countServerAdmins(options?: TReadOptions): Promise<number> {
    try {
      const result = (await this.connection
        .reader(options)(TableName.Users)
        .where("superAdmin", true)
        .count({ count: "*" })
        .first()) as { count?: string | number } | undefined;
      return toCount(result?.count);
    } catch (error) {
      throw new DatabaseError({ error, name: "Count server admins" });
    }
  }

  async listServerAdminIds(options?: TReadOptions): Promise<string[]> {
    try {
      const rows = (await this.connection.reader(options)(TableName.Users).where("superAdmin", true).select("id")) as {
        id: string;
      }[];
      return rows.map((row) => row.id);
    } catch (error) {
      throw new DatabaseError({ error, name: "List server admin ids" });
    }
  }

  async listServerAdminEmails(options?: TReadOptions): Promise<string[]> {
    try {
      const rows = (await this.connection
        .reader(options)(TableName.Users)
        .where("superAdmin", true)
        .whereNotNull("email")
        .select("email")) as { email: string }[];
      return rows.map((row) => row.email).filter(Boolean);
    } catch (error) {
      throw new DatabaseError({ error, name: "List server admin emails" });
    }
  }

  async listByEmail(email: string, options?: TReadOptions): Promise<User[]> {
    try {
      const rows = (await this.connection.reader(options)(TableName.Users).where({ email })) as TUsers[];
      return rows.map((row) => User.restore(row));
    } catch (error) {
      throw new DatabaseError({ error, name: "List users by email" });
    }
  }

  async saveUsername(user: User): Promise<User> {
    const { id, username } = user.toJSON();
    return this.update(id, { username }, "Save user username");
  }

  async deleteByIds(userIds: string[]): Promise<User[]> {
    if (!userIds.length) return [];
    try {
      const rows = (await this.connection
        .writer()(TableName.Users)
        .whereIn("id", userIds)
        .delete()
        .returning("*")) as TUsers[];
      return rows.map((row) => User.restore(row));
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete users" });
    }
  }

  async listForServerAdmin(
    {
      limit,
      offset,
      searchTerm,
      adminsOnly
    }: { limit: number; offset: number; searchTerm: string; adminsOnly: boolean },
    options?: TReadOptions
  ): Promise<{ users: User[]; total: number }> {
    try {
      let query = this.connection.reader(options)(TableName.Users).where("isGhost", "=", false);
      if (searchTerm) {
        query = query.where((qb) => {
          void qb
            .whereILike("email", `%${sanitizeSqlLikeString(searchTerm)}%`)
            .orWhereILike("firstName", `%${sanitizeSqlLikeString(searchTerm)}%`)
            .orWhereILike("lastName", `%${sanitizeSqlLikeString(searchTerm)}%`)
            .orWhereRaw('lower("username") like ?', `%${sanitizeSqlLikeString(searchTerm)}%`);
        });
      }
      if (adminsOnly) query = query.where("superAdmin", true);
      const countQuery = query.clone();
      const [users, totalResult] = await Promise.all([
        query.orderBy("username").limit(limit).offset(offset).select(selectAllTableCols(TableName.Users)) as Promise<
          TUsers[]
        >,
        countQuery.count("*", { as: "count" }).first() as Promise<{ count?: string | number } | undefined>
      ]);
      return { users: users.map((row) => User.restore(row)), total: toCount(totalResult?.count) };
    } catch (error) {
      throw new DatabaseError({ error, name: "List users for server admin" });
    }
  }

  async saveDevices(user: User): Promise<User> {
    const { id, devices } = user.toJSON();
    // A bare array would be sent as a Postgres array, not as JSON.
    return this.update(id, { devices: JSON.stringify(devices ?? []) }, "Save user devices");
  }

  async saveProviderLink(user: User): Promise<User> {
    const { id, authMethods, firstName, lastName, isGoogleVerified, isGitHubVerified, isGitLabVerified } =
      user.toJSON();
    return this.update(
      id,
      { authMethods, firstName, lastName, isGoogleVerified, isGitHubVerified, isGitLabVerified },
      "Save user provider link"
    );
  }

  async saveProviderEmail(user: User): Promise<User> {
    const { id, username, email, isGoogleVerified, isGitHubVerified, isGitLabVerified } = user.toJSON();
    return this.update(
      id,
      { username, email, isGoogleVerified, isGitHubVerified, isGitLabVerified },
      "Save user provider email"
    );
  }

  async saveIdentity(user: User): Promise<User> {
    const { id, firstName, lastName, email, username } = user.toJSON();
    try {
      const [row] = (await this.connection
        .writer()
        .transaction((savepoint) =>
          savepoint(TableName.Users).where({ id }).update({ firstName, lastName, email, username }).returning("*")
        )) as TUsers[];
      return User.restore(row);
    } catch (error) {
      if (hasPostgresErrorCode(error, DatabaseErrorCode.UniqueViolation)) throw usernameTaken();
      throw new DatabaseError({ error, name: "Save user identity" });
    }
  }

  async incrementFailedPasswordAttempts(userId: string): Promise<void> {
    try {
      await this.connection
        .writer()(TableName.Users)
        .where("id", userId)
        .increment("consecutiveFailedPasswordAttempts", 1);
    } catch (error) {
      throw new DatabaseError({ error, name: "Increment failed password attempts" });
    }
  }

  async resetFailedPasswordAttempts(userId: string): Promise<void> {
    await this.update(userId, { consecutiveFailedPasswordAttempts: 0 }, "Reset failed password attempts");
  }

  async listPasswordHandshakeKeys(username: string): Promise<TPasswordHandshakeKeys[]> {
    try {
      const knex = this.connection.reader();
      const rows = (await knex(TableName.Users)
        .whereRaw('lower("username") = :username', { username: username.toLowerCase() })
        .where({ isGhost: false })
        .join(TableName.UserEncryptionKey, `${TableName.Users}.id`, `${TableName.UserEncryptionKey}.userId`)
        .select(
          knex.ref("userId").withSchema(TableName.UserEncryptionKey),
          knex.ref("username").withSchema(TableName.Users),
          knex.ref("isAccepted").withSchema(TableName.Users),
          knex.ref("authMethods").withSchema(TableName.Users),
          knex.ref("salt").withSchema(TableName.UserEncryptionKey),
          knex.ref("verifier").withSchema(TableName.UserEncryptionKey)
        )) as (Omit<TPasswordHandshakeKeys, "isAccepted" | "authMethods"> & {
        isAccepted: boolean | null;
        authMethods: string[] | null;
      })[];
      return rows.map((row) => ({ ...row, isAccepted: Boolean(row.isAccepted), authMethods: row.authMethods ?? [] }));
    } catch (error) {
      throw new DatabaseError({ error, name: "Find user enc by email" });
    }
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
    try {
      const [row] = (await this.connection
        .writer()(TableName.UserEncryptionKey)
        .where({ userId })
        .update({ clientPublicKey, serverPrivateKey })
        .returning("salt")) as { salt: string | null }[];
      return row ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Update user enc by user id" });
    }
  }

  private async update(id: string, changes: Partial<TUsers>, name: string): Promise<User> {
    try {
      const [row] = (await this.connection
        .writer()(TableName.Users)
        .where("id", id)
        .update(changes)
        .returning("*")) as TUsers[];
      return User.restore(row);
    } catch (error) {
      // username is the only unique index on users besides the key.
      if (hasPostgresErrorCode(error, DatabaseErrorCode.UniqueViolation)) throw usernameTaken();
      throw new DatabaseError({ error, name });
    }
  }
}
