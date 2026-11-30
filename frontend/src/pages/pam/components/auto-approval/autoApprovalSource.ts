import { useQuery } from "@tanstack/react-query";

import {
  approvalPolicyQuery,
  ApprovalPolicyScope,
  ApprovalPolicyType
} from "@app/hooks/api/approvalPolicies";
import { secretApprovalAutoApprovalQuery } from "@app/hooks/api/secretApproval";

// Policies on the global approval system list what rules can use per scope; secret change policies have their own routes
export type TAutoApprovalSource =
  | {
      kind: "approval-policy";
      policyType: ApprovalPolicyType;
      scope: ApprovalPolicyScope;
      scopeId: string;
    }
  | { kind: "secret-change"; projectId: string };

type TAutoApprovalOptionsParams = {
  connectionId: string;
  subject: string;
  constraint: string;
  search?: string;
  siblings?: Record<string, string[]>;
  selected?: string[];
};

export const getAutoApprovalCatalogQuery = (source: TAutoApprovalSource) =>
  source.kind === "secret-change"
    ? secretApprovalAutoApprovalQuery.catalog(source.projectId)
    : approvalPolicyQuery.autoApprovalCatalog({
        policyType: source.policyType,
        scope: source.scope,
        scopeId: source.scopeId
      });

export const getAutoApprovalOptionsQuery = (
  source: TAutoApprovalSource,
  params: TAutoApprovalOptionsParams
) =>
  source.kind === "secret-change"
    ? secretApprovalAutoApprovalQuery.options({ projectId: source.projectId, ...params })
    : approvalPolicyQuery.autoApprovalOptions({
        policyType: source.policyType,
        scope: source.scope,
        scopeId: source.scopeId,
        ...params
      });

export const getAutoApprovalQueryKey = (source: TAutoApprovalSource) =>
  source.kind === "secret-change"
    ? secretApprovalAutoApprovalQuery.allKey()
    : approvalPolicyQuery.allKey();

export const useAutoApprovalCatalog = (source: TAutoApprovalSource, enabled = true) =>
  useQuery({ ...getAutoApprovalCatalogQuery(source), enabled });
