// Reads the release number of a reported version ("0.43.131", "0.43.131-devel"); a source build reports "devel".
const parseReleaseVersion = (version: string) => {
  const parts = version.split("-")[0].split(".");
  if (parts.length !== 3) return null;
  const numbers = parts.map(Number);
  return numbers.every((n, i) => parts[i] !== "" && Number.isInteger(n)) ? numbers : null;
};

const compareReleaseVersions = (a: number[], b: number[]) => {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
};

// By release order, not text order: 0.43.9 is older than 0.43.131.
export const oldestAndNewestRelease = (versions: string[]) => {
  const releases = versions
    .map((version) => ({ version, release: parseReleaseVersion(version) }))
    .filter((entry): entry is { version: string; release: number[] } => entry.release !== null)
    .sort((a, b) => compareReleaseVersions(a.release, b.release));

  return {
    oldestCliVersion: releases[0]?.version ?? null,
    newestCliVersion: releases[releases.length - 1]?.version ?? null
  };
};
