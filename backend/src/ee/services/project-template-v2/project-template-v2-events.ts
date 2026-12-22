import { v5 as uuidv5 } from "uuid";
import { z } from "zod";

import { EventDefinition } from "@app/domains/platform/events/ce/module";
import { AuditLogInfo } from "@app/ee/services/audit-log/audit-log-types";

// Namespaces the event ids derived below, so they can't collide with ids derived the same way elsewhere.
const PROJECT_TEMPLATE_APPLY_EVENT_ID_NAMESPACE = "1f6f4b0e-6a0e-4f1c-9a43-2b7c2d4e8a51";

const applyRunFields = {
  orgId: z.string().uuid(),
  templateId: z.string().uuid(),
  revision: z.number().int(),
  // Names the run, so a stale event can't overwrite a newer run's result.
  startedAt: z.string().datetime(),
  // The requester's, so each project's audit log names them.
  auditLogInfo: z.custom<AuditLogInfo>((value) => typeof value === "object" && value !== null)
};

// One per page of linked projects. Each queues its page and the next page's event in one transaction, so a run that
// stops halfway resumes from the outbox.
export const ProjectTemplateApplyBatchRequestedEventV1 = EventDefinition.define({
  domain: "project-template",
  entity: "apply-batch",
  action: "requested",
  version: 1,
  data: z.object({
    ...applyRunFields,
    afterProjectId: z.string().nullable()
  })
});

// One per linked project. The revision is the one the user previewed: a project is skipped once the template has moved
// past it.
export const ProjectTemplateApplyRequestedEventV1 = EventDefinition.define({
  domain: "project-template",
  entity: "project-apply",
  action: "requested",
  version: 1,
  data: z.object({
    ...applyRunFields,
    projectId: z.string()
  })
});

// Derived from the run, so a batch delivered twice queues nothing twice: the outbox ignores an event id it already has.
export const applyBatchEventId = (run: { templateId: string; startedAt: string }, afterProjectId: string | null) =>
  uuidv5(`${run.templateId}:${run.startedAt}:batch:${afterProjectId ?? ""}`, PROJECT_TEMPLATE_APPLY_EVENT_ID_NAMESPACE);

export const applyProjectEventId = (run: { templateId: string; startedAt: string }, projectId: string) =>
  uuidv5(`${run.templateId}:${run.startedAt}:project:${projectId}`, PROJECT_TEMPLATE_APPLY_EVENT_ID_NAMESPACE);
