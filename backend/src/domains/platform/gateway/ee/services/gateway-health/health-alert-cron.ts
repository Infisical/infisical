import type { TDomainCron } from "@app/domains/lib/jobs";
import { CronJobName } from "@app/lib/cron/cron-job";
import { logger } from "@app/lib/logger";

import { TGatewayHealthService } from "./service";

// The cron name and schedule are frozen: the previous release registers the same job.
export const registerHealthAlertCron = (
  cron: TDomainCron,
  isSecondaryInstance: boolean,
  gatewayHealthService: Pick<TGatewayHealthService, "runHealthChecks">
): void => {
  cron.register({
    name: CronJobName.HealthAlert,
    pattern: "*/5 * * * *",
    runHashTtlS: 60 * 60,
    enabled: !isSecondaryInstance,
    handler: async () => {
      logger.info("cron[health-alert]: health check task started");
      await gatewayHealthService.runHealthChecks();
    }
  });
};
