import { describe, expect, it, vi } from "vitest";

import { apiRequest } from "@app/config/request";

import { fetchAllAgentVaultServices } from "./queries";

vi.mock("@app/config/request", () => ({ apiRequest: { get: vi.fn() } }));

const ROUTE_MAX_LIMIT = 100;

const serveServices = (total: number, reported = total) => {
  const services = Array.from({ length: total }, (_, index) => ({ id: `id-${index}` }));
  vi.mocked(apiRequest.get).mockImplementation(async (_url, config) => {
    const { offset, limit, granted } = (config?.params ?? {}) as Record<string, number | boolean>;
    if (Number(limit) > ROUTE_MAX_LIMIT) throw new Error("422");
    if (!granted) throw new Error("lists services the caller wasn't granted");
    return {
      data: {
        services: services.slice(Number(offset), Number(offset) + Number(limit)),
        totalCount: reported
      }
    };
  });
  return services;
};

describe("fetchAllAgentVaultServices", () => {
  it("loads every service in a project larger than one page", async () => {
    const services = serveServices(250);
    await expect(fetchAllAgentVaultServices("project", { granted: true })).resolves.toEqual(
      services
    );
  });

  it("returns an empty list for a project without services", async () => {
    serveServices(0);
    await expect(fetchAllAgentVaultServices("project", { granted: true })).resolves.toEqual([]);
  });

  it("stops when a service is deleted while it reads", async () => {
    const services = serveServices(100, 101);
    await expect(fetchAllAgentVaultServices("project", { granted: true })).resolves.toEqual(
      services
    );
  });
});
