import { AuditLogStream, TAuditLogStreamRecord } from "../models/audit-log-stream";
import { TAuditLogStreamChange, TAuditLogStreamStore } from "../services/dependencies";

const cloneRecord = (record: TAuditLogStreamRecord): TAuditLogStreamRecord => ({
  ...record,
  encryptedCredentials: Buffer.from(record.encryptedCredentials),
  filters: record.filters ? structuredClone(record.filters) : null
});

const toStream = (record: TAuditLogStreamRecord) => AuditLogStream.restore(cloneRecord(record));

export class InMemoryAuditLogStreamStore implements TAuditLogStreamStore {
  private rows = new Map<string, TAuditLogStreamRecord>();

  async insert(stream: AuditLogStream): Promise<AuditLogStream> {
    const now = new Date();
    const record = { ...cloneRecord(stream.toJSON()), createdAt: now, updatedAt: now };
    if (this.rows.has(record.id)) throw new Error(`duplicate audit log stream ${record.id}`);
    this.rows.set(record.id, record);
    return toStream(record);
  }

  async update(id: string, { encryptedCredentials, streamMode, filters }: TAuditLogStreamChange) {
    const row = this.rows.get(id);
    if (!row) return null;
    const updated: TAuditLogStreamRecord = {
      ...row,
      encryptedCredentials: Buffer.from(encryptedCredentials),
      failingSince: null,
      lastDeliveryError: null,
      ...(streamMode && { streamMode }),
      ...(filters !== undefined && { filters: filters ? structuredClone(filters) : null }),
      updatedAt: new Date()
    };
    this.rows.set(id, updated);
    return toStream(updated);
  }

  async deleteById(id: string) {
    const row = this.rows.get(id);
    if (!row) return null;
    this.rows.delete(id);
    return toStream(row);
  }

  async findById(id: string) {
    const row = this.rows.get(id);
    return row ? toStream(row) : null;
  }

  async findByIdForUpdate(id: string) {
    return this.findById(id);
  }

  async findManyInOrg({ ids, orgId }: { ids: string[]; orgId: string }) {
    return [...this.rows.values()].filter((row) => ids.includes(row.id) && row.orgId === orgId).map(toStream);
  }

  async findManyByIds(ids: string[]) {
    return [...this.rows.values()].filter((row) => ids.includes(row.id)).map(toStream);
  }

  async listByOrg(orgId: string) {
    return [...this.rows.values()].filter((row) => row.orgId === orgId).map(toStream);
  }

  async listByOrgIds(orgIds: string[]) {
    return [...this.rows.values()].filter((row) => orgIds.includes(row.orgId)).map(toStream);
  }

  async markFailing({ streamId, errorMessage }: { streamId: string; errorMessage: string }) {
    const row = this.rows.get(streamId);
    if (!row) return null;
    if (row.failingSince) {
      this.rows.set(streamId, { ...row, lastDeliveryError: errorMessage, updatedAt: new Date() });
      return null;
    }
    const failingSince = new Date();
    this.rows.set(streamId, { ...row, failingSince, lastDeliveryError: errorMessage, updatedAt: failingSince });
    return failingSince;
  }

  async clearFailing(streamId: string) {
    const row = this.rows.get(streamId);
    if (!row?.failingSince) return;
    this.rows.set(streamId, { ...row, failingSince: null, lastDeliveryError: null, updatedAt: new Date() });
  }

  snapshot(): unknown {
    return new Map([...this.rows].map(([id, row]) => [id, cloneRecord(row)]));
  }

  restore(snapshot: unknown): void {
    this.rows = new Map(
      [...(snapshot as Map<string, TAuditLogStreamRecord>)].map(([id, row]) => [id, cloneRecord(row)])
    );
  }
}
