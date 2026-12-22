import type { TMembershipService } from "@app/domains/platform/access-control/ce/module";

import { AlertPrincipalType, PROJECT_WIDE_PRINCIPAL_TYPES } from "../../models/enums";
import { TChannelRecipientInput } from "../alert-channels/service";
import { TRecipientInScope } from "../dependencies";

type TPrincipalIds = { userIds: Set<string>; groupIds: Set<string> };

type TReach = Awaited<ReturnType<TMembershipService["findPrincipalsInScopes"]>>[number];

type TScopedRecipient = Pick<TRecipientInScope, "orgId" | "projectId" | "principalType" | "principalId">;

export const NO_PRINCIPALS: TPrincipalIds = { userIds: new Set(), groupIds: new Set() };

export const idsOfType = (
  recipients: { principalType: string; principalId: string }[],
  principalType: AlertPrincipalType
) => [...new Set(recipients.filter((r) => r.principalType === principalType).map((r) => r.principalId))];

// Email addresses are dropped, and project-wide recipients are kept only for the scope's own project.
export const keepInScope = (
  scope: { projectId?: string | null },
  recipients: TChannelRecipientInput[],
  inScope: TPrincipalIds
): TChannelRecipientInput[] =>
  recipients.filter((r) => {
    if (r.principalType === AlertPrincipalType.User) return inScope.userIds.has(r.principalId);
    if (r.principalType === AlertPrincipalType.Group) return inScope.groupIds.has(r.principalId);
    if (PROJECT_WIDE_PRINCIPAL_TYPES.includes(r.principalType)) {
      return Boolean(scope.projectId) && r.principalId === scope.projectId;
    }
    return false;
  });

// One scope per distinct channel org and project, holding only the principals with rows there, so the reach check
// is a fixed number of queries.
export const reachScopesOf = (rows: TScopedRecipient[]) => {
  const indexByKey = new Map<string, number>();
  const grouped: { orgId: string; projectId: string | null; userIds: Set<string>; groupIds: Set<string> }[] = [];
  const keyOf = (row: TScopedRecipient) => `${row.orgId}:${row.projectId ?? ""}`;
  rows.forEach((row) => {
    const key = keyOf(row);
    let index = indexByKey.get(key);
    if (index === undefined) {
      index = grouped.length;
      indexByKey.set(key, index);
      grouped.push({ orgId: row.orgId, projectId: row.projectId, userIds: new Set(), groupIds: new Set() });
    }
    (row.principalType === AlertPrincipalType.Group ? grouped[index].groupIds : grouped[index].userIds).add(
      row.principalId
    );
  });
  const scopes = grouped.map((scope) => ({ ...scope, userIds: [...scope.userIds], groupIds: [...scope.groupIds] }));
  const stillReaches = (reach: TReach[], row: TScopedRecipient) => {
    const found = reach[indexByKey.get(keyOf(row)) as number];
    if (!found) return false;
    return row.principalType === AlertPrincipalType.Group
      ? found.groupIds.has(row.principalId)
      : found.userIds.has(row.principalId);
  };
  return { scopes, stillReaches };
};
