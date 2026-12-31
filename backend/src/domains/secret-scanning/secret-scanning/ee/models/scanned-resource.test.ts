import { getScannedResource } from "./scanned-resource";
import { SecretScanningDataSource } from "./secret-scanning-enums";

describe("getScannedResource", () => {
  test("should read the provider's own ID and full name when a push arrives", () => {
    expect(
      getScannedResource(SecretScanningDataSource.GitHub, { repository: { id: 1, full_name: "acme/api" } } as never)
    ).toEqual({ externalId: "1", name: "acme/api" });
    expect(
      getScannedResource(SecretScanningDataSource.GitLab, {
        project: { id: 2, path_with_namespace: "group/one" }
      } as never)
    ).toEqual({ externalId: "2", name: "group/one" });
    expect(
      getScannedResource(SecretScanningDataSource.Bitbucket, {
        repository: { uuid: "{3}", full_name: "ws/repo" }
      } as never)
    ).toEqual({ externalId: "{3}", name: "ws/repo" });
  });
});
