import type { TDomainCron } from "@app/domains/lib/jobs";
import { CronJobName } from "@app/lib/cron/cron-job";

import { TUpdateCheckService } from "../update-check/service";

// Frozen name and schedule: the previous release registers the same job.
export const registerUpdateCheckCron = (cron: TDomainCron, updateCheckService: TUpdateCheckService): void => {
  cron.register({
    name: CronJobName.InstanceUpdateCheck,
    pattern: "0 0 * * *",
    runHashTtlS: 3 * 24 * 60 * 60,
    enabled: updateCheckService.isEnabled(),
    handler: () => updateCheckService.refresh()
  });
};
