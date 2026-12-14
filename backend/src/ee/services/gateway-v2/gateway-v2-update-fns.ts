import { compareCliVersions, parseCliReleaseVersion } from "@app/lib/cli-version/cli-version-fns";
import { TCliRelease } from "@app/services/update-check/update-check-fns";

// The CLI ships several releases a week and most don't change the gateway, so a newer patch release alone is worth an
// update only once it has been out this long. A newer minor or major version, or a release marked urgent, is worth one
// right away.
const PATCH_UPDATE_GRACE_MS = 30 * 24 * 60 * 60 * 1000;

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
    const version = parseCliReleaseVersion(release.version);
    return version
      ? [{ name: release.version, version, publishedAtMs: Date.parse(release.publishedAt), isUrgent: release.isUrgent }]
      : [];
  });
  if (!known.length) return null;

  const latest = known.reduce((newest, release) =>
    compareCliVersions(release.version, newest.version) > 0 ? release : newest
  );

  // Only a CLI older than v0.43.131 reports no version.
  if (!gateway.cliVersion) return latest.name;

  const current = parseCliReleaseVersion(gateway.cliVersion);
  if (!current || compareCliVersions(latest.version, current) <= 0) return null;

  if (latest.version[0] !== current[0] || latest.version[1] !== current[1]) return latest.name;

  const newer = known.filter((release) => compareCliVersions(release.version, current) > 0);
  if (newer.some((release) => release.isUrgent)) return latest.name;

  const supersededAtMs = Math.min(...newer.map((release) => release.publishedAtMs));
  return now.getTime() - supersededAtMs >= PATCH_UPDATE_GRACE_MS ? latest.name : null;
};
