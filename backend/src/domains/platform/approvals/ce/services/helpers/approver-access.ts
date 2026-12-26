import { TReadOptions } from "@app/domains/lib/data-access";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import { TTransaction } from "@app/domains/lib/transactions";

import { ApprovalRequest } from "../../models/approval-request";
import { ApproverIdentity } from "../../models/approver-identity";
import { ApproverType } from "../../models/enums";
import { TApprovalApprover, TApprovalPolicyStore, TApprovalScopeTarget, TApprovalType } from "../dependencies";

type TReviewerCheck = {
  type: TApprovalType;
  target: TApprovalScopeTarget;
  reviewer: { id: string; userGroupIds: Set<string> };
  // The approver entries the request was raised with. Those that don't name the reviewer are ignored.
  approvers: TApprovalApprover[];
  policyStore: Pick<TApprovalPolicyStore, "listByScope">;
  // Set under the request's lock, along with that transaction's policyStore.
  tx?: TTransaction;
  policyReadOptions?: TReadOptions;
};

enum AccessLoss {
  PolicyGone = "policy-gone",
  LeftPolicy = "left-policy",
  NoLiveEntry = "no-live-entry"
}

const entriesNaming = (approvers: TApprovalApprover[], { id, userGroupIds }: TReviewerCheck["reviewer"]) => {
  const identity = ApproverIdentity.of(id, userGroupIds);
  return approvers.filter((approver) => identity.isNamedIn([approver]));
};

const findAccessLoss = async ({
  type,
  target,
  reviewer,
  approvers,
  policyStore,
  tx,
  policyReadOptions
}: TReviewerCheck): Promise<AccessLoss | null> => {
  if (type.approvers.requireCurrentPolicy) {
    const [current] = await policyStore.listByScope(
      { type: type.type, projectId: target.projectId, scopeType: target.scopeType, scopeId: target.scopeId },
      policyReadOptions
    );
    if (!current) return AccessLoss.PolicyGone;
    if (entriesNaming(current.allApprovers(), reviewer).length === 0) return AccessLoss.LeftPolicy;
  }

  const naming = entriesNaming(approvers, reviewer);
  const active = naming.length ? await type.approvers.filterActiveApprovers({ ...target, approvers: naming, tx }) : [];
  return active.length > 0 ? null : AccessLoss.NoLiveEntry;
};

export const isActiveReviewer = async (check: TReviewerCheck): Promise<boolean> =>
  (await findAccessLoss(check)) === null;

export const assertActiveReviewer = async (check: TReviewerCheck): Promise<void> => {
  const loss = await findAccessLoss(check);
  if (loss === null) return;

  const { refusals } = check.type.approvers;
  const { noAccess, groupLostAccess, policyGone } = typeof refusals === "function" ? refusals(check.target) : refusals;
  if (loss === AccessLoss.PolicyGone) throw new PermissionDeniedError({ message: policyGone ?? noAccess });

  if (loss === AccessLoss.NoLiveEntry && groupLostAccess) {
    const own = await check.type.approvers.filterActiveApprovers({
      ...check.target,
      approvers: [{ type: ApproverType.User, id: check.reviewer.id }],
      tx: check.tx
    });
    if (own.length > 0) throw new PermissionDeniedError({ message: groupLostAccess });
  }
  throw new PermissionDeniedError({ message: noAccess });
};

// The requests the reviewer can still act on. A list spans scopes, and access is the same for every request of one
// that names the reviewer through the same entries, so each such set is asked about once.
export const keepReviewable = async ({
  requests,
  approversOf,
  reviewer,
  ...check
}: Pick<TReviewerCheck, "type" | "reviewer" | "policyStore"> & {
  requests: ApprovalRequest[];
  approversOf: (request: ApprovalRequest) => TApprovalApprover[];
}): Promise<ApprovalRequest[]> => {
  const groups = new Map<string, { approvers: TApprovalApprover[]; requests: ApprovalRequest[] }>();
  for (const request of requests) {
    const approvers = entriesNaming(approversOf(request), reviewer);
    const entryKeys = [...new Set(approvers.map(({ type, id }) => `${type}:${id}`))].sort();
    const key = [request.scopeType, request.scopeId, ...entryKeys].join("|");
    const group = groups.get(key);
    if (group) group.requests.push(request);
    else groups.set(key, { approvers, requests: [request] });
  }

  const kept: ApprovalRequest[] = [];
  for (const group of groups.values()) {
    const target = group.requests[0].scopeTarget;
    // eslint-disable-next-line no-await-in-loop
    if (await isActiveReviewer({ ...check, reviewer, target, approvers: group.approvers }))
      kept.push(...group.requests);
  }
  return kept;
};
