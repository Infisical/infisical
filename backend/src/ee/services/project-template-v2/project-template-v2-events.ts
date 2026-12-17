import { v5 as uuidv5 } from "uuid";
import { z } from "zod";

import { EventDefinition } from "@app/domains/platform/events/ce/module";

const APPLY_RUN_EVENT_ID_NAMESPACE = "1b7f3c2e-6c6e-4b8a-9a2c-3f0f1d7f5a41";

export const ProjectTemplateApplyRequestedEventV1 = EventDefinition.define({
  domain: "project-management",
  entity: "project-template",
  action: "apply-requested",
  version: 1,
  data: z.object({
    templateId: z.string().uuid(),
    runId: z.string().uuid(),
    revision: z.number().int().min(1)
  })
});

export const LinkedProjectApplyRequestedEventV1 = EventDefinition.define({
  domain: "project-management",
  entity: "linked-project",
  action: "apply-requested",
  version: 1,
  data: z.object({
    templateId: z.string().uuid(),
    projectId: z.string(),
    runId: z.string().uuid(),
    revision: z.number().int().min(1)
  })
});

export type TProjectTemplateApplyRequested = z.infer<typeof ProjectTemplateApplyRequestedEventV1.data>;
export type TLinkedProjectApplyRequested = z.infer<typeof LinkedProjectApplyRequestedEventV1.data>;

// One event per project per run: a redelivered fan-out page emits the same id, which the outbox drops.
export const buildLinkedProjectApplyRequested = (data: TLinkedProjectApplyRequested) => ({
  ...LinkedProjectApplyRequestedEventV1.build(data),
  id: uuidv5(`${data.runId}:${data.projectId}`, APPLY_RUN_EVENT_ID_NAMESPACE)
});
