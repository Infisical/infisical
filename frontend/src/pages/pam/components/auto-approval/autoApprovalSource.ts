import { useQuery } from "@tanstack/react-query";

import {
  approvalPolicyQuery,
  ApprovalPolicyScope,
  ApprovalPolicyType
} from "@app/hooks/api/approvalPolicies";

export type TAutoApprovalSource = {
  policyType: ApprovalPolicyType;
  scope: ApprovalPolicyScope;
  scopeId: string;
};

type TAutoApprovalOptionsParams = {
  connectionId: string;
  subject: string;
  constraint: string;
  search?: string;
  siblings?: Record<string, string[]>;
  selected?: string[];
};

export const getAutoApprovalCatalogQuery = (source: TAutoApprovalSource) =>
  approvalPolicyQuery.autoApprovalCatalog(source);

export const getAutoApprovalOptionsQuery = (
  source: TAutoApprovalSource,
  params: TAutoApprovalOptionsParams
) => approvalPolicyQuery.autoApprovalOptions({ ...source, ...params });

export const useAutoApprovalCatalog = (source: TAutoApprovalSource, enabled = true) =>
  useQuery({ ...getAutoApprovalCatalogQuery(source), enabled });
