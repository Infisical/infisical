import { z } from "zod";

import { KeyStorePrefixes, KeyStoreTtls, TKeyStoreFactory } from "@app/keystore/keystore";
import { getConfig } from "@app/lib/config/env";
import { request } from "@app/lib/config/request";
import { CronJobName, TCronJobFactory } from "@app/lib/cron/cron-job";
import { logger } from "@app/lib/logger";

import { pickGatewayCliRelease } from "./gateway-v2-auto-update-fns";

const GITHUB_CLI_RELEASES_URL = "https://api.github.com/repos/Infisical/cli/releases";

// How long a CLI release has to be public before gateways that follow the latest release move to it, so a bad
// release can be pulled from GitHub before it reaches them.
export const GATEWAY_CLI_RELEASE_SOAK_MS = 48 * 60 * 60 * 1000;

type TGatewayV2ReleaseServiceFactoryDep = {
  cronJob: TCronJobFactory;
  keyStore: Pick<TKeyStoreFactory, "getItem" | "setItemWithExpiry">;
};

export type TGatewayV2ReleaseServiceFactory = ReturnType<typeof gatewayV2ReleaseServiceFactory>;

export const gatewayV2ReleaseServiceFactory = ({ cronJob, keyStore }: TGatewayV2ReleaseServiceFactoryDep) => {
  // DISABLE_UPDATE_CHECK promises operators that the instance makes no request to GitHub. Unlike the instance's own
  // update check, an offline license doesn't turn this off: instances with internet access use offline licenses too.
  const isEnabled = !getConfig().DISABLE_UPDATE_CHECK;

  const refreshLatestVersion = async () => {
    try {
      // One page: GitHub lists releases newest first, and the one we want is the newest that has soaked, which is
      // never 100 releases back.
      const { data } = await request.get<unknown>(GITHUB_CLI_RELEASES_URL, {
        params: { per_page: 100 },
        headers: { Accept: "application/vnd.github+json" },
        timeout: 10_000
      });

      const releases = z.array(z.unknown()).safeParse(data);
      if (!releases.success) {
        logger.warn("gateway-auto-update: GitHub returned an unexpected body for the Infisical CLI releases");
        return;
      }

      const latestVersion = pickGatewayCliRelease(releases.data, new Date(), GATEWAY_CLI_RELEASE_SOAK_MS);
      if (!latestVersion) {
        logger.warn("gateway-auto-update: no Infisical CLI release has been public long enough to roll out");
        return;
      }

      await keyStore.setItemWithExpiry(
        KeyStorePrefixes.GatewayLatestCliVersion,
        KeyStoreTtls.GatewayLatestCliVersionInSeconds,
        latestVersion
      );
      logger.info(`gateway-auto-update: refreshed latest Infisical CLI release [latestVersion=${latestVersion}]`);
    } catch (err) {
      // Instances without access to GitHub fail here every time; their gateways keep their version unless pinned.
      logger.debug(err, "gateway-auto-update: failed to refresh the latest Infisical CLI release");
    }
  };

  const init = () => {
    cronJob.register({
      name: CronJobName.GatewayCliReleaseRefresh,
      pattern: "23 * * * *",
      runHashTtlS: 2 * 60 * 60,
      enabled: isEnabled,
      handler: refreshLatestVersion
    });

    if (!isEnabled) return;

    // So a fresh instance doesn't wait up to an hour before its gateways get a target.
    void keyStore
      .getItem(KeyStorePrefixes.GatewayLatestCliVersion)
      .then((cached) => (cached ? undefined : refreshLatestVersion()))
      .catch((err) => logger.debug(err, "gateway-auto-update: failed to refresh the latest CLI release at boot"));
  };

  // Never throws: a missing target only means gateways that follow the latest release stay where they are.
  const getLatestVersion = async (): Promise<string | null> => {
    if (!isEnabled) return null;
    try {
      return await keyStore.getItem(KeyStorePrefixes.GatewayLatestCliVersion);
    } catch (err) {
      logger.debug(err, "gateway-auto-update: failed to read the latest Infisical CLI release from the keystore");
      return null;
    }
  };

  return { init, getLatestVersion };
};
