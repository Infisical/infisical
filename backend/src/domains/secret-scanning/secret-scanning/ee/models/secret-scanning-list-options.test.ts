import { listSecretScanningDataSourceOptions } from "./secret-scanning-list-options";

describe("listSecretScanningDataSourceOptions", () => {
  test("should list every provider by name", () => {
    expect(listSecretScanningDataSourceOptions().map(({ name }) => name)).toEqual(["Bitbucket", "GitHub", "GitLab"]);
  });
});
