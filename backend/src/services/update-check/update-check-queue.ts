import { TLicenseService } from "@app/domains/platform/license/ce/module";
import { KeyStorePrefixes, KeyStoreTtls, TKeyStoreFactory } from "@app/keystore/keystore";
import { getConfig } from "@app/lib/config/env";
import { request } from "@app/lib/config/request";
import { CronJobName, TCronJobFactory } from "@app/lib/cron/cron-job";
import { logger } from "@app/lib/logger";

import {
  isCliReleaseCheckEnabled,
  isUpdateCheckEnabled,
  isVersionNewer,
  parseCachedCliReleases,
  parseCliReleases,
  parseSemanticVersion,
  TCliRelease
} from "./update-check-fns";

const GITHUB_LATEST_RELEASE_URL = "https://api.github.com/repos/Infisical/infisical/releases/latest";
const GITHUB_CLI_RELEASES_URL = "https://api.github.com/repos/Infisical/cli/releases";
// The newest page is enough: it holds months of releases, and a gateway older than all of them is recommended an
// update either way, since its version was superseded before the oldest release on the page came out.
const CLI_RELEASES_PAGE_SIZE = 100;

type TUpdateCheckServiceFactoryDep = {
  cronJob: TCronJobFactory;
  keyStore: Pick<TKeyStoreFactory, "getItem" | "setItemWithExpiry">;
  licenseService: TLicenseService;
};

export type TUpdateCheckServiceFactory = ReturnType<typeof updateCheckServiceFactory>;

export const updateCheckServiceFactory = ({ cronJob, keyStore, licenseService }: TUpdateCheckServiceFactoryDep) => {
  const appCfg = getConfig();

  const isEnabled = isUpdateCheckEnabled({
    isInfisicalCloud: appCfg.INFISICAL_CLOUD,
    isCloud: appCfg.isCloud,
    isUpdateCheckDisabled: appCfg.DISABLE_UPDATE_CHECK,
    hasOfflineLicense: licenseService.hasOfflineLicenseKey(),
    platformVersion: appCfg.INFISICAL_PLATFORM_VERSION
  });

  const isCliCheckEnabled = isCliReleaseCheckEnabled({
    isUpdateCheckDisabled: appCfg.DISABLE_UPDATE_CHECK,
    hasOfflineLicense: licenseService.hasOfflineLicenseKey()
  });

  const refreshLatestVersion = async () => {
    try {
      const { data } = await request.get<{ tag_name?: unknown }>(GITHUB_LATEST_RELEASE_URL, {
        headers: { Accept: "application/vnd.github+json" },
        timeout: 10_000
      });

      const tagName = data.tag_name;
      const latestVersion = typeof tagName === "string" ? tagName.replace(/^v/i, "") : null;
      if (!latestVersion || !parseSemanticVersion(latestVersion)) {
        logger.warn(`update-check: could not interpret latest release tag [tagName=${String(tagName)}]`);
        return;
      }

      await keyStore.setItemWithExpiry(
        KeyStorePrefixes.UpdateCheckLatestVersion,
        KeyStoreTtls.UpdateCheckLatestVersionInSeconds,
        latestVersion
      );
      logger.info(`update-check: refreshed latest platform version [latestVersion=${latestVersion}]`);
    } catch (err) {
      // best effort: air-gapped instances cannot reach GitHub, and a missed refresh
      // only delays the nudge until the next daily fire, so failures stay quiet
      // instead of surfacing as failed cron runs
      logger.debug(err, "update-check: failed to refresh latest platform version");
    }
  };

  const refreshCliReleases = async () => {
    try {
      const { data } = await request.get<unknown>(GITHUB_CLI_RELEASES_URL, {
        params: { per_page: CLI_RELEASES_PAGE_SIZE },
        headers: { Accept: "application/vnd.github+json" },
        timeout: 10_000
      });

      const releases = parseCliReleases(data);
      if (!releases.length) {
        logger.warn("update-check: found no CLI releases in the GitHub response");
        return;
      }

      await keyStore.setItemWithExpiry(
        KeyStorePrefixes.UpdateCheckCliReleases,
        KeyStoreTtls.UpdateCheckCliReleasesInSeconds,
        JSON.stringify(releases)
      );
      logger.info(`update-check: refreshed CLI releases [count=${releases.length}]`);
    } catch (err) {
      // best effort, like the platform check: a gateway only misses an update recommendation meanwhile
      logger.debug(err, "update-check: failed to refresh CLI releases");
    }
  };

  // Refreshes once at boot so a fresh instance is not blind until the next fire.
  const refreshIfMissing = (key: string, refresh: () => Promise<void>) => {
    void keyStore
      .getItem(key)
      .then((cached) => (cached ? undefined : refresh()))
      .catch((err) => logger.debug(err, `update-check: failed to refresh at boot [key=${key}]`));
  };

  const init = () => {
    cronJob.register({
      name: CronJobName.InstanceUpdateCheck,
      pattern: "0 0 * * *", // daily at midnight UTC
      runHashTtlS: 3 * 24 * 60 * 60,
      enabled: isEnabled || isCliCheckEnabled,
      handler: async () => {
        if (isEnabled) await refreshLatestVersion();
        if (isCliCheckEnabled) await refreshCliReleases();
      }
    });

    if (isEnabled) refreshIfMissing(KeyStorePrefixes.UpdateCheckLatestVersion, refreshLatestVersion);
    if (isCliCheckEnabled) refreshIfMissing(KeyStorePrefixes.UpdateCheckCliReleases, refreshCliReleases);
  };

  // Returns the latest release version when it is newer than the running instance, null
  // otherwise (up to date, check disabled, no data fetched yet, or keystore unavailable).
  // Never throws: the optional indicator must not be able to fail admin config reads.
  const getAvailableUpdateVersion = async () => {
    if (!isEnabled) return null;

    let latestVersion: string | null;
    try {
      latestVersion = await keyStore.getItem(KeyStorePrefixes.UpdateCheckLatestVersion);
    } catch (err) {
      logger.debug(err, "update-check: failed to read latest platform version from the keystore");
      return null;
    }
    if (!latestVersion) return null;

    const latest = parseSemanticVersion(latestVersion);
    const current = parseSemanticVersion(appCfg.INFISICAL_PLATFORM_VERSION);
    if (!latest || !current) return null;

    return isVersionNewer(latest, current) ? latestVersion : null;
  };

  // The newest CLI releases, or none when the check is off or hasn't fetched them yet. Never throws: an update
  // recommendation is optional and must not be able to fail a gateway read.
  const getCliReleases = async (): Promise<TCliRelease[]> => {
    if (!isCliCheckEnabled) return [];

    try {
      const cached = await keyStore.getItem(KeyStorePrefixes.UpdateCheckCliReleases);
      return cached ? parseCachedCliReleases(cached) : [];
    } catch (err) {
      logger.debug(err, "update-check: failed to read CLI releases from the keystore");
      return [];
    }
  };

  return { init, getAvailableUpdateVersion, getCliReleases };
};
