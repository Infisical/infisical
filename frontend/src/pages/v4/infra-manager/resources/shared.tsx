import { Badge, type BadgeTone } from "@infisical/cipher/ui/badge";
import { Inline } from "@infisical/cipher/ui/layout";

import {
  countChanges,
  INFRA_RUN_KIND_LABELS,
  INFRA_RUN_STATUS_DISPLAY,
  InfraRunKind,
  type InfraTone,
  type TInfraResourceChange,
  type TInfraRun
} from "@app/hooks/api/infraManager";

import { orgHref } from "../../links";

export const infraHref = (orgId: string, projectId: string, path = "") =>
  orgHref(orgId, `/projects/infra-management/${projectId}${path}`);

export const BADGE_TONE: Record<InfraTone, BadgeTone> = {
  success: "ok",
  info: "info",
  warning: "warn",
  danger: "bad",
  neutral: "soft"
};

export const RunStatusBadge = ({ run }: { run: Pick<TInfraRun, "status"> }) => {
  const { label, tone } = INFRA_RUN_STATUS_DISPLAY[run.status];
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

export const ChangeSummary = ({ changes }: { changes: TInfraResourceChange[] }) => {
  const { add, change, destroy } = countChanges(changes);
  return (
    <Inline gap={4}>
      <Badge tone={add ? "ok" : "soft"} mono>{`+${add}`}</Badge>
      <Badge tone={change ? "warn" : "soft"} mono>{`~${change}`}</Badge>
      <Badge tone={destroy ? "bad" : "soft"} mono>{`-${destroy}`}</Badge>
    </Inline>
  );
};
