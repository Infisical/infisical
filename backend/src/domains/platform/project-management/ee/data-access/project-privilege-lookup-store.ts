import { TableName, TIdentities, TUsers } from "@app/db/schemas";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { TProjectPrivilegeLookupStore } from "../services/dependencies";

// Declared exception: users and identities belong to User Accounts and Machine Identities; read here until they
// expose them.
export class ProjectPrivilegeLookupStore implements TProjectPrivilegeLookupStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findUser(userId: string, options?: TReadOptions) {
    try {
      const row = await this.connection
        .reader(options)<TUsers>(TableName.Users)
        .where({ id: userId })
        .first("username", "email", "firstName", "lastName", "superAdmin");
      return row
        ? {
            username: row.username,
            email: row.email ?? null,
            firstName: row.firstName ?? null,
            lastName: row.lastName ?? null,
            superAdmin: Boolean(row.superAdmin)
          }
        : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindPrivilegeUser" });
    }
  }

  async findIdentity(identityId: string, options?: TReadOptions) {
    try {
      const row = await this.connection
        .reader(options)<TIdentities>(TableName.Identity)
        .where({ id: identityId })
        .first("name");
      return row ? { name: row.name } : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindPrivilegeIdentity" });
    }
  }
}
