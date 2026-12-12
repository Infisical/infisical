import { TCliRelease } from "@app/services/update-check/update-check-fns";

// The CLI ships several releases a week and most don't change the gateway, so a newer patch release alone is worth an
// update only once it has been out this long. A newer minor or major version is worth one right away.
const PATCH_UPDATE_GRACE_MS = 30 * 24 * 60 * 60 * 1000;

// Plain releases only: a build from source ("devel") or a snapshot isn't a release Infisical can compare.
const RELEASE_VERSION_REGEX = /^(\d+)\.(\d+)\.(\d+)$/;

type TVersion = [number, number, number];

const parseReleaseVersion = (version: string): TVersion | null => {
  const match = RELEASE_VERSION_REGEX.exec(version);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
};

const compareVersions = (a: TVersion, b: TVersion) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

/**
 * The newest CLI release, when an update to it is worth recommending for a gateway on cliVersion; null otherwise,
 * including when no releases are known.
 */
export const getRecommendedCliVersion = (
  gateway: { cliVersion?: string | null; cliVersionReportedAt?: Date | null },
  releases: TCliRelease[],
  now: Date
): string | null => {
  if (!gateway.cliVersionReportedAt) return null;

  const known = releases.flatMap((release) => {
    const version = parseReleaseVersion(release.version);
    return version ? [{ name: release.version, version, publishedAtMs: Date.parse(release.publishedAt) }] : [];
  });
  if (!known.length) return null;

  const latest = known.reduce((newest, release) =>
    compareVersions(release.version, newest.version) > 0 ? release : newest
  );

  // Only a CLI older than v0.43.131 reports no version.
  if (!gateway.cliVersion) return latest.name;

  const current = parseReleaseVersion(gateway.cliVersion);
  if (!current || compareVersions(latest.version, current) <= 0) return null;

  if (latest.version[0] !== current[0] || latest.version[1] !== current[1]) return latest.name;

  const supersededAtMs = Math.min(
    ...known.filter((release) => compareVersions(release.version, current) > 0).map((release) => release.publishedAtMs)
  );
  return now.getTime() - supersededAtMs >= PATCH_UPDATE_GRACE_MS ? latest.name : null;
};
