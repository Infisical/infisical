import { z } from "zod";

import { EventDefinition, TEventInput } from "@app/domains/platform/events/ce/module";
import { chunkArray } from "@app/lib/fn";

const GRANTS_PER_EVENT = 100;

// Additional privileges deleted that an approval grant had created, so Approvals can close those grants. Only the
// grant ids travel: the privilege rows are gone. In the outbox once emitted: change it only additively.
export const PrivilegeGrantsDeletedEvent = EventDefinition.define({
  domain: "access-control",
  entity: "privilege-grant",
  action: "deleted",
  version: 1,
  data: z.object({
    grantIds: z.array(z.string().uuid()).min(1).max(GRANTS_PER_EVENT)
  })
});

export const buildPrivilegeGrantsDeletedEvents = (grantIds: (string | null | undefined)[]): TEventInput[] => {
  const ids = [...new Set(grantIds.filter((grantId): grantId is string => Boolean(grantId)))];
  return chunkArray(ids, GRANTS_PER_EVENT).map((chunk) => PrivilegeGrantsDeletedEvent.build({ grantIds: chunk }));
};
