import { beforeEach, describe, expect, test, vi } from "vitest";

import { mcpDnsResolverFactory } from "./dns-resolver";

const answers = vi.hoisted(() => ({
  v4: (async () => ["93.184.216.34"]) as (hostname: string) => Promise<string[]>,
  v6: (async () => ["2606:2800:220:1::1"]) as (hostname: string) => Promise<string[]>
}));
vi.mock("node:dns/promises", () => ({
  default: {
    Resolver: class {
      answers = answers;

      resolve4(hostname: string) {
        return this.answers.v4(hostname);
      }

      resolve6(hostname: string) {
        return this.answers.v6(hostname);
      }
    }
  }
}));
vi.mock("@app/lib/config/env", () => ({ getConfig: () => ({ ALLOW_INTERNAL_IP_CONNECTIONS: false }) }));

const afterMs = <T>(ms: number, value: T) =>
  new Promise<T>((resolve) => {
    setTimeout(() => resolve(value), ms);
  });
const never = () =>
  new Promise<string[]>(() => {
    // A name server that never answers.
  });

beforeEach(() => {
  answers.v4 = async () => ["93.184.216.34"];
  answers.v6 = async () => ["2606:2800:220:1::1"];
});

describe("the managed MCP gateway's DNS lookups", () => {
  test("a resolver that never answers AAAA costs a short grace, and a whole listing's lookups still resolve", async () => {
    answers.v6 = never;
    const resolve = mcpDnsResolverFactory({ enforce: true }).resolverFor("org-1");
    const startedAt = Date.now();
    const found = await Promise.all(Array.from({ length: 8 }, (_, i) => resolve(`host${i}.example.com`)));
    expect(Date.now() - startedAt).toBeLessThan(500);
    expect(found.every((addresses) => addresses.length === 1 && addresses[0].family === 4)).toBe(true);
  });

  test("an IPv6 address that arrives within the grace is used", async () => {
    answers.v6 = () => afterMs(20, ["2606:2800:220:1::1"]);
    const addresses = await mcpDnsResolverFactory({ enforce: true }).resolverFor("org-1")("example.com");
    expect(addresses.map(({ family }) => family)).toEqual([4, 6]);
  });

  test("a name with no IPv4 address waits for its IPv6 one", async () => {
    answers.v4 = async () => {
      throw new Error("ENODATA");
    };
    answers.v6 = () => afterMs(250, ["2606:2800:220:1::1"]);
    const addresses = await mcpDnsResolverFactory({ enforce: true }).resolverFor("org-1")("example.com");
    expect(addresses).toEqual([{ address: "2606:2800:220:1::1", family: 6 }]);
  });

  test("where tenants share pods an org's lookups stop at its share, and another org's still run", async () => {
    answers.v4 = never;
    const dns = mcpDnsResolverFactory({ enforce: true });
    const stuck = Array.from({ length: 16 }, (_, i) => dns.resolverFor("org-1")(`slow${i}.example.com`));
    stuck.forEach((lookup) => {
      lookup.catch(() => undefined);
    });
    await expect(dns.resolverFor("org-1")("one-more.example.com")).rejects.toThrow("Too many DNS lookups");

    answers.v4 = async () => ["93.184.216.34"];
    expect(await dns.resolverFor("org-2")("example.com")).toHaveLength(2);
  }, 10_000);
});
