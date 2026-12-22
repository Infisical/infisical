import { PermissionDeniedError } from "@app/domains/lib/errors";
import type { TDomainCronTrigger } from "@app/domains/lib/jobs";

// Callers check the actor is an instance admin.
export type TScheduledJobService = {
  // Refuses unless ALLOW_CRON_JOB_TRIGGER is set.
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
        message:
          "Triggering scheduled jobs is turned off on this instance. Set ALLOW_CRON_JOB_TRIGGER=true to allow it."
      });
    }
    await this.cronJob.runNow(jobName);
  }
}
