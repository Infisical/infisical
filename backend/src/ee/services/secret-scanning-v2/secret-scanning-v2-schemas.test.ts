import { describe, expect, test } from "vitest";

import { getSecretScanningDataSourceSettings } from "./secret-scanning-v2-schemas";

describe("getSecretScanningDataSourceSettings", () => {
  test("scans merge commits for a data source saved before the setting existed", () => {
    expect(getSecretScanningDataSourceSettings({ settings: {} }).isScanMergeCommitsEnabled).toBe(true);
    expect(getSecretScanningDataSourceSettings({ settings: null }).isScanMergeCommitsEnabled).toBe(true);
  });

  test("keeps a saved setting", () => {
    expect(
      getSecretScanningDataSourceSettings({ settings: { isScanMergeCommitsEnabled: false } }).isScanMergeCommitsEnabled
    ).toBe(false);
  });
});
