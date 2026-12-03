import { z } from "zod";

import { EventDefinition } from "@app/domains/platform/events/ce/module";

// Emitted in the transaction that deletes the user's row, one per user, so consumers hear about it even if the pod dies
// right after commit. The row and its memberships are gone by the time they run.
export const UserDeletedEventV1 = EventDefinition.define({
  domain: "user-accounts",
  entity: "user",
  action: "deleted",
  version: 1,
  data: z.object({
    userId: z.string().uuid()
  })
});
