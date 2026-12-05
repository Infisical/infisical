import { z } from "zod";

import { MAX_TARGET_IDS_PER_EVENT } from "../../models/enums";

// What a product puts in an event that fires alerts, or closes the targets of their Slack messages.
export const AlertEventPayloadSchema = z.object({
  orgId: z.string().uuid(),
  projectId: z.string().trim().min(1).max(255).nullish(),
  resourceType: z.string().trim().min(1).max(255),
  resourceId: z.string().trim().min(1).max(255).nullish(),
  targetIds: z.array(z.string().trim().min(1).max(255)).min(1).max(MAX_TARGET_IDS_PER_EVENT)
});

export type TAlertEventPayload = z.infer<typeof AlertEventPayloadSchema>;
