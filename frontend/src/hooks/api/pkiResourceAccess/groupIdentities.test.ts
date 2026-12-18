import { describe, expect, it, vi } from "vitest";

import { apiRequest } from "@app/config/request";

import { fetchAllGroupIdentities } from "./groupIdentities";

vi.mock("@app/config/request", () => ({ apiRequest: { get: vi.fn() } }));

const ROUTE_MAX_LIMIT = 100;

const serveGroup = (total: number) => {
  const identities = Array.from({ length: total }, (_, index) => ({
    id: `id-${index}`,
    name: `identity-${index}`
  }));
  vi.mocked(apiRequest.get).mockImplementation(async (_url, config) => {
    const { offset, limit, filter } = (config?.params ?? {}) as {
      offset: number;
      limit: number;
      filter?: string;
    };
    if (limit > ROUTE_MAX_LIMIT) throw new Error("422");
    if (filter !== "assignedMachineIdentities") throw new Error("lists non-members");
    return {
      data: { machineIdentities: identities.slice(offset, offset + limit), totalCount: total }
    };
  });
  return identities;
};

describe("fetchAllGroupIdentities", () => {
  it("loads every identity in a group larger than one page", async () => {
    const identities = serveGroup(250);
    await expect(fetchAllGroupIdentities("group")).resolves.toEqual(identities);
  });

  it("returns an empty list for an empty group", async () => {
    serveGroup(0);
    await expect(fetchAllGroupIdentities("group")).resolves.toEqual([]);
  });
});
