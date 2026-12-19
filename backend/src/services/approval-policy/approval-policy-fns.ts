import { TActorContext } from "@app/domains/lib/actor-context";
import { ApproverType } from "@app/domains/platform/approvals/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";

import type { TApprovalActorContext } from "./approval-policy-types";

export type TApproverEntry = { type: ApproverType; id: string };

export const toPolicyApprovers = (userIds: string[], groupIds: string[]): TApproverEntry[] => [
  ...userIds.map((id) => ({ type: ApproverType.User, id })),
  ...groupIds.map((id) => ({ type: ApproverType.Group, id }))
];

export const approverKey = (approver: TApproverEntry) => `${approver.type}:${approver.id}`;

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
