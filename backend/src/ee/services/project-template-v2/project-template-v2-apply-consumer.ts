import { z } from "zod";

import {
  EventResultStatus,
  parseEventPayload,
  runEventsConcurrentlyByKey,
  TEvent,
  TEventConsumer,
  TEventConsumerResult
} from "@app/domains/platform/events/ce/module";

import { TProjectTemplateV2ApplyServiceFactory } from "./project-template-v2-apply-service";
import {
  ProjectTemplateApplyBatchRequestedEventV1,
  ProjectTemplateApplyRequestedEventV1
} from "./project-template-v2-events";

export const PROJECT_TEMPLATE_APPLY_CONSUMER = "project-template-apply";
export const PROJECT_TEMPLATE_APPLY_BATCH_CONSUMER = "project-template-apply-batch";

const PROJECTS_APPLIED_CONCURRENCY = 3;

type TData = z.infer<typeof ProjectTemplateApplyRequestedEventV1.data>;

export const projectTemplateApplyConsumerFactory = ({
  projectTemplateV2ApplyService
}: {
  projectTemplateV2ApplyService: Pick<
    TProjectTemplateV2ApplyServiceFactory,
    "applyToProject" | "isApplyRefusal" | "recordApplyFailure"
  >;
}): TEventConsumer<TData> => {
  const handleEvent = async (event: TEvent): Promise<TEventConsumerResult> => {
    const parsed = parseEventPayload(event, ProjectTemplateApplyRequestedEventV1.data, "project template apply");
    if (parsed.failure) return parsed.failure;
    const { templateId, projectId, startedAt } = parsed.data;

    try {
      await projectTemplateV2ApplyService.applyToProject(parsed.data);
      return { id: event.id, status: EventResultStatus.Delivered };
    } catch (error) {
      const isRefusal = projectTemplateV2ApplyService.isApplyRefusal(error);
      if (!isRefusal && !event.isFinalAttempt)
        return {
          id: event.id,
          status: EventResultStatus.Retry,
          error: error instanceof Error ? error.message : "Unknown error"
        };
      await projectTemplateV2ApplyService.recordApplyFailure({ templateId, projectId, startedAt, error });
      return { id: event.id, status: EventResultStatus.Failed, error: (error as Error)?.message };
    }
  };

  return {
    name: PROJECT_TEMPLATE_APPLY_CONSUMER,
    dataSchema: ProjectTemplateApplyRequestedEventV1.data,
    subscribesTo: (eventType) => eventType === ProjectTemplateApplyRequestedEventV1.type,
    handle: (events) =>
      runEventsConcurrentlyByKey(events, {
        keyOf: (event) => (event.data as Partial<TData>).projectId,
        concurrency: PROJECTS_APPLIED_CONCURRENCY,
        handleEvent
      })
  };
};

type TBatchData = z.infer<typeof ProjectTemplateApplyBatchRequestedEventV1.data>;

export const projectTemplateApplyBatchConsumerFactory = ({
  projectTemplateV2ApplyService
}: {
  projectTemplateV2ApplyService: Pick<TProjectTemplateV2ApplyServiceFactory, "queueApplyBatch" | "recordQueueFailure">;
}): TEventConsumer<TBatchData> => {
  const handleEvent = async (event: TEvent): Promise<TEventConsumerResult> => {
    const parsed = parseEventPayload(
      event,
      ProjectTemplateApplyBatchRequestedEventV1.data,
      "project template apply batch"
    );
    if (parsed.failure) return parsed.failure;

    try {
      await projectTemplateV2ApplyService.queueApplyBatch(parsed.data);
      return { id: event.id, status: EventResultStatus.Delivered };
    } catch (error) {
      if (!event.isFinalAttempt)
        return {
          id: event.id,
          status: EventResultStatus.Retry,
          error: error instanceof Error ? error.message : "Unknown error"
        };
      const { templateId, startedAt, afterProjectId } = parsed.data;
      await projectTemplateV2ApplyService.recordQueueFailure({ templateId, startedAt, afterProjectId, error });
      return { id: event.id, status: EventResultStatus.Failed, error: (error as Error)?.message };
    }
  };

  return {
    name: PROJECT_TEMPLATE_APPLY_BATCH_CONSUMER,
    dataSchema: ProjectTemplateApplyBatchRequestedEventV1.data,
    subscribesTo: (eventType) => eventType === ProjectTemplateApplyBatchRequestedEventV1.type,
    // One run's batches chain one after another, so a template's batches never run side by side.
    handle: (events) =>
      runEventsConcurrentlyByKey(events, {
        keyOf: (event) => (event.data as Partial<TBatchData>).templateId,
        concurrency: PROJECTS_APPLIED_CONCURRENCY,
        handleEvent
      })
  };
};
