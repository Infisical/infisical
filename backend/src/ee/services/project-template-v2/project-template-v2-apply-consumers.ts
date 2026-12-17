import {
  EventResultStatus,
  parseEventPayload,
  runEventsConcurrentlyByKey,
  runEventsSerially,
  TEvent,
  TEventConsumer,
  TEventConsumerResult
} from "@app/domains/platform/events/ce/module";
import { EventType, TAuditLogServiceFactory } from "@app/ee/services/audit-log/audit-log-types";
import { ActorType } from "@app/lib/auth/actor-types";
import { TEventEmitter } from "@app/lib/knex/event-emitter";
import { logger } from "@app/lib/logger";
import { TProjectDALFactory } from "@app/services/project/project-dal";

import { APPLY_FAILED_UNEXPECTEDLY, TProjectTemplateV2ApplyServiceFactory } from "./project-template-v2-apply-service";
import { TProjectTemplateV2DALFactory } from "./project-template-v2-dal";
import {
  buildLinkedProjectApplyRequested,
  LinkedProjectApplyRequestedEventV1,
  ProjectTemplateApplyRequestedEventV1,
  TLinkedProjectApplyRequested,
  TProjectTemplateApplyRequested
} from "./project-template-v2-events";
import { ProjectTemplateV2LinkStatus } from "./project-template-v2-types";

export const PROJECT_TEMPLATE_APPLY_FANOUT_CONSUMER = "project-template-v2-apply-fanout";
export const LINKED_PROJECT_APPLY_CONSUMER = "project-template-v2-linked-project-apply";

const FANOUT_PAGE_SIZE = 100;
// Each project holds a connection and its locks for one short transaction, so a few at a time keeps the pool free.
const LINKED_PROJECT_APPLY_CONCURRENCY = 3;

// Queues every linked project of a run, a page per transaction. The template row is read FOR SHARE, the lock a new run
// takes FOR UPDATE, so a page either sees the run it was emitted for or stops; it can never overwrite a newer run.
export const projectTemplateApplyFanoutConsumerFactory = ({
  projectTemplateV2DAL,
  eventEmitter
}: {
  projectTemplateV2DAL: Pick<TProjectTemplateV2DALFactory, "transaction" | "lockTemplate" | "queueProjectsForRun">;
  eventEmitter: TEventEmitter;
}): TEventConsumer<TProjectTemplateApplyRequested> => {
  const $handleEvent = async (event: TEvent): Promise<TEventConsumerResult> => {
    const { data, failure } = parseEventPayload(
      event,
      ProjectTemplateApplyRequestedEventV1.data,
      "project template apply"
    );
    if (failure) return failure;
    const { templateId, runId, revision } = data;

    const queuePage = (afterProjectId: string | null) =>
      projectTemplateV2DAL.transaction(async (tx) => {
        const template = await projectTemplateV2DAL.lockTemplate(templateId, "share", tx);
        if (!template || template.lastApplyRunId !== runId) return null;
        const queued = await projectTemplateV2DAL.queueProjectsForRun(
          { templateId, runId, revision, afterProjectId, limit: FANOUT_PAGE_SIZE },
          tx
        );
        await eventEmitter.emit(
          queued.queuedProjectIds.map((projectId) =>
            buildLinkedProjectApplyRequested({ templateId, projectId, runId, revision })
          ),
          tx
        );
        return queued.lastProjectId;
      });

    let cursor: string | null = null;
    do {
      // eslint-disable-next-line no-await-in-loop
      cursor = await queuePage(cursor);
    } while (cursor);
    return { id: event.id, status: EventResultStatus.Delivered };
  };

  return {
    name: PROJECT_TEMPLATE_APPLY_FANOUT_CONSUMER,
    dataSchema: ProjectTemplateApplyRequestedEventV1.data,
    subscribesTo: (type: string) => type === ProjectTemplateApplyRequestedEventV1.type,
    handle: (events) => runEventsSerially(events, $handleEvent)
  };
};

export const linkedProjectApplyConsumerFactory = ({
  projectTemplateV2DAL,
  projectTemplateV2ApplyService,
  onProjectApplied
}: {
  projectTemplateV2DAL: Pick<TProjectTemplateV2DALFactory, "finishProjectRun">;
  projectTemplateV2ApplyService: Pick<TProjectTemplateV2ApplyServiceFactory, "applyToProject">;
  // Writes the per-project audit log. Never throws back into the consumer.
  onProjectApplied: (input: TLinkedProjectApplyRequested & { outcome: string; detail: unknown }) => Promise<void>;
}): TEventConsumer<TLinkedProjectApplyRequested> => {
  const $markFailed = async ({ projectId, runId }: TLinkedProjectApplyRequested) => {
    try {
      await projectTemplateV2DAL.finishProjectRun({
        projectId,
        runId,
        status: ProjectTemplateV2LinkStatus.Failed,
        lastError: APPLY_FAILED_UNEXPECTEDLY
      });
    } catch (error) {
      logger.error(error, `Failed to record project template apply failure [projectId=${projectId}]`);
    }
  };

  const $handleEvent = async (event: TEvent): Promise<TEventConsumerResult> => {
    const { data, failure } = parseEventPayload(event, LinkedProjectApplyRequestedEventV1.data, "linked project apply");
    if (failure) return failure;

    try {
      const result = await projectTemplateV2ApplyService.applyToProject(data);
      if (result.outcome === "retry") {
        if (event.isFinalAttempt) {
          await $markFailed(data);
          return { id: event.id, status: EventResultStatus.Failed, error: "Project environments stayed locked" };
        }
        return { id: event.id, status: EventResultStatus.Retry };
      }
      if (result.outcome !== "superseded")
        await onProjectApplied({ ...data, outcome: result.outcome, detail: result }).catch((error) => {
          logger.error(error, `Failed to audit project template apply [projectId=${data.projectId}]`);
        });
      return { id: event.id, status: EventResultStatus.Delivered };
    } catch (error) {
      logger.error(error, `Project template apply failed [projectId=${data.projectId}] [runId=${data.runId}]`);
      if (event.isFinalAttempt) {
        await $markFailed(data);
        return { id: event.id, status: EventResultStatus.Failed, error: APPLY_FAILED_UNEXPECTEDLY };
      }
      return { id: event.id, status: EventResultStatus.Retry };
    }
  };

  return {
    name: LINKED_PROJECT_APPLY_CONSUMER,
    dataSchema: LinkedProjectApplyRequestedEventV1.data,
    subscribesTo: (type: string) => type === LinkedProjectApplyRequestedEventV1.type,
    handle: (events) =>
      runEventsConcurrentlyByKey(events, {
        keyOf: (event) => LinkedProjectApplyRequestedEventV1.data.safeParse(event.data).data?.projectId,
        concurrency: LINKED_PROJECT_APPLY_CONCURRENCY,
        handleEvent: $handleEvent
      })
  };
};

// Each project's outcome lands in that project's audit log, so its admins can see what the template changed.
export const projectApplyAuditor =
  ({
    projectTemplateV2DAL,
    projectDAL,
    auditLogService
  }: {
    projectTemplateV2DAL: Pick<TProjectTemplateV2DALFactory, "findById">;
    projectDAL: Pick<TProjectDALFactory, "findById">;
    auditLogService: Pick<TAuditLogServiceFactory, "createAuditLog">;
  }) =>
  async ({
    templateId,
    projectId,
    revision,
    outcome,
    detail
  }: TLinkedProjectApplyRequested & { outcome: string; detail: unknown }) => {
    const [template, project] = await Promise.all([
      projectTemplateV2DAL.findById(templateId),
      projectDAL.findById(projectId)
    ]);
    if (!template || !project) return;
    const result = detail as { reason?: string; summary?: Record<string, unknown>; warnings?: string[] };
    await auditLogService.createAuditLog({
      actor: { type: ActorType.PLATFORM, metadata: {} },
      orgId: project.orgId,
      projectId,
      event: {
        type: EventType.APPLY_PROJECT_TEMPLATE_V2_TO_PROJECT,
        metadata: {
          templateId,
          templateName: template.name,
          revision,
          outcome,
          ...(result.reason && { reason: result.reason }),
          ...(result.summary && { changes: result.summary }),
          ...(result.warnings?.length && { warnings: result.warnings })
        }
      }
    });
  };
