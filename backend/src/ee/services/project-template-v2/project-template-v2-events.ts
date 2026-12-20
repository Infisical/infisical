import { z } from "zod";

import { EventDefinition } from "@app/domains/platform/events/ce/module";

// One per linked project when a template is applied. The revision is the one the user previewed: a project is skipped
// once the template has moved past it.
export const ProjectTemplateApplyRequestedEventV1 = EventDefinition.define({
  domain: "project-template",
  entity: "project-apply",
  action: "requested",
  version: 1,
  data: z.object({
    orgId: z.string().uuid(),
    templateId: z.string().uuid(),
    projectId: z.string(),
    revision: z.number().int()
  })
});
