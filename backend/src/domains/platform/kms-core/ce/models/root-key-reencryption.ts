export enum RootKeyReencryptionStatus {
  Running = "running",
  Complete = "complete"
}

export type TRootKeyReencryptionTable = {
  table: string;
  // Row count when the run started. Rows are added and deleted while it runs, so progress is approximate.
  rowsAtStart: number;
  lastRowProcessed: string | null;
  // Pass 1 re-encrypts; each later pass confirms that the one before it left nothing on an older root key.
  passNumber: number;
  rowsChecked: number;
  rowsOnOldKey: number;
  rowsReencrypted: number;
  valuesUnreadable: number;
  completedAt: string | null;
};

export type TRootKeyReencryptionRecord = {
  fromVersion: number;
  toVersion: number;
  status: RootKeyReencryptionStatus;
  startedAt: string;
  completedAt: string | null;
  lastError: string | null;
  tables: TRootKeyReencryptionTable[];
};

export type TRootKeyReencryptionBatch = {
  lastRowProcessed: string | null;
  rowsChecked: number;
  rowsOnOldKey: number;
  rowsReencrypted: number;
  valuesUnreadable: number;
};

// One run of the job that moves every root key value from the retiring key to the write key. A table is complete
// only after a whole pass found nothing left on an older key, so a value written behind the cursor during an earlier
// pass is caught by the next one.
export class RootKeyReencryption {
  private constructor(private readonly record: TRootKeyReencryptionRecord) {}

  static start({
    fromVersion,
    toVersion,
    tables,
    now
  }: {
    fromVersion: number;
    toVersion: number;
    tables: { table: string; rowsAtStart: number }[];
    now: Date;
  }): RootKeyReencryption {
    // With no table to walk there is nothing left on the retiring key.
    const isEmpty = tables.length === 0;
    return new RootKeyReencryption({
      fromVersion,
      toVersion,
      status: isEmpty ? RootKeyReencryptionStatus.Complete : RootKeyReencryptionStatus.Running,
      startedAt: now.toISOString(),
      completedAt: isEmpty ? now.toISOString() : null,
      lastError: null,
      tables: tables.map(({ table, rowsAtStart }) => ({
        table,
        rowsAtStart,
        lastRowProcessed: null,
        passNumber: 1,
        rowsChecked: 0,
        rowsOnOldKey: 0,
        rowsReencrypted: 0,
        valuesUnreadable: 0,
        completedAt: null
      }))
    });
  }

  static restore(record: TRootKeyReencryptionRecord): RootKeyReencryption {
    return new RootKeyReencryption(structuredClone(record));
  }

  get fromVersion(): number {
    return this.record.fromVersion;
  }

  get toVersion(): number {
    return this.record.toVersion;
  }

  get isRunning(): boolean {
    return this.record.status === RootKeyReencryptionStatus.Running;
  }

  get isComplete(): boolean {
    return this.record.status === RootKeyReencryptionStatus.Complete;
  }

  get startedAt(): Date {
    return new Date(this.record.startedAt);
  }

  get completedAt(): Date | null {
    return this.record.completedAt ? new Date(this.record.completedAt) : null;
  }

  get lastError(): string | null {
    return this.record.lastError;
  }

  // Approximate, for an admin watching the run: rows change while it runs. A table on a later pass is only being
  // confirmed, so it counts as walked, and the run reads 100 only once it is complete.
  get percentComplete(): number {
    if (this.isComplete) return 100;
    const total = this.record.tables.reduce((sum, table) => sum + table.rowsAtStart, 0);
    if (total === 0) return 99;
    const walked = this.record.tables.reduce((sum, table) => {
      if (table.completedAt || table.passNumber > 1) return sum + table.rowsAtStart;
      return sum + Math.min(table.rowsChecked, table.rowsAtStart);
    }, 0);
    return Math.min(99, Math.floor((walked / total) * 100));
  }

  isFor(fromVersion: number, toVersion: number): boolean {
    return this.record.fromVersion === fromVersion && this.record.toVersion === toVersion;
  }

  // Tables run one at a time, in the order they were registered.
  currentTable(): Readonly<TRootKeyReencryptionTable> | null {
    return this.record.tables.find((table) => !table.completedAt) ?? null;
  }

  recordBatch(tableName: string, batch: TRootKeyReencryptionBatch): void {
    const table = this.requireTable(tableName);
    table.lastRowProcessed = batch.lastRowProcessed;
    table.rowsChecked += batch.rowsChecked;
    table.rowsOnOldKey += batch.rowsOnOldKey;
    table.rowsReencrypted += batch.rowsReencrypted;
    table.valuesUnreadable += batch.valuesUnreadable;
    this.record.lastError = null;
  }

  // At the end of a pass: complete the table when the pass found nothing, otherwise walk it again from the start.
  finishPass(tableName: string, now: Date): void {
    const table = this.requireTable(tableName);
    if (table.rowsOnOldKey === 0) {
      table.completedAt = now.toISOString();
      if (!this.currentTable()) {
        this.record.status = RootKeyReencryptionStatus.Complete;
        this.record.completedAt = now.toISOString();
      }
      return;
    }
    table.lastRowProcessed = null;
    table.passNumber += 1;
    table.rowsChecked = 0;
    table.rowsOnOldKey = 0;
    table.valuesUnreadable = 0;
  }

  recordError(message: string): void {
    this.record.lastError = message;
  }

  toJSON(): TRootKeyReencryptionRecord {
    return structuredClone(this.record);
  }

  private requireTable(tableName: string): TRootKeyReencryptionTable {
    const table = this.record.tables.find((entry) => entry.table === tableName);
    if (!table) throw new Error(`Root key re-encryption has no table named ${tableName}`);
    return table;
  }
}
