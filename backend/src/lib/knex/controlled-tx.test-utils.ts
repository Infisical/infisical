import { Knex } from "knex";

// A caller's transaction the test commits or rolls back.
export const controlledTx = () => {
  let commit = () => {};
  let rollback = () => {};
  const executionPromise = new Promise<void>((resolve, reject) => {
    commit = () => resolve();
    rollback = () => reject(new Error("rolled back"));
  });
  executionPromise.catch(() => {});
  return { tx: { isTx: true, executionPromise } as unknown as Knex, commit, rollback };
};
