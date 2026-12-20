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
import { ProjectTemplateApplyRequestedEventV1 } from "./project-template-v2-events";

export const PROJECT_TEMPLATE_APPLY_CONSUMER = "project-template-apply";

// Few at a time: each project's apply holds a connection and its members' org-access locks while it runs.
const PROJECTS_APPLIED_AT_ONCE = 3;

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
    const { templateId, projectId } = parsed.data;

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
      await projectTemplateV2ApplyService.recordApplyFailure({ templateId, projectId, error });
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
        concurrency: PROJECTS_APPLIED_AT_ONCE,
        handleEvent
      })
  };
};
