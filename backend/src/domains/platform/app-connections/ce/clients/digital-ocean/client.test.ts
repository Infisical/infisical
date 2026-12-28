import { beforeEach, describe, expect, it, vi } from "vitest";

import { TDigitalOceanConnectionConfig } from "../../models/providers/digital-ocean/digital-ocean-connection-types";
import { DigitalOceanClient } from "./client";

const { getMock } = vi.hoisted(() => ({ getMock: vi.fn() }));
vi.mock("@app/lib/config/request", () => ({ createRequestClient: () => ({ get: getMock }) }));

describe("DigitalOceanClient.getApps", () => {
  const connection = {
    method: "api-token",
    credentials: { apiToken: "test-token" }
  } as unknown as TDigitalOceanConnectionConfig;

  // Pages like the real API: 20 apps by default and at most 200
  const mockApps = (total: number) => {
    const all = Array.from({ length: total }, (_, i) => ({ id: `app-${i}`, spec: { name: `app-${i}`, services: [] } }));
    getMock.mockImplementation(async (_url: string, config: { params?: { page?: number; per_page?: number } }) => {
      const perPage = Math.min(config.params?.per_page ?? 20, 200);
      const start = ((config.params?.page ?? 1) - 1) * perPage;
      const apps = all.slice(start, start + perPage);
      // Digital Ocean leaves `apps` out when there is nothing on the page
      return { data: apps.length ? { apps } : {} };
    });
    return all;
  };

  beforeEach(() => {
    getMock.mockReset();
  });

  it.each([0, 21, 200, 450])("returns all %i apps", async (total) => {
    const all = mockApps(total);
    await expect(new DigitalOceanClient(connection).getApps()).resolves.toEqual(all);
  });

  it("makes a single request when everything fits on one page", async () => {
    mockApps(21);
    await new DigitalOceanClient(connection).getApps();
    expect(getMock).toHaveBeenCalledTimes(1);
  });
});
