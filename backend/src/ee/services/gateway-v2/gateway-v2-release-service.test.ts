import { beforeEach, describe, expect, test, vi } from "vitest";

import { KeyStorePrefixes, TKeyStoreFactory } from "@app/keystore/keystore";
import { TCronJobFactory } from "@app/lib/cron/cron-job";

import { gatewayV2ReleaseServiceFactory } from "./gateway-v2-release-service";

const { mockedGet } = vi.hoisted(() => ({ mockedGet: vi.fn() }));

vi.mock("@app/lib/config/request", () => ({ request: { get: mockedGet } }));
vi.mock("@app/lib/config/env", () => ({ getConfig: () => ({ DISABLE_UPDATE_CHECK: false }) }));
vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

const HOUR = 60 * 60 * 1000;

const release = (tag: string, hoursAgo: number) => ({
  tag_name: tag,
  draft: false,
  prerelease: false,
  published_at: new Date(Date.now() - hoursAgo * HOUR).toISOString()
});

const page = (releases: unknown[], hasNextPage: boolean) => ({
  data: releases,
  headers: hasNextPage ? { link: '<https://api.github.com/repositories/1/releases?page=2>; rel="next"' } : {}
});

const setup = () => {
  let refresh: (() => Promise<void>) | undefined;
  const cronJob = {
    register: vi.fn(({ handler }: { handler: () => Promise<void> }) => {
      refresh = handler;
    })
  };
  const keyStore = {
    getItem: vi.fn().mockResolvedValue("0.45.0"),
    setItemWithExpiry: vi.fn().mockResolvedValue("OK")
  };
  gatewayV2ReleaseServiceFactory({
    cronJob: cronJob as unknown as TCronJobFactory,
    keyStore: keyStore as unknown as Pick<TKeyStoreFactory, "getItem" | "setItemWithExpiry">
  }).init();
  return { refresh: () => refresh?.(), keyStore };
};

describe("gatewayV2ReleaseService refresh", () => {
  beforeEach(() => {
    mockedGet.mockReset();
  });

  test("pages on until a page has a release that has been public long enough", async () => {
    mockedGet
      .mockResolvedValueOnce(page([release("v0.45.21", 1), release("v0.45.20", 2)], true))
      .mockResolvedValueOnce(page([release("v0.45.19", 72), release("v0.45.18", 96)], true));
    const { refresh, keyStore } = setup();

    await refresh();

    expect(mockedGet).toHaveBeenCalledTimes(2);
    expect(mockedGet.mock.calls.map(([, options]) => (options as { params: { page: number } }).params.page)).toEqual([
      1, 2
    ]);
    expect(keyStore.setItemWithExpiry).toHaveBeenCalledWith(
      KeyStorePrefixes.GatewayLatestCliVersion,
      expect.any(Number),
      "0.45.19"
    );
  });

  test("stops at the last page", async () => {
    mockedGet.mockResolvedValueOnce(page([release("v0.45.21", 1)], false));
    const { refresh, keyStore } = setup();

    await refresh();

    expect(mockedGet).toHaveBeenCalledTimes(1);
    expect(keyStore.setItemWithExpiry).not.toHaveBeenCalled();
  });

  test("stops at the page limit", async () => {
    mockedGet.mockResolvedValue(page([release("v0.45.21", 1)], true));
    const { refresh, keyStore } = setup();

    await refresh();

    expect(mockedGet).toHaveBeenCalledTimes(5);
    expect(keyStore.setItemWithExpiry).not.toHaveBeenCalled();
  });
});
