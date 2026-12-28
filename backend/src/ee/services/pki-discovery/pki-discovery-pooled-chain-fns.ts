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

// Charges the bytes an import expands from pooled chains against a budget, so an import never reads more than it.
// A chain whose leaf an earlier import read counts once, because the import skips a leaf it has already tried before
// it reads the rest of the chain. Charge the chains exactly as they go to the import, and mark them read only after it
// returns, so a chain the import never reached, or whose import failed, makes no later chain with that leaf free.
export const createChainBudget = (budget: number) => {
  const readLeaves = new Set<Buffer>();
  let spent = 0;
  return {
    // Charges nothing and returns false when the chains don't fit in what is left.
    charge: (chains: Buffer[][]) => {
      const leaves = new Set<Buffer>();
      let added = 0;
      chains.forEach((chain) => {
        const [leaf] = chain;
        if (!leaf || readLeaves.has(leaf) || leaves.has(leaf)) return;
        leaves.add(leaf);
        added += chain.reduce((bytes, der) => bytes + der.length, 0);
      });
      if (spent + added > budget) return false;
      spent += added;
      return true;
    },
    markRead: (chains: Buffer[][]) => {
      chains.forEach(([leaf]) => {
        if (leaf) readLeaves.add(leaf);
      });
    }
  };
};

export const resolveStoreChains = (item: TPooledChains, pool: Buffer[], importStandaloneCa: boolean) =>
  (item.chains ?? [])
    .filter((chain) => chain.kind === HostCertificateChainKind.Leaf || importStandaloneCa)
    .filter((chain) => chain.indexes.length > 0 && chain.indexes.every((idx) => idx < pool.length))
    .map((chain) => chain.indexes.map((idx) => pool[idx]));
