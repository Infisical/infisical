import { getRecommendedCliVersion, oldestAndNewestRelease } from "./cli-release-version";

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

const now = new Date("2026-12-12T00:00:00.000Z");
const daysAgo = (days: number) => new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
const reported = (cliVersion: string | null) => ({ cliVersion, cliVersionReportedAt: daysAgo(0) });
const cliRelease = (version: string, publishedDaysAgo: number, isUrgent = false) => ({
  version,
  publishedAt: daysAgo(publishedDaysAgo).toISOString(),
  isUrgent
});

const releases = [
  cliRelease("0.45.21", 1),
  cliRelease("0.45.20", 3),
  cliRelease("0.45.19", 31),
  cliRelease("0.45.18", 40),
  cliRelease("0.44.15", 60)
];

describe("getRecommendedCliVersion", () => {
  test("should recommend nothing when the gateway hasn't reported", () => {
    // Action
    const result = getRecommendedCliVersion({ cliVersion: null, cliVersionReportedAt: null }, releases, now);

    // Assert
    expect(result).toBeNull();
  });

  test("should recommend nothing when no releases are known", () => {
    // Action
    const result = getRecommendedCliVersion(reported("0.40.0"), [], now);

    // Assert
    expect(result).toBeNull();
  });

  test("should recommend the newest release when the CLI is too old to report its version", () => {
    // Action
    const result = getRecommendedCliVersion(reported(null), releases, now);

    // Assert
    expect(result).toBe("0.45.21");
  });

  test("should recommend nothing when the gateway runs the newest release or a newer one", () => {
    // Action
    const results = ["0.45.21", "0.46.0"].map((version) => getRecommendedCliVersion(reported(version), releases, now));

    // Assert
    expect(results).toEqual([null, null]);
  });

  test("should recommend nothing when the gateway runs a build from source or a snapshot", () => {
    // Action
    const results = ["devel", "0.40.0-devel", "0.40.0-SNAPSHOT-abcdef1"].map((version) =>
      getRecommendedCliVersion(reported(version), releases, now)
    );

    // Assert
    expect(results).toEqual([null, null, null]);
  });

  test("should recommend a newer minor or major version as soon as it is out", () => {
    // Setup
    const withMinor = [cliRelease("0.46.0", 0), ...releases];
    const withMajor = [cliRelease("1.0.0", 0), ...releases];

    // Action
    const results = [withMinor, withMajor].map((known) => getRecommendedCliVersion(reported("0.45.21"), known, now));

    // Assert
    expect(results).toEqual(["0.46.0", "1.0.0"]);
  });

  test("should wait 30 days after the first newer patch release before recommending it", () => {
    // Action
    const results = ["0.45.20", "0.45.19", "0.45.18"].map((version) =>
      getRecommendedCliVersion(reported(version), releases, now)
    );

    // Assert
    expect(results).toEqual([null, null, "0.45.21"]);
  });

  test("should recommend a newer patch release right away when any release newer than the gateway's is urgent", () => {
    // Setup
    const known = [cliRelease("0.45.23", 0), cliRelease("0.45.22", 1, true), cliRelease("0.45.21", 5)];

    // Action
    const results = ["0.45.21", "0.45.22"].map((version) => getRecommendedCliVersion(reported(version), known, now));

    // Assert
    expect(results).toEqual(["0.45.23", null]);
  });

  test("should count a gateway older than every known release as superseded by the oldest one", () => {
    // Setup
    const sameMinor = releases.filter((release) => release.version.startsWith("0.45."));

    // Action
    const results = [sameMinor, sameMinor.slice(0, 2)].map((known) =>
      getRecommendedCliVersion(reported("0.45.1"), known, now)
    );

    // Assert
    expect(results).toEqual(["0.45.21", null]);
  });

  test("should ignore releases whose version isn't a plain release", () => {
    // Setup
    const known = [cliRelease("0.46.0-rc1", 0), cliRelease("nightly", 0), ...releases];

    // Action
    const result = getRecommendedCliVersion(reported("0.45.21"), known, now);

    // Assert
    expect(result).toBeNull();
  });
});
