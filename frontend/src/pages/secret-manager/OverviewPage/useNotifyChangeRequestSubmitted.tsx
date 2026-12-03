import { useCallback } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";

import { createNotification, dismissNotification } from "@app/components/notifications";
import { Button } from "@app/components/v3";
import { ROUTE_PATHS } from "@app/const/routes";
import { useOrganization, useProject } from "@app/context";
import { fetchApprovalPolicyOfABoard, secretApprovalKeys } from "@app/hooks/api/secretApproval";

export type TNotifyChangeRequestSubmitted = (
  environments: string[],
  text: string,
  requestIds?: (string | undefined)[]
) => Promise<void>;

export const getChangeRequestId = (result: object): string | undefined => {
  if (!("approval" in result)) return undefined;
  const { approval } = result as { approval?: { id?: string } | null };
  return approval?.id;
};

export const useNotifyChangeRequestSubmitted = (
  secretPath: string
): TNotifyChangeRequestSubmitted => {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { currentOrg } = useOrganization();
  const { projectId } = useProject();

  return useCallback(
    async (environments, text, requestIds = []) => {
      if (!environments.length) return;

      const hasAutoApproval = await Promise.all(
        [...new Set(environments)].map((environment) =>
          queryClient.fetchQuery({
            queryKey: secretApprovalKeys.getApprovalPolicyOfABoard(
              projectId,
              environment,
              secretPath
            ),
            queryFn: () => fetchApprovalPolicyOfABoard(projectId, environment, secretPath)
          })
        )
      )
        .then((policies) => policies.some((policy) => Boolean(policy && policy.hasAutoApproval)))
        .catch(() => false);

      if (!hasAutoApproval) {
        createNotification({ type: "info", text });
        return;
      }

      const isSeveral = environments.length > 1;
      const uniqueRequestIds = [...new Set(requestIds.filter(Boolean) as string[])];
      const requestId = uniqueRequestIds.length === 1 ? uniqueRequestIds[0] : "";
      const notificationId = createNotification(
        {
          type: "info",
          title: isSeveral
            ? "Change requests can be auto-approved"
            : "Change request can be auto-approved",
          text,
          callToAction: (
            <Button
              size="xs"
              variant="outline"
              onClick={() => {
                dismissNotification(notificationId);
                navigate({
                  to: ROUTE_PATHS.SecretManager.ApprovalPage.path,
                  params: { orgId: currentOrg.id, projectId },
                  search: {
                    selectedTab: "approval-requests",
                    requestId,
                    focus: requestId ? "auto-approval" : undefined
                  }
                });
              }}
            >
              {requestId ? "View Change Request" : "View Change Requests"}
            </Button>
          )
        },
        { duration: 8000 }
      );
    },
    [queryClient, navigate, currentOrg.id, projectId, secretPath]
  );
};
