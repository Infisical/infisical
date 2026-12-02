import { z } from "zod";

import { EventDefinition } from "@app/domains/platform/events/ce/module";

// Emitted in the transaction that removes the project's row, so consumers hear about it even if the pod dies right
// after commit. The row is gone by the time they run, so the event carries what they need.
export const ProjectDeletedEventV1 = EventDefinition.define({
  domain: "project",
  entity: "project",
  action: "deleted",
  version: 1,
  data: z.object({
    // Projects created before the Postgres migration keep 24-character Mongo ids.
    projectId: z.string(),
    orgId: z.string().uuid(),
    type: z.string()
  })
});
