import { TRootKeyReencryptor } from "../dependencies";

// Every table that stores values encrypted with the root key, each with the re-encryptor its owner registered. Sealed
// when KMS Core starts, so the re-encryption job always walks the same tables.
export class RootKeyReencryptors {
  private readonly byTable = new Map<string, TRootKeyReencryptor>();

  private sealed = false;

  register(reencryptor: TRootKeyReencryptor): void {
    if (this.sealed) {
      throw new Error(`Register the root key re-encryptor for ${reencryptor.table} before KMS Core starts`);
    }
    if (this.byTable.has(reencryptor.table)) {
      throw new Error(`A root key re-encryptor for ${reencryptor.table} is already registered`);
    }
    this.byTable.set(reencryptor.table, reencryptor);
  }

  seal(): void {
    this.sealed = true;
  }

  // In registration order.
  list(): TRootKeyReencryptor[] {
    return [...this.byTable.values()];
  }

  find(table: string): TRootKeyReencryptor | null {
    return this.byTable.get(table) ?? null;
  }

  tables(): string[] {
    return [...this.byTable.keys()];
  }
}
