import RE2 from "re2";

const BYTES_PER_MB = 1024 * 1024;
const KIB_PER_MIB = 1024;

const SizePackRegex = new RE2(/^size-pack:\s*(\d+)/m);

export class SecretScanningSizeLimitError extends Error {
  constructor(resourceName: string, sizeMb: number, limitMb: number) {
    super(`"${resourceName}" is ${sizeMb} MB, which exceeds the ${limitMb} MB scanning limit.`);
    this.name = "SecretScanningSizeLimitError";
  }
}

// An unknown size passes, and a limit of 0 means there is none.
export const assertRepositoryWithinSizeLimit = ({
  resourceName,
  sizeMb,
  limitMb
}: {
  resourceName: string;
  sizeMb: number | undefined;
  limitMb: number;
}) => {
  if (!limitMb || sizeMb === undefined) return;

  if (sizeMb > limitMb) throw new SecretScanningSizeLimitError(resourceName, sizeMb, limitMb);
};

/**
 * A size the provider doesn't report is "unknown", not zero: `null` (GitLab hides statistics from tokens without the
 * privilege) must not read as 0 MB and quietly pass the gate.
 */
export const reportedSizeMbOf = (sizeBytes: number | string | null | undefined): number | undefined => {
  if (sizeBytes === null || sizeBytes === undefined) return undefined;

  const sizeMb = Math.round(Number(sizeBytes) / BYTES_PER_MB);
  return Number.isNaN(sizeMb) ? undefined : sizeMb;
};

// Reads `git count-objects -v`, which reports the packed size in KiB.
export const clonedSizeMbOf = (countObjectsOutput: string): number | undefined => {
  const match = SizePackRegex.match(countObjectsOutput);
  return match ? Math.round(Number(match[1]) / KIB_PER_MIB) : undefined;
};
