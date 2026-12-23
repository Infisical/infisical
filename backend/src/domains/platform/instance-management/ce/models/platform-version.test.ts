import { PlatformVersion } from "./platform-version";

const version = (value: string): PlatformVersion => {
  const parsed = PlatformVersion.parse(value);
  if (!parsed) throw new Error(`Invalid test version: ${value}`);
  return parsed;
};

describe("PlatformVersion.parse", () => {
  test.each([
    ["0.162.10", "0.162.10"],
    ["v0.162.10", "0.162.10"],
    ["V0.162.10", "0.162.10"],
    ["v0.163.0-nightly-20260721.1", "0.163.0-nightly-20260721.1"]
  ])("should read %s as %s", (tag, expected) => {
    expect(PlatformVersion.parse(tag)?.value).toBe(expected);
  });

  test.each([undefined, null, "", "a1b2c3d", "0.162", "0.162.10.1", "latest"])("should refuse %s", (tag) => {
    expect(PlatformVersion.parse(tag)).toBeNull();
  });
});

describe("PlatformVersion.isNewerThan", () => {
  test.each([
    ["0.162.10", "0.162.10", false],
    ["0.162.11", "0.162.10", true],
    ["0.162.9", "0.162.10", false],
    ["0.163.0", "0.162.10", true],
    ["0.162.10", "0.163.0", false],
    ["1.0.0", "0.999.999", true],
    ["0.10.0", "0.9.0", true],
    ["0.163.0-nightly-20260721", "0.163.0", false]
  ])("should answer whether %s is newer than %s: %s", (candidate, current, expected) => {
    expect(version(candidate).isNewerThan(version(current))).toBe(expected);
  });
});
