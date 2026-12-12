import { getRecommendedCliVersion } from "./gateway-v2-update-fns";

const now = new Date("2026-12-12T00:00:00.000Z");
const daysAgo = (days: number) => new Date(now.getTime() - days * 24 * 60 * 60 * 1000).toISOString();
const reported = (cliVersion: string | null) => ({ cliVersion, cliVersionReportedAt: new Date(daysAgo(0)) });

const releases = [
  { version: "0.45.21", publishedAt: daysAgo(1) },
  { version: "0.45.20", publishedAt: daysAgo(3) },
  { version: "0.45.19", publishedAt: daysAgo(31) },
  { version: "0.45.18", publishedAt: daysAgo(40) },
  { version: "0.44.15", publishedAt: daysAgo(60) }
];

describe("getRecommendedCliVersion", () => {
  test("recommends nothing for a gateway that hasn't reported", () => {
    expect(getRecommendedCliVersion({ cliVersion: null, cliVersionReportedAt: null }, releases, now)).toBeNull();
  });

  test("recommends nothing when no releases are known", () => {
    expect(getRecommendedCliVersion(reported("0.40.0"), [], now)).toBeNull();
  });

  test("recommends the newest release to a CLI too old to report its version", () => {
    expect(getRecommendedCliVersion(reported(null), releases, now)).toBe("0.45.21");
  });

  test("recommends nothing to a gateway on the newest release or a newer one", () => {
    expect(getRecommendedCliVersion(reported("0.45.21"), releases, now)).toBeNull();
    expect(getRecommendedCliVersion(reported("0.46.0"), releases, now)).toBeNull();
  });

  test("recommends nothing to builds from source and snapshots", () => {
    expect(getRecommendedCliVersion(reported("devel"), releases, now)).toBeNull();
    expect(getRecommendedCliVersion(reported("0.40.0-devel"), releases, now)).toBeNull();
    expect(getRecommendedCliVersion(reported("0.40.0-SNAPSHOT-abcdef1"), releases, now)).toBeNull();
  });

  test("recommends a newer minor or major version as soon as it is out", () => {
    const fresh = [{ version: "0.46.0", publishedAt: daysAgo(0) }, ...releases];
    expect(getRecommendedCliVersion(reported("0.45.21"), fresh, now)).toBe("0.46.0");
    expect(
      getRecommendedCliVersion(reported("0.45.21"), [{ version: "1.0.0", publishedAt: daysAgo(0) }, ...releases], now)
    ).toBe("1.0.0");
  });

  test("waits 30 days after the first newer patch release before recommending it", () => {
    expect(getRecommendedCliVersion(reported("0.45.20"), releases, now)).toBeNull();
    expect(getRecommendedCliVersion(reported("0.45.19"), releases, now)).toBeNull();
    expect(getRecommendedCliVersion(reported("0.45.18"), releases, now)).toBe("0.45.21");
  });

  test("counts a gateway older than every known release as superseded by the oldest one", () => {
    const sameMinor = releases.filter((release) => release.version.startsWith("0.45."));
    expect(getRecommendedCliVersion(reported("0.45.1"), sameMinor, now)).toBe("0.45.21");
    expect(getRecommendedCliVersion(reported("0.45.1"), sameMinor.slice(0, 2), now)).toBeNull();
  });

  test("ignores releases whose version isn't a plain release", () => {
    const odd = [
      { version: "0.46.0-rc1", publishedAt: daysAgo(0) },
      { version: "nightly", publishedAt: daysAgo(0) }
    ];
    expect(getRecommendedCliVersion(reported("0.45.21"), [...odd, ...releases], now)).toBeNull();
  });
});
