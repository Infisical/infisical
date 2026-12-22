import { z } from "zod";

import { CRON_JOB_TRIGGER } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { CronJobName } from "@app/lib/cron/cron-job";
import { writeLimit } from "@app/server/config/rateLimiter";
import { verifyInstanceAdmin } from "@app/server/plugins/auth/superAdmin";

import { TInstanceOperationsRouterDeps } from "./types";

// Mounted at /api/v1/admin beside the legacy admin router.
export const registerInstanceOperationsRouter = async (
  server: FastifyZodProvider,
  { usageReports, scheduledJobService }: TInstanceOperationsRouterDeps
) => {
  server.route({
    method: "POST",
    url: "/usage-report/generate",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      response: {
        200: z.object({
          csvContent: z.string(),
          signature: z.string(),
          filename: z.string()
        })
      }
    },
    onRequest: verifyInstanceAdmin([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async () => {
      const result = await usageReports.generateUsageReportCSV();

      return {
        csvContent: result.csvContent,
        signature: result.signature,
        filename: result.filename
      };
    }
  });

  // Lets blackbox tests run a scheduled job on demand instead of waiting for its schedule.
  server.route({
    method: "POST",
    url: "/cron-jobs/:jobName/trigger",
    config: {
      rateLimit: writeLimit
    },
    schema: {
      hide: true,
      operationId: "triggerAdminCronJob",
      description: CRON_JOB_TRIGGER.description,
      params: z.object({
        jobName: z.nativeEnum(CronJobName).describe(CRON_JOB_TRIGGER.jobName)
      }),
      response: {
        200: z.object({
          jobName: z.string().describe(CRON_JOB_TRIGGER.response.jobName)
        })
      }
    },
    onRequest: verifyInstanceAdmin([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    handler: async (req) => {
      await scheduledJobService.runNow(req.params.jobName);
      return { jobName: req.params.jobName };
    }
  });
};
