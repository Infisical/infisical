import { z } from "zod";

import { EventDefinition } from "@app/domains/platform/events/ce/module";

// Emitted in the tx that deletes the row, so a crash after commit can't lose it. Consumers can't read the row anymore.
export const ProjectDeletedEventV1 = EventDefinition.define({
  domain: "project",
  entity: "project",
  action: "deleted",
  version: 1,
  data: z.object({
    // Not a uuid: pre-Postgres projects keep 24-char Mongo ids.
    projectId: z.string(),
    orgId: z.string().uuid(),
    type: z.string()
  })
});
