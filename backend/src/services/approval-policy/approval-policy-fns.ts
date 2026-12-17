import { TActorContext } from "@app/domains/lib/actor-context";
import { ActorType } from "@app/lib/auth/actor-types";
import { BadRequestError } from "@app/lib/errors";

import { ApproverType } from "./approval-policy-enums";
import type { TApprovalActorContext } from "./approval-policy-types";

export type TApproverEntry = { type: ApproverType; id: string };

export enum StepShortfallKind {
  NoApprovers = "no-approvers",
  TooFewApprovers = "too-few-approvers"
}

export type TStepShortfall =
  | { kind: StepShortfallKind.NoApprovers }
  | { kind: StepShortfallKind.TooFewApprovers; requiredApprovals: number; approverCount: number };

export const getStepShortfall = ({
  requiredApprovals,
  approverCount
}: {
  requiredApprovals: number;
  approverCount: number;
}): TStepShortfall | null => {
  if (approverCount === 0) return { kind: StepShortfallKind.NoApprovers };
  if (requiredApprovals > approverCount) {
    return { kind: StepShortfallKind.TooFewApprovers, requiredApprovals, approverCount };
  }
  return null;
};

export const formatApproverCount = (count: number) => `${count} approver${count === 1 ? "" : "s"}`;

export const approverKey = (approver: TApproverEntry) => `${approver.type}:${approver.id}`;

export const assertStepsCanComplete = (steps: { requiredApprovals: number; approvers: TApproverEntry[] }[]) => {
  steps.forEach(({ requiredApprovals, approvers }, index) => {
    // A group's members can change after the policy is saved, so a step with a group isn't counted here. Only
    // certificate revocation and deletion count it again when a request is raised.
    if (approvers.some((approver) => approver.type === ApproverType.Group)) return;

    const shortfall = getStepShortfall({
      requiredApprovals,
      approverCount: new Set(approvers.map(approverKey)).size
    });
    if (shortfall?.kind === StepShortfallKind.NoApprovers) {
      throw new BadRequestError({
        message: `Step ${index + 1} has no approvers. Add at least one approver to the step.`
      });
    }
    if (shortfall?.kind === StepShortfallKind.TooFewApprovers) {
      throw new BadRequestError({
        message: `Step ${index + 1} requires ${shortfall.requiredApprovals} approvals but only has ${formatApproverCount(shortfall.approverCount)}. Add approvers to the step or lower its required approvals.`
      });
    }
  });
};

export const isApprovalRequestExpired = (
  request: { expiresAt?: Date | string | null },
  now: Date = new Date()
): boolean => Boolean(request.expiresAt && new Date(request.expiresAt) < now);

export const toApprovalActorContext = (actor: TActorContext): TApprovalActorContext => ({
  ...actor,
  id: actor.principal.id,
  type: actor.principal.type,
  authMethod: actor.principal.type === ActorType.USER ? actor.principal.authMethod : null,
  orgId: actor.org.id
});
