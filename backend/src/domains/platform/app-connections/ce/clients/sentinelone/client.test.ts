import { AxiosError, AxiosResponse } from "axios";
import { beforeEach, describe, expect, test, vi } from "vitest";

import { RuleViolationError } from "@app/domains/lib/errors";

import {
  TSentinelOneConnection,
  TSentinelOneConnectionConfig
} from "../../models/providers/sentinelone/sentinelone-connection-types";
import { SentinelOneClient } from "./client";

const { mockedGet } = vi.hoisted(() => ({
  mockedGet:
    vi.fn<
      (
        url: string,
        config?: { params?: Record<string, unknown>; headers?: Record<string, string> }
      ) => Promise<{ data: unknown }>
    >()
}));

vi.mock("@app/lib/validator", () => ({ safeRequest: { get: mockedGet } }));

const connection = {
  credentials: { instanceUrl: "https://usea1-acme.sentinelone.net/", apiToken: "tok" }
} as TSentinelOneConnection;

const upstreamError = (status: number) =>
  new AxiosError("Request failed", "ERR_BAD_REQUEST", undefined, undefined, { status } as AxiosResponse);

describe("SentinelOneClient.getAgentBySerial", () => {
  beforeEach(() => mockedGet.mockReset());

  test("searches by serial, skips decommissioned agents and normalizes missing fields to null", async () => {
    mockedGet.mockResolvedValue({
      data: {
        data: [{ id: "a1", serialNumber: "C02XYZ", osType: "macos", infected: false, activeThreats: 0 }],
        pagination: { nextCursor: null }
      }
    });

    const agent = await new SentinelOneClient(connection).getAgentBySerial(" C02XYZ ");

    expect(agent).toMatchObject({
      id: "a1",
      serialNumber: "C02XYZ",
      osType: "macos",
      infected: false,
      activeThreats: 0,
      isActive: null,
      operationalState: null,
      encryptedApplications: null,
      lastActiveDate: null
    });
    const [url, config] = mockedGet.mock.calls[0];
    expect(url).toBe("https://usea1-acme.sentinelone.net/web/api/v2.1/agents");
    expect(config?.params).toMatchObject({
      serialNumber__contains: "C02XYZ",
      isDecommissioned: false,
      isUninstalled: false
    });
    expect(config?.headers).toMatchObject({ Authorization: "ApiToken tok" });
  });

  test("keeps only exact serial matches and prefers the most recently active agent", async () => {
    mockedGet
      .mockResolvedValueOnce({
        data: {
          data: [
            { id: "longer", serialNumber: "C02XYZ9", lastActiveDate: "2026-11-30T10:00:00Z" },
            { id: "old", serialNumber: "c02xyz", lastActiveDate: "2026-11-01T10:00:00Z" }
          ],
          pagination: { nextCursor: "page2" }
        }
      })
      .mockResolvedValueOnce({
        data: {
          data: [
            { id: "new", serialNumber: "C02XYZ", lastActiveDate: "2026-11-29T10:00:00Z" },
            { id: "gone", serialNumber: "C02XYZ", isDecommissioned: true, lastActiveDate: "2026-11-30T11:00:00Z" }
          ],
          pagination: { nextCursor: null }
        }
      });

    const agent = await new SentinelOneClient(connection).getAgentBySerial("C02XYZ");

    expect(agent?.id).toBe("new");
    expect(mockedGet.mock.calls[1][1]?.params).toMatchObject({ cursor: "page2" });
  });

  test("returns null when no agent matches exactly", async () => {
    mockedGet.mockResolvedValue({ data: { data: [{ id: "a", serialNumber: "C02XYZ1" }], pagination: {} } });
    expect(await new SentinelOneClient(connection).getAgentBySerial("C02XYZ")).toBeNull();
  });

  test("rejects serials the substring filter can't search for without calling SentinelOne", async () => {
    await expect(new SentinelOneClient(connection).getAgentBySerial("A")).rejects.toThrow(RuleViolationError);
    await expect(new SentinelOneClient(connection).getAgentBySerial("AB,CD")).rejects.toThrow(RuleViolationError);
    expect(mockedGet).not.toHaveBeenCalled();
  });

  test("maps upstream errors to readable messages", async () => {
    mockedGet.mockRejectedValueOnce(upstreamError(401));
    await expect(new SentinelOneClient(connection).getAgentBySerial("S1")).rejects.toThrow("invalid or expired");
    mockedGet.mockRejectedValueOnce(upstreamError(403));
    await expect(new SentinelOneClient(connection).getAgentBySerial("S1")).rejects.toThrow("can view endpoints");
    mockedGet.mockRejectedValueOnce(upstreamError(404));
    await expect(new SentinelOneClient(connection).getAgentBySerial("S1")).rejects.toThrow("Check the console URL");
    mockedGet.mockRejectedValueOnce(new AxiosError("getaddrinfo", "ENOTFOUND"));
    await expect(new SentinelOneClient(connection).getAgentBySerial("S1")).rejects.toThrow(
      "Couldn't reach SentinelOne"
    );
  });
});

describe("SentinelOneClient.validateCredentials", () => {
  beforeEach(() => mockedGet.mockReset());

  test("lists one agent to prove the token can view endpoints", async () => {
    mockedGet.mockResolvedValue({ data: { data: [] } });
    const config = { ...connection, orgId: "o1" } as unknown as TSentinelOneConnectionConfig;
    await new SentinelOneClient(config).validateCredentials();
    expect(mockedGet.mock.calls[0][1]?.params).toMatchObject({ limit: 1 });
  });

  test("names the missing role on 403", async () => {
    mockedGet.mockRejectedValueOnce(upstreamError(403));
    const config = { ...connection, orgId: "o1" } as unknown as TSentinelOneConnectionConfig;
    await expect(new SentinelOneClient(config).validateCredentials()).rejects.toThrow("Unable to validate connection");
  });
});
