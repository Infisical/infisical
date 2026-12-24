// A nightly or prerelease counts as its base version.
export class PlatformVersion {
  private constructor(
    // No leading v, suffix kept.
    readonly value: string,
    private readonly parts: readonly [number, number, number]
  ) {}

  // Null for anything not semver, like dev mode or a dedicated instance's commit hash.
  static parse(version?: string | null): PlatformVersion | null {
    const value = version?.trim().replace(/^v/i, "") ?? "";
    const match = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(value);
    if (!match) return null;
    return new PlatformVersion(value, [Number(match[1]), Number(match[2]), Number(match[3])]);
  }

  isNewerThan(other: PlatformVersion): boolean {
    const changed = this.parts.findIndex((part, index) => part !== other.parts[index]);
    return changed !== -1 && this.parts[changed] > other.parts[changed];
  }
}
