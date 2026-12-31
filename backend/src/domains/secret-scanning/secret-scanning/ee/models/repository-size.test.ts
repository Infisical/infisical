import {
  assertRepositoryWithinSizeLimit,
  clonedSizeMbOf,
  reportedSizeMbOf,
  SecretScanningSizeLimitError
} from "./repository-size";

describe("assertRepositoryWithinSizeLimit", () => {
  test("should refuse only a repository known to be over the limit", () => {
    expect(() =>
      assertRepositoryWithinSizeLimit({ resourceName: "acme/api", sizeMb: 100, limitMb: 100 })
    ).not.toThrow();
    expect(() => assertRepositoryWithinSizeLimit({ resourceName: "acme/api", sizeMb: 101, limitMb: 100 })).toThrow(
      new SecretScanningSizeLimitError("acme/api", 101, 100)
    );
  });

  test("should let everything through when there is no limit or the size is unknown", () => {
    expect(() => assertRepositoryWithinSizeLimit({ resourceName: "acme/api", sizeMb: 101, limitMb: 0 })).not.toThrow();
    expect(() =>
      assertRepositoryWithinSizeLimit({ resourceName: "acme/api", sizeMb: undefined, limitMb: 100 })
    ).not.toThrow();
  });
});

describe("reportedSizeMbOf", () => {
  test.each([
    { size: 10 * 1024 * 1024, expected: 10 },
    { size: `${10 * 1024 * 1024}`, expected: 10 },
    { size: 0, expected: 0 },
    { size: null, expected: undefined },
    { size: undefined, expected: undefined },
    { size: "unknown", expected: undefined }
  ])("should be $expected when the provider reports $size", ({ size, expected }) => {
    expect(reportedSizeMbOf(size)).toBe(expected);
  });
});

describe("clonedSizeMbOf", () => {
  test("should read the packed size when git reports it in KiB", () => {
    expect(clonedSizeMbOf("count: 0\nsize: 0\nin-pack: 9\nsize-pack: 20480\n")).toBe(20);
    expect(clonedSizeMbOf("count: 0\n")).toBeUndefined();
  });
});
