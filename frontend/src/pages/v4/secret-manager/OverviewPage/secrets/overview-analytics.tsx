import { createContext, useContext, useMemo } from "react";

import { analytics, AnalyticsEvent } from "@app/lib/analytics";
import type {
  OverviewAnnotationProperties,
  OverviewCountBucket,
  OverviewFlowProperties,
  OverviewInteractionProperties,
  OverviewScopeProperties,
  SecretsAddResourceAction,
  SecretsAddResourceMenuLevel,
  SecretsAddResourceMenuSource
} from "@app/lib/analytics/events";

import { useV4Mode } from "../../../data/adapters";

type FlowPhase = OverviewFlowProperties["phase"];
type FlowExtra = Omit<OverviewFlowProperties, "action" | "resourceType" | "source" | "phase">;
export type OverviewFlow = Pick<OverviewFlowProperties, "action" | "resourceType" | "source"> &
  FlowExtra;
export type FlowFinish = (phase: FlowPhase, extra?: FlowExtra) => void;
export type FlowSession = {
  submit: (extra?: FlowExtra) => FlowFinish;
  stage: (extra?: FlowExtra) => void;
  cancel: () => void;
};

export const countBucket = (count: number): OverviewCountBucket => {
  if (count === 0) return "0";
  if (count === 1) return "1";
  if (count <= 5) return "2-5";
  if (count <= 20) return "6-20";
  if (count <= 100) return "21-100";
  return "101+";
};

export const flowOutcome = (saved: boolean, approvalOnly: boolean): FlowPhase => {
  if (!saved) return "failed";
  return approvalOnly ? "approval-requested" : "response-received";
};

export const annotationChange = (
  wasEmpty: boolean,
  isEmpty: boolean
): OverviewAnnotationProperties["change"] => {
  if (wasEmpty) return isEmpty ? undefined : "added";
  return isEmpty ? "removed" : "edited";
};

const createOverviewAnalytics = (orgId: string | undefined, scope: OverviewScopeProperties) => {
  const emit = (flow: OverviewFlow, phase: FlowPhase, extra?: FlowExtra) => {
    if (!orgId) return;
    analytics.captureForOrganization(AnalyticsEvent.SecretsOverviewFlowProgressed, orgId, {
      ...scope,
      ...flow,
      ...extra,
      phase
    });
  };
  const finisher = (flow: OverviewFlow): FlowFinish => {
    let done = false;
    return (phase, extra) => {
      if (done) return;
      done = true;
      emit(flow, phase, extra);
    };
  };
  return {
    viewed() {
      if (!orgId) return;
      analytics.captureForOrganization(AnalyticsEvent.SecretsOverviewViewed, orgId, scope);
    },
    loaded(resourceCount: number) {
      if (!orgId) return;
      analytics.captureForOrganization(AnalyticsEvent.SecretsOverviewLoaded, orgId, {
        ...scope,
        resourceCountBucket: countBucket(resourceCount),
        state: resourceCount === 0 ? "empty" : "populated"
      });
    },
    flow: emit,
    start(flow: OverviewFlow, extra?: FlowExtra): FlowFinish {
      emit(flow, "submitted", extra);
      return finisher({ ...flow, ...extra });
    },
    open(flow: OverviewFlow): FlowSession {
      let status: "open" | "closed" = "open";
      emit(flow, "opened");
      return {
        submit(extra) {
          status = "closed";
          emit(flow, "submitted", extra);
          return finisher({ ...flow, ...extra });
        },
        stage(extra) {
          if (status !== "open") return;
          status = "closed";
          emit(flow, "staged", extra);
        },
        cancel() {
          if (status !== "open") return;
          status = "closed";
          emit(flow, "canceled");
        }
      };
    },
    interaction(properties: OverviewInteractionProperties) {
      if (!orgId) return;
      analytics.captureForOrganization(AnalyticsEvent.SecretsOverviewInteraction, orgId, {
        ...scope,
        ...properties
      });
    },
    annotation(properties: OverviewAnnotationProperties) {
      if (!orgId) return;
      analytics.captureForOrganization(AnalyticsEvent.SecretsOverviewAnnotationProgressed, orgId, {
        ...scope,
        ...properties
      });
    },
    addResourceMenuOpened(
      source: SecretsAddResourceMenuSource,
      menuLevel: SecretsAddResourceMenuLevel
    ) {
      if (!orgId) return;
      analytics.captureForOrganization(AnalyticsEvent.SecretsAddResourceMenuOpened, orgId, {
        projectId: scope.projectId,
        source,
        menuLevel,
        environmentMode: scope.environmentMode === "single" ? "single" : "multiple"
      });
    },
    addResourceActionSelected(
      source: SecretsAddResourceMenuSource,
      action: SecretsAddResourceAction
    ) {
      if (!orgId) return;
      analytics.captureForOrganization(AnalyticsEvent.SecretsAddResourceActionSelected, orgId, {
        projectId: scope.projectId,
        source,
        action,
        environmentMode: scope.environmentMode === "single" ? "single" : "multiple"
      });
    }
  };
};

export type OverviewAnalytics = ReturnType<typeof createOverviewAnalytics>;

const OverviewAnalyticsContext = createContext<OverviewAnalytics>(
  createOverviewAnalytics(undefined, {
    projectId: "",
    route: "/organizations/$orgId/projects/secret-management/$projectId/overview",
    environmentMode: "none",
    folderScope: "root"
  })
);

export const OverviewAnalyticsProvider = OverviewAnalyticsContext.Provider;

export const useOverviewAnalytics = () => useContext(OverviewAnalyticsContext);

export const useOverviewAnalyticsScope = ({
  orgId,
  projectId,
  environmentCount,
  path
}: {
  orgId: string;
  projectId: string;
  environmentCount: number;
  path: string;
}) => {
  const live = useV4Mode() === "live";
  let environmentMode: OverviewScopeProperties["environmentMode"] = "none";
  if (environmentCount === 1) environmentMode = "single";
  if (environmentCount > 1) environmentMode = "multiple";
  const folderScope = path === "/" ? "root" : "nested";
  return useMemo(
    () =>
      createOverviewAnalytics(live ? orgId : undefined, {
        projectId,
        route: "/organizations/$orgId/projects/secret-management/$projectId/overview",
        environmentMode,
        folderScope
      }),
    [live, orgId, projectId, environmentMode, folderScope]
  );
};
