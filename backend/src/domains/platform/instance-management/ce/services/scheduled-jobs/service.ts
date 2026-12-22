import { PermissionDeniedError } from "@app/domains/lib/errors";
import type { TDomainCronTrigger } from "@app/domains/lib/jobs";

// Running a scheduled job on demand, which the blackbox tests use instead of waiting for its schedule. Callers check
// that the actor is an instance admin.
export type TScheduledJobService = {
  // Refuses unless the instance allows it (ALLOW_CRON_JOB_TRIGGER).
  runNow(jobName: string): Promise<void>;
};

export class ScheduledJobService implements TScheduledJobService {
  constructor(
    private readonly cronJob: TDomainCronTrigger,
    private readonly isTriggerAllowed: boolean
  ) {}

  async runNow(jobName: string): Promise<void> {
    if (!this.isTriggerAllowed) {
      throw new PermissionDeniedError({
        name: "ForbiddenError",
        message:
          "Triggering scheduled jobs is turned off on this instance. Set ALLOW_CRON_JOB_TRIGGER=true to allow it."
      });
    }
    await this.cronJob.runNow(jobName);
  }
}
