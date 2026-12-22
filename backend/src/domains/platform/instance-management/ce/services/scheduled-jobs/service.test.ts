import { PermissionDeniedError } from "@app/domains/lib/errors";

import { ScheduledJobService } from "./service";

const arrange = (isTriggerAllowed: boolean) => {
  const ran: string[] = [];
  const service = new ScheduledJobService(
    {
      runNow: async (name) => {
        ran.push(name);
      }
    },
    isTriggerAllowed
  );
  return { service, ran };
};

describe("ScheduledJobService.runNow", () => {
  test("should run the job when the instance allows triggering", async () => {
    // Setup
    const { service, ran } = arrange(true);

    // Action
    await service.runNow("daily-alert-processing");

    // Assert
    expect(ran).toEqual(["daily-alert-processing"]);
  });

  test("should refuse and run nothing when the instance does not allow triggering", async () => {
    // Setup
    const { service, ran } = arrange(false);

    // Action
    const result = service.runNow("daily-alert-processing");

    // Assert
    await expect(result).rejects.toThrow(
      new PermissionDeniedError({
        name: "ForbiddenError",
        message:
          "Triggering scheduled jobs is turned off on this instance. Set ALLOW_CRON_JOB_TRIGGER=true to allow it."
      })
    );
    expect(ran).toEqual([]);
  });
});
