import { HostCertificateChainKind } from "./pki-discovery-types";

// Windows and Kubernetes scans return each certificate once in a shared pool, and every chain as indexes into it.
export type TPooledChains = { chains?: { kind: HostCertificateChainKind; indexes: number[] }[] | null };

const chainBytes = (indexes: number[], pool: Buffer[]) =>
  indexes.reduce((bytes, idx) => bytes + (pool[idx]?.length ?? 0), 0);

export const expandedChainBytes = (items: TPooledChains[], pool: Buffer[]) =>
  items.reduce(
    (total, item) => total + (item.chains ?? []).reduce((sum, chain) => sum + chainBytes(chain.indexes, pool), 0),
    0
  );

// Returns how many of the items, in order, fit in the budget. A chain whose leaf an earlier chain already starts with
// counts once, because the import skips a leaf it has already tried before it reads the rest of the chain.
export const countItemsWithinChainBudget = (items: TPooledChains[], pool: Buffer[], budget: number) => {
  const countedLeaves = new Set<number>();
  let total = 0;
  for (let i = 0; i < items.length; i += 1) {
    const leaves = new Set<number>();
    let added = 0;
    for (const chain of items[i].chains ?? []) {
      const leaf = chain.indexes[0];
      if (leaf !== undefined && !countedLeaves.has(leaf) && !leaves.has(leaf)) {
        leaves.add(leaf);
        added += chainBytes(chain.indexes, pool);
      }
    }
    if (total + added > budget) return i;
    total += added;
    leaves.forEach((leaf) => countedLeaves.add(leaf));
  }
  return items.length;
};

export const resolveStoreChains = (item: TPooledChains, pool: Buffer[], importStandaloneCa: boolean) =>
  (item.chains ?? [])
    .filter((chain) => chain.kind === HostCertificateChainKind.Leaf || importStandaloneCa)
    .filter((chain) => chain.indexes.length > 0 && chain.indexes.every((idx) => idx < pool.length))
    .map((chain) => chain.indexes.map((idx) => pool[idx]));
