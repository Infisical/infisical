import { describe, expect, test } from "vitest";

import { getSecretScanningSharedConfig } from "./secret-scanning-v2-schemas";

describe("getSecretScanningSharedConfig", () => {
  test("scans merge commits for a data source saved before the option existed", () => {
    expect(getSecretScanningSharedConfig({ config: {} }).isScanMergeCommitsEnabled).toBe(true);
    expect(getSecretScanningSharedConfig({ config: { workspaceSlug: "acme" } }).isScanMergeCommitsEnabled).toBe(true);
    expect(getSecretScanningSharedConfig({ config: null }).isScanMergeCommitsEnabled).toBe(true);
  });

  test("keeps a saved option alongside the type's own config", () => {
    expect(
      getSecretScanningSharedConfig({ config: { scope: "group", groupId: 1, isScanMergeCommitsEnabled: false } })
        .isScanMergeCommitsEnabled
    ).toBe(false);
  });
});
