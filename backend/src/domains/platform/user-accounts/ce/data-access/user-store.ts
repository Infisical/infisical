import { AccessScope, TableName, TUsers, UsersSchema } from "@app/db/schemas";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";
import { selectAllTableCols, sqlNestRelationships } from "@app/lib/knex";

import { User } from "../models/user";
import { TUserAccount, TUserProfile, TUserStore } from "../services/dependencies";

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
        .first()) as (TUsers & Omit<TUserProfile, keyof TUsers>) | undefined;
      return row ? { ...row, hashedPassword: null } : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find user profile" });
    }
  }

  async listAccountsByEmail(email: string, options?: TReadOptions): Promise<TUserAccount[]> {
    try {
      const knex = this.connection.reader(options);
      const rows = await knex(TableName.Users)
        .where({ email })
        .leftJoin(TableName.Membership, (qb) => {
          void qb
            .on(`${TableName.Membership}.actorUserId`, `${TableName.Users}.id`)
            .andOn(`${TableName.Membership}.scope`, knex.raw("?", [AccessScope.Organization]));
        })
        .leftJoin(TableName.Organization, `${TableName.Organization}.id`, `${TableName.Membership}.scopeOrgId`)
        .select(selectAllTableCols(TableName.Users))
        .select(
          knex.ref("name").withSchema(TableName.Organization).as("orgName"),
          knex.ref("slug").withSchema(TableName.Organization).as("orgSlug")
        );
      return sqlNestRelationships({
        data: rows,
        key: "id",
        parentMapper: (row) => UsersSchema.parse(row),
        childrenMapper: [
          {
            key: "orgSlug",
            label: "organizations" as const,
            mapper: ({ orgSlug, orgName }) => ({ slug: orgSlug as string, name: orgName as string })
          }
        ]
      });
    } catch (error) {
      throw new DatabaseError({ error, name: "List user accounts by email" });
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

  private async update(id: string, changes: Partial<TUsers>, name: string): Promise<User> {
    try {
      const [row] = (await this.connection
        .writer()(TableName.Users)
        .where("id", id)
        .update(changes)
        .returning("*")) as TUsers[];
      return User.restore(row);
    } catch (error) {
      throw new DatabaseError({ error, name });
    }
  }
}
