// What a store may do depends on its connection: one transaction, or the pool.
export type TInMemoryStoreAccess = {
  assertInTransaction(operation: string): void;
  assertCanWrite(): void;
};

export const transactionAccess: TInMemoryStoreAccess = {
  assertInTransaction: () => undefined,
  assertCanWrite: () => undefined
};

export const poolAccess = (isInsideRun: () => boolean): TInMemoryStoreAccess => ({
  assertInTransaction: (operation) => {
    throw new Error(`${operation} must run inside a transaction`);
  },
  assertCanWrite: () => {
    if (isInsideRun()) {
      throw new Error("This write would commit on another connection: use the stores the transaction runner gives");
    }
  }
});
