import { assertReencryptedColumns } from "../data-access/root-key-value-table";
import { TRootKeyReencryptor, TRootKeyValueRow, TRootKeyValues } from "../services/dependencies";

// Postgres orders a uuid by its bytes, which for lowercase hex is the order of the strings.
export class InMemoryRootKeyValueTable implements TRootKeyReencryptor {
  private readonly rows = new Map<string, Record<string, Buffer | null>>();

  constructor(
    readonly table: string,
    private readonly columns: readonly string[]
  ) {}

  insert(id: string, values: Record<string, Buffer | null>): void {
    this.rows.set(id, { ...values });
  }

  read(id: string, column: string): Buffer | null {
    return this.rows.get(id)?.[column] ?? null;
  }

  write(id: string, column: string, value: Buffer | null): void {
    const row = this.rows.get(id);
    if (row) row[column] = value;
  }

  delete(id: string): void {
    this.rows.delete(id);
  }

  async findAfter(cursor: string | null, limit: number): Promise<TRootKeyValueRow[]> {
    return [...this.rows.keys()]
      .filter((id) => cursor === null || id > cursor)
      .sort()
      .slice(0, limit)
      .map((id) => {
        const values: TRootKeyValues = {};
        this.columns.forEach((column) => {
          const value = this.rows.get(id)?.[column];
          if (value) values[column] = Buffer.from(value);
        });
        return { id, cursor: id, values };
      });
  }

  async saveIfUnchanged(id: string, current: TRootKeyValues, next: TRootKeyValues): Promise<boolean> {
    assertReencryptedColumns(this.table, this.columns, current, next);
    const row = this.rows.get(id);
    if (!row) return false;
    const unchanged = Object.entries(current).every(([column, value]) => row[column]?.equals(value) ?? false);
    if (!unchanged) return false;
    Object.entries(next).forEach(([column, value]) => {
      row[column] = Buffer.from(value);
    });
    return true;
  }

  async count(): Promise<number> {
    return this.rows.size;
  }
}
