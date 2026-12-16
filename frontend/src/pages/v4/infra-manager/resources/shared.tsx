import { Badge, type BadgeTone } from "@infisical/cipher/ui/badge";
import { Inline } from "@infisical/cipher/ui/layout";
import { Tabs } from "@infisical/cipher/ui/tabs";
import { useParams } from "@tanstack/react-router";

import {
  countRunChanges,
  INFRA_RUN_KIND_LABELS,
  getInfraRunStatusDisplay,
  InfraRunKind,
  type InfraTone,
  type TInfraRun
} from "@app/hooks/api/infraManager";

import { failed, saved } from "../../access/toast";
import { useV4Adapter } from "../../data/adapters";
import { orgHref, useGo } from "../../links";

export const infraHref = (orgId: string, projectId: string, path = "") =>
  orgHref(orgId, `/projects/infra-management/${projectId}${path}`);

export const stackHref = (orgId: string, projectId: string, stackId: string, path = "") =>
  infraHref(orgId, projectId, `/stacks/${stackId}${path}`);

// The stack named in the URL. `stackId` is null on a page outside a stack, which reads the project itself.
export const useInfraScope = () => {
  const {
    orgId = "",
    projectId = "",
    stackId = null
  } = useParams({ strict: false }) as { orgId?: string; projectId?: string; stackId?: string };
  return { orgId, projectId, stackId };
};

// For pages that only exist under a stack.
export const useInfraStack = () => {
  const { orgId, projectId, stackId } = useInfraScope();
  return { orgId, projectId, stackId: stackId ?? "", stack: { projectId, stackId: stackId ?? "" } };
};

const STACK_TABS = [
  { value: "overview", label: "Overview" },
  { value: "runs", label: "Runs" },
  { value: "state", label: "State" },
  { value: "variables", label: "Variables" },
  { value: "settings", label: "Settings" }
];

// What every page of a stack passes to its PageHeader: which stack it is, and the stack's other pages.
export const useStackHeader = (current: (typeof STACK_TABS)[number]["value"]) => {
  const { orgId, projectId, stackId } = useInfraStack();
  const { stack } = useV4Adapter("infraManager").useInfraProject(projectId, stackId);
  const go = useGo();
  return {
    breadcrumb: [
      { label: "Stacks", link: go.link(infraHref(orgId, projectId, "/stacks")) },
      {
        label: stack?.name ?? "Stack",
        link: go.link(stackHref(orgId, projectId, stackId, "/overview"))
      }
    ],
    tabs: (
      <Tabs
        label="Stack sections"
        value={current}
        onChange={(next) => go(stackHref(orgId, projectId, stackId, `/${next}`))}
        tabs={STACK_TABS.map((tab) => ({ ...tab, content: null }))}
      />
    )
  };
};

export const BADGE_TONE: Record<InfraTone, BadgeTone> = {
  success: "ok",
  info: "info",
  warning: "warn",
  danger: "bad",
  neutral: "soft"
};

export const RunStatusBadge = ({
  run
}: {
  run: Pick<TInfraRun, "status" | "resourceChanges" | "changeCounts">;
}) => {
  const { label, tone } = getInfraRunStatusDisplay(run);
  return (
    <Badge tone={BADGE_TONE[tone]} dot>
      {label}
    </Badge>
  );
};

export const RunKindBadge = ({ run }: { run: Pick<TInfraRun, "kind"> }) =>
  run.kind === InfraRunKind.PlanAndApply ? null : (
    <Badge tone={run.kind === InfraRunKind.Destroy ? "bad" : "outline"}>
      {INFRA_RUN_KIND_LABELS[run.kind]}
    </Badge>
  );

// Resolves to whether the action succeeded, so a dialog can stay open when it did not.
export const attempt = async (action: Promise<unknown>, done: string, failure: string) => {
  try {
    await action;
    saved(done);
    return true;
  } catch (error) {
    failed(failure, error);
    return false;
  }
};

export const ChangeSummary = ({ run }: { run: TInfraRun }) => {
  const { add, change, destroy } = countRunChanges(run);
  return (
    <Inline gap={4}>
      <Badge tone={add ? "ok" : "soft"} mono>{`+${add}`}</Badge>
      <Badge tone={change ? "warn" : "soft"} mono>{`~${change}`}</Badge>
      <Badge tone={destroy ? "bad" : "soft"} mono>{`-${destroy}`}</Badge>
    </Inline>
  );
};
