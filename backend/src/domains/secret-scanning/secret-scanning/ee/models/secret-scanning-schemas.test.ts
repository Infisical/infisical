import { getSecretScanningSharedConfig } from "./secret-scanning-schemas";

describe("getSecretScanningSharedConfig", () => {
  test("should scan merge commits when a data source was saved before the option existed", () => {
    expect(getSecretScanningSharedConfig({ config: {} }).isScanMergeCommitsEnabled).toBe(true);
    expect(getSecretScanningSharedConfig({ config: { workspaceSlug: "acme" } }).isScanMergeCommitsEnabled).toBe(true);
    expect(getSecretScanningSharedConfig({ config: null }).isScanMergeCommitsEnabled).toBe(true);
  });

  test("should keep a saved option when the type has its own config beside it", () => {
    expect(
      getSecretScanningSharedConfig({ config: { scope: "group", groupId: 1, isScanMergeCommitsEnabled: false } })
        .isScanMergeCommitsEnabled
    ).toBe(false);
  });
});
