import { TLicenseService } from "@app/domains/platform/license/ce/module";
import { logger } from "@app/lib/logger";

import { PlatformVersion } from "../../models/platform-version";
import { TCliRelease, TReleaseClient, TUpdateCheckCache } from "../dependencies";

export type TUpdateCheckConfig = {
  isCloud: boolean;
  isInfisicalCloud: boolean;
  // DISABLE_UPDATE_CHECK.
  isDisabled: boolean;
  platformVersion?: string;
};

// Best effort: air-gapped instances can't reach GitHub, so nothing here throws.
export type TUpdateCheckService = {
  isEnabled(): boolean;
  refresh(): Promise<void>;
  // Runs at boot, so a fresh instance doesn't wait a day for its first check.
  refreshMissing(): Promise<void>;
  // Null when already up to date.
  getAvailableUpdateVersion(): Promise<string | null>;
  getCliReleases(): Promise<TCliRelease[]>;
};

export class UpdateCheckService implements TUpdateCheckService {
  constructor(
    private readonly releaseClient: TReleaseClient,
    private readonly updateCheckCache: TUpdateCheckCache,
    private readonly licenseService: TLicenseService,
    private readonly config: TUpdateCheckConfig
  ) {}

  // Cloud and dedicated instances check CLI releases too, since customers run their own gateways.
  isEnabled(): boolean {
    return !this.config.isDisabled && !this.licenseService.hasOfflineLicenseKey();
  }

  async refresh(): Promise<void> {
    if (this.comparableVersion()) await this.refreshLatestVersion();
    if (this.isEnabled()) await this.refreshCliReleases();
  }

  async refreshMissing(): Promise<void> {
    try {
      if (this.comparableVersion() && !(await this.updateCheckCache.getLatestVersion())) {
        await this.refreshLatestVersion();
      }
      if (this.isEnabled() && !(await this.updateCheckCache.getCliReleases())) await this.refreshCliReleases();
    } catch (error) {
      logger.debug(error, "update-check: failed to refresh at boot");
    }
  }

  async getAvailableUpdateVersion(): Promise<string | null> {
    const current = this.comparableVersion();
    if (!current) return null;
    try {
      const latest = PlatformVersion.parse(await this.updateCheckCache.getLatestVersion());
      return latest?.isNewerThan(current) ? latest.value : null;
    } catch (error) {
      logger.debug(error, "update-check: failed to read the latest platform version");
      return null;
    }
  }

  async getCliReleases(): Promise<TCliRelease[]> {
    if (!this.isEnabled()) return [];
    try {
      return (await this.updateCheckCache.getCliReleases()) ?? [];
    } catch (error) {
      logger.debug(error, "update-check: failed to read CLI releases");
      return [];
    }
  }

  // Null when there's nothing to compare: Cloud deploys nonstop, and dedicated instances use a commit hash.
  private comparableVersion(): PlatformVersion | null {
    if (!this.isEnabled() || this.config.isCloud || this.config.isInfisicalCloud) return null;
    return PlatformVersion.parse(this.config.platformVersion);
  }

  private async refreshLatestVersion(): Promise<void> {
    try {
      const tag = await this.releaseClient.findLatestPlatformTag();
      const latest = PlatformVersion.parse(tag);
      if (!latest) {
        logger.warn(`update-check: could not interpret latest release tag [tagName=${tag}]`);
        return;
      }
      await this.updateCheckCache.saveLatestVersion(latest.value);
      logger.info(`update-check: refreshed latest platform version [latestVersion=${latest.value}]`);
    } catch (error) {
      logger.debug(error, "update-check: failed to refresh latest platform version");
    }
  }

  private async refreshCliReleases(): Promise<void> {
    try {
      const releases = await this.releaseClient.listCliReleases();
      if (!releases.length) {
        logger.warn("update-check: found no CLI releases in the GitHub response");
        return;
      }
      await this.updateCheckCache.saveCliReleases(releases);
      logger.info(`update-check: refreshed CLI releases [count=${releases.length}]`);
    } catch (error) {
      logger.debug(error, "update-check: failed to refresh CLI releases");
    }
  }
}
