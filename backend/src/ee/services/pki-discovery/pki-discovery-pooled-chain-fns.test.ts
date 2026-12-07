import { describe, expect, test } from "vitest";

import {
  countItemsWithinChainBudget,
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

describe("countItemsWithinChainBudget", () => {
  const pool = [Buffer.alloc(100), Buffer.alloc(100), Buffer.alloc(1000)];

  test("counts a chain once when an earlier one starts with the same leaf", () => {
    const copies = Array.from({ length: 5000 }, () => leafChain(0, 2));
    expect(countItemsWithinChainBudget(copies, pool, 1100)).toBe(5000);
  });

  test("stops at the first item whose new chains pass the budget", () => {
    expect(countItemsWithinChainBudget([leafChain(0, 2), leafChain(1, 2), leafChain(0, 2)], pool, 1500)).toBe(1);
    expect(countItemsWithinChainBudget([leafChain(0, 2), leafChain(1, 2)], pool, 2200)).toBe(2);
  });

  test("counts an item without chains as nothing", () => {
    expect(countItemsWithinChainBudget([{ chains: null }, {}], pool, 0)).toBe(2);
  });
});
