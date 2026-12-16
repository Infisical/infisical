import { oldestAndNewestRelease } from "./cli-release-version";

describe("oldestAndNewestRelease", () => {
  test("should order by release number, not text", () => {
    // Action
    const result = oldestAndNewestRelease(["0.43.131", "0.45.14-devel", "0.43.9"]);

    // Assert
    expect(result).toEqual({ oldestCliVersion: "0.43.9", newestCliVersion: "0.45.14-devel" });
  });

  test("should skip versions that are not a release number", () => {
    // Action
    const result = oldestAndNewestRelease(["devel", "1.2", "1..3", "0.43.131"]);

    // Assert
    expect(result).toEqual({ oldestCliVersion: "0.43.131", newestCliVersion: "0.43.131" });
  });

  test("should report nothing when no release was reported", () => {
    // Action
    const result = oldestAndNewestRelease(["devel"]);

    // Assert
    expect(result).toEqual({ oldestCliVersion: null, newestCliVersion: null });
  });
});
