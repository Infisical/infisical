import { TRunContext, TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";

// Runs the work inside the real transaction, then fails before it commits, so every write the work made must roll back.
// A test that only fails the last step cannot show that step rolls back; this can.
export class AbortingTransactionRunner<TStores> implements TTransactionRunner<TStores> {
  static readonly MESSAGE = "aborted before commit";

  constructor(private readonly inner: TTransactionRunner<TStores>) {}

  within(tx: TTransaction): TTransactionRunner<TStores> {
    return this.inner.within(tx);
  }

  async run<T>(work: (ctx: TRunContext<TStores>) => Promise<T>): Promise<T> {
    return this.inner.run(async (ctx) => {
      await work(ctx);
      throw new Error(AbortingTransactionRunner.MESSAGE);
    });
  }
}
