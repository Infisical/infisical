import { describe, expect, test } from "vitest";

import {
  createChainBudget,
  expandedChainBytes,
  resolveStoreChains,
  TPooledChains
} from "./pki-discovery-pooled-chain-fns";
import { HostCertificateChainKind } from "./pki-discovery-types";

const leafChain = (...indexes: number[]): TPooledChains => ({
  chains: [{ kind: HostCertificateChainKind.Leaf, indexes }]
});

describe("resolveStoreChains", () => {
  const pool = [Buffer.from("leaf"), Buffer.from("issuer")];

  test("maps pool indexes to certificates, leaf first", () => {
    expect(resolveStoreChains(leafChain(0, 1), pool, false)).toEqual([[pool[0], pool[1]]]);
  });

  test("skips CA chains unless CA certificates are included, and drops out-of-range indexes", () => {
    const caChain = { chains: [{ kind: HostCertificateChainKind.Ca, indexes: [1] }] };
    expect(resolveStoreChains(caChain, pool, false)).toEqual([]);
    expect(resolveStoreChains(caChain, pool, true)).toHaveLength(1);
    expect(resolveStoreChains(leafChain(0, 7), pool, true)).toEqual([]);
  });
});

describe("expandedChainBytes", () => {
  test("counts every pooled certificate a chain references", () => {
    const pool = [Buffer.alloc(100), Buffer.alloc(40)];
    expect(expandedChainBytes([leafChain(0, 1), leafChain(0, 1)], pool)).toBe(280);
  });
});

describe("createChainBudget", () => {
  const pool = [Buffer.alloc(100), Buffer.alloc(100), Buffer.alloc(1000)];

  test("counts a chain once after an import read its leaf", () => {
    const budget = createChainBudget(1100);
    const chains = [[pool[0], pool[2]]];
    for (let i = 0; i < 5000; i += 1) {
      expect(budget.charge(chains)).toBe(true);
      budget.markRead(chains);
    }
  });

  test("charges a chain again when the import never read its leaf", () => {
    const budget = createChainBudget(1500);
    expect(budget.charge([[pool[0], pool[2]]])).toBe(true);
    expect(budget.charge([[pool[0], pool[2]]])).toBe(false);
  });

  test("refuses chains that pass the budget and charges nothing for them", () => {
    const budget = createChainBudget(1500);
    expect(budget.charge([[pool[0], pool[2]]])).toBe(true);
    budget.markRead([[pool[0], pool[2]]]);
    expect(budget.charge([[pool[1], pool[2]]])).toBe(false);
    expect(budget.charge([[pool[1]]])).toBe(true);
  });

  test("counts chains that share a leaf once within one import, and no chains as nothing", () => {
    const budget = createChainBudget(1100);
    expect(
      budget.charge([
        [pool[0], pool[2]],
        [pool[0], pool[1]]
      ])
    ).toBe(true);
    expect(budget.charge([])).toBe(true);
    expect(createChainBudget(0).charge([])).toBe(true);
  });
});
