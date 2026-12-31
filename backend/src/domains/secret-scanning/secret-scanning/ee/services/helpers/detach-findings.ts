import type { TFindingScope, TSecretScanningTransactionRunner } from "../dependencies";

const DETACH_BATCH_SIZE = 1000;

// Call it before a delete's transaction, so a large delete never holds the project's lock, which every scan saving
// findings in the project waits on, for all of its findings at once. The delete's own detachResources then only takes
// what scans saved since.
export const detachFindingsInBatches = async (
  transactionRunner: TSecretScanningTransactionRunner,
  scope: TFindingScope
): Promise<void> => {
  let detachedCount: number;
  do {
    // eslint-disable-next-line no-await-in-loop
    detachedCount = await transactionRunner.run(({ stores }) =>
      stores.findingStore.detachResourcesBatch(scope, DETACH_BATCH_SIZE)
    );
  } while (detachedCount === DETACH_BATCH_SIZE);
};
