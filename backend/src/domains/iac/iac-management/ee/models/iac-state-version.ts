import { randomUUID } from "node:crypto";

export type TIacStateVersionRecord = {
  id: string;
  projectId: string;
  version: number;
  runId: string | null;
  createdByUserId: string | null;
  checksum: string;
  lineage: string;
  resourceCount: number;
  sizeBytes: number;
  createdAt: Date;
};

// The metadata of one stored state. The encrypted bytes travel beside it, never on it, so listing versions never
// loads them.
export class IacStateVersion {
  private constructor(private readonly record: TIacStateVersionRecord) {}

  // `previousVersion` is read under the project lock, which is what keeps versions gapless and in write order.
  static create(input: {
    projectId: string;
    previousVersion: number;
    runId: string | null;
    createdByUserId: string | null;
    checksum: string;
    lineage: string;
    resourceCount: number;
    sizeBytes: number;
    now: Date;
  }): IacStateVersion {
    const { previousVersion, now, ...rest } = input;
    return new IacStateVersion({ id: randomUUID(), version: previousVersion + 1, createdAt: now, ...rest });
  }

  static restore(record: TIacStateVersionRecord): IacStateVersion {
    return new IacStateVersion({ ...record });
  }

  get id() {
    return this.record.id;
  }

  get projectId() {
    return this.record.projectId;
  }

  get version() {
    return this.record.version;
  }

  get checksum() {
    return this.record.checksum;
  }

  toJSON(): TIacStateVersionRecord {
    return { ...this.record };
  }
}
