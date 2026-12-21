import { Knex } from "knex";

export const runAfterCommit = async (tx: Knex | undefined, fn: () => unknown) => {
  const commit = (tx as Partial<Knex.Transaction> | undefined)?.executionPromise;
  if (commit) {
    void commit.then(fn, () => undefined);
  } else {
    await fn();
  }
};
