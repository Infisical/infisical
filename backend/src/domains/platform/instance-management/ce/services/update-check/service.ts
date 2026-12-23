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

// Best effort: an air-gapped instance can't reach GitHub, and nothing here may fail the read that asks for it. Every
// failure is logged at debug and no method throws.
export type TUpdateCheckService = {
  isEnabled(): boolean;
  // The daily check.
  refresh(): Promise<void>;
  // At boot, so a fresh instance isn't blind until the next daily check.
  refreshMissing(): Promise<void>;
  // The latest platform release when it's newer than this instance, null otherwise.
  getAvailableUpdateVersion(): Promise<string | null>;
  // The newest CLI releases, which the Gateway routes recommend updates from.
  getCliReleases(): Promise<TCliRelease[]>;
};

export class UpdateCheckService implements TUpdateCheckService {
  constructor(
    private readonly releaseClient: TReleaseClient,
    private readonly updateCheckCache: TUpdateCheckCache,
    private readonly licenseService: TLicenseService,
    private readonly config: TUpdateCheckConfig
  ) {}

  // CLI releases are checked on Infisical Cloud and dedicated instances too: their customers' gateways run whatever
  // release the customer installed. An offline license means the instance is air-gapped on purpose.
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

  // Null when the platform isn't checked: Infisical Cloud deploys continuously, and a dedicated instance's hash version
  // can't be compared.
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
