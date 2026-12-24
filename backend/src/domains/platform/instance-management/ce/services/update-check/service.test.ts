import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";

import { UpdateCheckCache } from "../../data-access/update-check-cache";
import { TUpdateCheckConfig, UpdateCheckService } from "./service";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

const LATEST_VERSION_KEY = "update-check-latest-version";
const CLI_RELEASES_KEY = "update-check-cli-releases";
const RELEASES = [{ version: "0.45.21", publishedAt: "2026-12-11T17:03:52.000Z", isUrgent: true }];

const arrange = ({
  hasOfflineLicense = false,
  keyStore = new InMemoryKeyStore(),
  ...config
}: Partial<TUpdateCheckConfig> & { hasOfflineLicense?: boolean; keyStore?: TDomainKeyStore } = {}) => {
  const client = {
    findLatestPlatformTag: vi.fn(async (): Promise<string | null> => "v0.163.0"),
    listCliReleases: vi.fn(async () => RELEASES)
  };
  const licenseService = new FakeLicenseService();
  licenseService.hasOfflineLicenseKey = () => hasOfflineLicense;
  const service = new UpdateCheckService(client, new UpdateCheckCache(keyStore), licenseService, {
    isCloud: false,
    isInfisicalCloud: false,
    isDisabled: false,
    platformVersion: "0.162.10",
    ...config
  });
  return { service, client, keyStore };
};

describe("UpdateCheckService.refresh", () => {
  test("should store what it finds under the keys the previous release reads", async () => {
    // Setup
    const { service, keyStore } = arrange();

    // Action
    await service.refresh();

    // Assert
    expect(await keyStore.getItem(LATEST_VERSION_KEY)).toBe("0.163.0");
    expect(JSON.parse((await keyStore.getItem(CLI_RELEASES_KEY)) as string)).toEqual(RELEASES);
    expect(await service.getAvailableUpdateVersion()).toBe("0.163.0");
    expect(await service.getCliReleases()).toEqual(RELEASES);
  });

  test.each([
    ["Infisical Cloud", { isInfisicalCloud: true }],
    ["a cloud instance", { isCloud: true }],
    ["an instance on a commit hash version", { platformVersion: "a1b2c3d" }],
    ["an instance with no version", { platformVersion: undefined }]
  ])("should check only CLI releases on %s", async (_name, config) => {
    // Setup
    const { service, client, keyStore } = arrange(config);
    await keyStore.setItemWithExpiry(LATEST_VERSION_KEY, 60, "9.0.0");

    // Action
    await service.refresh();

    // Assert
    expect(client.findLatestPlatformTag).not.toHaveBeenCalled();
    expect(await service.getAvailableUpdateVersion()).toBeNull();
    expect(await service.getCliReleases()).toEqual(RELEASES);
  });

  test.each([
    ["DISABLE_UPDATE_CHECK is set", { isDisabled: true }],
    ["the license is offline", { hasOfflineLicense: true }]
  ])("should check and report nothing when %s", async (_name, options) => {
    // Setup
    const { service, client, keyStore } = arrange(options);
    await keyStore.setItemWithExpiry(LATEST_VERSION_KEY, 60, "9.0.0");
    await keyStore.setItemWithExpiry(CLI_RELEASES_KEY, 60, JSON.stringify(RELEASES));

    // Action
    await service.refresh();
    await service.refreshMissing();

    // Assert
    expect(service.isEnabled()).toBe(false);
    expect(client.findLatestPlatformTag).not.toHaveBeenCalled();
    expect(client.listCliReleases).not.toHaveBeenCalled();
    expect(await service.getAvailableUpdateVersion()).toBeNull();
    expect(await service.getCliReleases()).toEqual([]);
  });

  test("should still check CLI releases when the platform check fails", async () => {
    // Setup
    const { service, client } = arrange();
    client.findLatestPlatformTag.mockRejectedValue(new Error("getaddrinfo ENOTFOUND api.github.com"));

    // Action
    await service.refresh();

    // Assert
    expect(await service.getAvailableUpdateVersion()).toBeNull();
    expect(await service.getCliReleases()).toEqual(RELEASES);
  });

  test("should keep the last answer when GitHub returns nothing readable", async () => {
    // Setup
    const { service, client } = arrange();
    await service.refresh();
    client.findLatestPlatformTag.mockResolvedValue("latest");
    client.listCliReleases.mockResolvedValue([]);

    // Action
    await service.refresh();

    // Assert
    expect(await service.getAvailableUpdateVersion()).toBe("0.163.0");
    expect(await service.getCliReleases()).toEqual(RELEASES);
  });
});

describe("UpdateCheckService.refreshMissing", () => {
  test("should fetch only what isn't stored yet", async () => {
    // Setup
    const { service, client, keyStore } = arrange();
    await keyStore.setItemWithExpiry(LATEST_VERSION_KEY, 60, "0.162.11");

    // Action
    await service.refreshMissing();

    // Assert
    expect(client.findLatestPlatformTag).not.toHaveBeenCalled();
    expect(client.listCliReleases).toHaveBeenCalledTimes(1);
  });
});

describe("UpdateCheckService reads", () => {
  test("should report no update when the instance runs the latest release", async () => {
    // Setup
    const { service } = arrange({ platformVersion: "0.163.0" });
    await service.refresh();

    // Action
    const version = await service.getAvailableUpdateVersion();

    // Assert
    expect(version).toBeNull();
  });

  test.each(["{", JSON.stringify([{ version: 1 }])])(
    "should report no CLI releases when it stored %s",
    async (stored) => {
      // Setup
      const { service, keyStore } = arrange();
      await keyStore.setItemWithExpiry(CLI_RELEASES_KEY, 60, stored);

      // Action
      const releases = await service.getCliReleases();

      // Assert
      expect(releases).toEqual([]);
    }
  );

  test("should never throw when the key store is down", async () => {
    // Setup
    const keyStore = new InMemoryKeyStore();
    keyStore.getItem = async () => {
      throw new Error("redis is down");
    };
    const { service } = arrange({ keyStore });

    // Action
    await service.refreshMissing();

    // Assert
    expect(await service.getAvailableUpdateVersion()).toBeNull();
    expect(await service.getCliReleases()).toEqual([]);
  });
});
