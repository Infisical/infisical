import type { TAutoApprovalCatalog, TAutoApprovalOption } from "@app/hooks/api/approvalPolicies";
import type {
  TGetAutoApprovalCatalogDTO,
  TListAutoApprovalOptionsDTO
} from "@app/hooks/api/approvalPolicies/types";
import type {
  useGetPamApprovalConfig,
  useGetPamSlackApproverMatches,
  useListPamAccessRequests,
  useSetPamApprovalConfig
} from "@app/hooks/api/pam";
import type { fetchSlackReinstallUrl } from "@app/hooks/api/workflowIntegrations/queries";

import type { MutationOf, QueryOf } from "../../access/contract";
import type { V4QueryResult } from "../../contract";

export type PamAccessApprovalsAdapter = {
  useApprovalConfig: QueryOf<typeof useGetPamApprovalConfig>;
  useSetApprovalConfig: MutationOf<typeof useSetPamApprovalConfig>;
  useFolderAccessRequests: QueryOf<typeof useListPamAccessRequests>;
  useSlackApproverMatches: QueryOf<typeof useGetPamSlackApproverMatches>;
  fetchSlackReinstallUrl: typeof fetchSlackReinstallUrl;
  useAutoApprovalCatalog: (
    params: TGetAutoApprovalCatalogDTO
  ) => V4QueryResult<TAutoApprovalCatalog> & {
    refetch: () => Promise<TAutoApprovalCatalog | undefined>;
  };
  useAutoApprovalOptions: (
    params: TListAutoApprovalOptionsDTO,
    enabled: boolean
  ) => V4QueryResult<TAutoApprovalOption[]>;
  usePendingApprovalCount: (enabled: boolean) => V4QueryResult<number>;
};
