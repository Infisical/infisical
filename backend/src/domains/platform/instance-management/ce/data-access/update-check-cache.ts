import { z } from "zod";

import type { TDomainKeyStore } from "@app/domains/lib/key-store";

import { TCliRelease, TUpdateCheckCache } from "../services/dependencies";

// Frozen: older pods read and write these same keys during a rolling deploy.
const LATEST_VERSION_KEY = "update-check-latest-version";
const CLI_RELEASES_KEY = "update-check-cli-releases";
// Both outlive several missed daily checks.
const LATEST_VERSION_TTL_SECONDS = 14 * 24 * 60 * 60;
const CLI_RELEASES_TTL_SECONDS = 7 * 24 * 60 * 60;

const CliReleasesSchema = z.array(z.object({ version: z.string(), publishedAt: z.string(), isUrgent: z.boolean() }));

export class UpdateCheckCache implements TUpdateCheckCache {
  constructor(private readonly keyStore: TDomainKeyStore) {}

  getLatestVersion(): Promise<string | null> {
    return this.keyStore.getItem(LATEST_VERSION_KEY);
  }

  async saveLatestVersion(version: string): Promise<void> {
    await this.keyStore.setItemWithExpiry(LATEST_VERSION_KEY, LATEST_VERSION_TTL_SECONDS, version);
  }

  async getCliReleases(): Promise<TCliRelease[] | null> {
    const cached = await this.keyStore.getItem(CLI_RELEASES_KEY);
    if (!cached) return null;
    try {
      return CliReleasesSchema.parse(JSON.parse(cached));
    } catch {
      return null;
    }
  }

  async saveCliReleases(releases: TCliRelease[]): Promise<void> {
    await this.keyStore.setItemWithExpiry(CLI_RELEASES_KEY, CLI_RELEASES_TTL_SECONDS, JSON.stringify(releases));
  }
}
