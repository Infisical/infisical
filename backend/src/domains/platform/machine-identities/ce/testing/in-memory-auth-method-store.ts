import { TTrustedIp } from "../models/access-token-policy";
import { TAuthMethodConfig, TAuthMethodConfigRecord } from "../models/auth-method-config";
import { goneSaveError, staleSaveError, unreadSaveError } from "../models/row-version";
import { TAuthMethodStore } from "../services/dependencies";
import { nextVersion } from "./row-version";

// structuredClone turns a Buffer into a plain Uint8Array, and Postgres hands the models Buffers.
const cloneRecord = <T extends object>(record: T): T => {
  const clone = structuredClone(record) as Record<string, unknown>;
  for (const [key, value] of Object.entries(record)) {
    if (Buffer.isBuffer(value)) clone[key] = Buffer.from(value);
  }
  return clone as T;
};

const cloneRows = <T extends object>(rows: Map<string, T>) =>
  new Map([...rows].map(([identityId, row]) => [identityId, cloneRecord(row)]));

// One auth method's config rows, keyed by identity as the table's unique identityId is.
export class InMemoryAuthMethodStore<
  TModel extends TAuthMethodConfig<TRecord>,
  TRecord extends TAuthMethodConfigRecord
> implements TAuthMethodStore<TModel> {
  protected rows = new Map<string, TRecord>();

  constructor(protected readonly restoreModel: (record: TRecord) => TModel) {}

  async findByIdentityId(identityId: string): Promise<TModel | null> {
    const row = this.rows.get(identityId);
    return row ? this.restoreModel(cloneRecord(row)) : null;
  }

  async insert(model: TModel): Promise<TModel> {
    const record = model.toJSON();
    if (this.rows.has(record.identityId)) throw new Error(`duplicate auth method row for ${record.identityId}`);
    const now = new Date();
    this.rows.set(record.identityId, {
      ...cloneRecord(record),
      version: nextVersion(null),
      createdAt: now,
      updatedAt: now
    });
    return (await this.findByIdentityId(record.identityId)) as TModel;
  }

  async update(model: TModel): Promise<TModel> {
    const record = model.toJSON();
    const row = this.rows.get(record.identityId);
    if (record.version === null) throw unreadSaveError("Auth method config");
    if (!row || row.id !== record.id) throw goneSaveError("The identity's auth method");
    if (row.version !== record.version) throw staleSaveError("The identity's authentication settings");
    this.rows.set(record.identityId, {
      ...cloneRecord(record),
      version: nextVersion(row.version),
      createdAt: row.createdAt,
      updatedAt: new Date()
    });
    return (await this.findByIdentityId(record.identityId)) as TModel;
  }

  async deleteByIdentityId(identityId: string): Promise<TModel | null> {
    const deleted = await this.findByIdentityId(identityId);
    this.rows.delete(identityId);
    return deleted;
  }

  async findTrustedIps(identityId: string): Promise<TTrustedIp[] | null> {
    const row = this.rows.get(identityId);
    return row ? structuredClone(row.accessTokenTrustedIps) : null;
  }

  snapshot(): unknown {
    return cloneRows(this.rows);
  }

  restore(snapshot: unknown): void {
    this.rows = cloneRows(snapshot as Map<string, TRecord>);
  }
}
