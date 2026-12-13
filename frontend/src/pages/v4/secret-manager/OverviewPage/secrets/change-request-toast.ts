import { toast } from "../../../access/toast";
import { useV4Adapter } from "../../../data/adapters";
import { orgHref, useGo } from "../../../links";
import { TabSection } from "../../SecretApprovalsPage/tabs";

type HeldScope = { environment: string; path: string; requestId?: string };

const HELD_DESCRIPTION = "An approval policy covers this folder, so changes wait for review.";

export const useChangeRequestToast = (orgId: string, projectId: string) => {
  const hasAutoApproval = useV4Adapter("approvalPolicies").useFetchFolderHasAutoApproval();
  const go = useGo();

  return async (held: HeldScope[], title: string) => {
    const scopes = [
      ...new Map(held.map((scope) => [`${scope.environment}:${scope.path}`, scope])).values()
    ];
    const canAutoApprove = await Promise.all(
      scopes.map(({ environment, path }) =>
        hasAutoApproval({ projectId, environment, secretPath: path })
      )
    )
      .then((results) => results.some(Boolean))
      .catch(() => false);
    if (!canAutoApprove) {
      toast({ title, description: HELD_DESCRIPTION });
      return;
    }
    const requestIds = [...new Set(held.flatMap(({ requestId }) => requestId ?? []))];
    const requestId = requestIds.length === 1 ? requestIds[0] : "";
    const search = new URLSearchParams({
      selectedTab: TabSection.SecretApprovalRequests,
      ...(requestId ? { requestId, focus: "auto-approval" } : {})
    });
    toast({
      title,
      description: "An auto-approval rule may approve it, so you can skip the review.",
      action: {
        label: requestId ? "View change request" : "View change requests",
        onClick: () =>
          go(orgHref(orgId, `/projects/secret-management/${projectId}/approval?${search}`))
      }
    });
  };
};
