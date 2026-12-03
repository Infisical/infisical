import { TableName, TWebauthnCredentials } from "@app/db/schemas";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { WebAuthnCredential } from "../models/webauthn-credential";
import { TNewWebAuthnCredential, TWebAuthnCredentialStore } from "../services/dependencies";

const toModel = (row: TWebauthnCredentials) =>
  WebAuthnCredential.restore({
    id: row.id,
    userId: row.userId,
    credentialId: row.credentialId,
    publicKey: row.publicKey,
    // bigint columns come back from the driver as strings
    counter: Number(row.counter),
    transports: row.transports ?? null,
    name: row.name ?? null,
    lastUsedAt: row.lastUsedAt ?? null,
    createdAt: row.createdAt
  });

export class WebAuthnCredentialStore implements TWebAuthnCredentialStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findById(id: string, options?: TReadOptions): Promise<WebAuthnCredential | null> {
    try {
      const row = (await this.connection.reader(options)(TableName.WebAuthnCredential).where({ id }).first()) as
        | TWebauthnCredentials
        | undefined;
      return row ? toModel(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find passkey by id" });
    }
  }

  async findByCredentialId(credentialId: string, options?: TReadOptions): Promise<WebAuthnCredential | null> {
    try {
      const row = (await this.connection
        .reader(options)(TableName.WebAuthnCredential)
        .where({ credentialId })
        .first()) as TWebauthnCredentials | undefined;
      return row ? toModel(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name: "Find passkey by credential id" });
    }
  }

  async listByUser(userId: string, options?: TReadOptions): Promise<WebAuthnCredential[]> {
    try {
      const rows = (await this.connection
        .reader(options)(TableName.WebAuthnCredential)
        .where({ userId })
        .orderBy("createdAt", "asc")) as TWebauthnCredentials[];
      return rows.map(toModel);
    } catch (error) {
      throw new DatabaseError({ error, name: "List passkeys by user" });
    }
  }

  async insert(credential: TNewWebAuthnCredential): Promise<WebAuthnCredential> {
    try {
      const [row] = (await this.connection
        .writer()(TableName.WebAuthnCredential)
        .insert(credential)
        .returning("*")) as TWebauthnCredentials[];
      return toModel(row);
    } catch (error) {
      throw new DatabaseError({ error, name: "Insert passkey" });
    }
  }

  async saveName(credential: WebAuthnCredential): Promise<WebAuthnCredential | null> {
    const { id, name } = credential.toJSON();
    return this.update(id, { name }, "Save passkey name");
  }

  async saveUse(credential: WebAuthnCredential): Promise<WebAuthnCredential | null> {
    const { id, counter, lastUsedAt } = credential.toJSON();
    return this.update(id, { counter, lastUsedAt }, "Save passkey use");
  }

  private async update(
    id: string,
    patch: Partial<Pick<TWebauthnCredentials, "name" | "counter" | "lastUsedAt">>,
    name: string
  ): Promise<WebAuthnCredential | null> {
    try {
      const [row] = (await this.connection
        .writer()(TableName.WebAuthnCredential)
        .where({ id })
        .update(patch)
        .returning("*")) as TWebauthnCredentials[];
      return row ? toModel(row) : null;
    } catch (error) {
      throw new DatabaseError({ error, name });
    }
  }

  async delete(credential: WebAuthnCredential): Promise<void> {
    try {
      await this.connection.writer()(TableName.WebAuthnCredential).where({ id: credential.id }).delete();
    } catch (error) {
      throw new DatabaseError({ error, name: "Delete passkey" });
    }
  }
}
