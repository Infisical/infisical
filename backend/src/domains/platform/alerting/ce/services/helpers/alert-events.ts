import { z } from "zod";

import { EventDefinition } from "@app/domains/platform/events/ce/module";

// Emitted when the edit right after an alert is posted fails, so it retries without running the delivery again.
export const AlertMessageUpdateFailedEventV1 = EventDefinition.define({
  domain: "alert",
  entity: "message",
  action: "update-failed",
  version: 1,
  data: z.object({
    orgId: z.string().uuid(),
    projectId: z.string().nullish(),
    resourceType: z.string().trim().min(1).max(255),
    targetIds: z.array(z.string().trim().min(1).max(255)).min(1)
  })
});
