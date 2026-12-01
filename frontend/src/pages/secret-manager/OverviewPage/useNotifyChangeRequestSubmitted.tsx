import { useCallback } from "react";
import { useQueryClient } from "@tanstack/react-query";

import { createNotification } from "@app/components/notifications";
import { useProject } from "@app/context";
import { fetchApprovalPolicyOfABoard, secretApprovalKeys } from "@app/hooks/api/secretApproval";

export type TNotifyChangeRequestSubmitted = (environments: string[], text: string) => Promise<void>;

export const useNotifyChangeRequestSubmitted = (
  secretPath: string
): TNotifyChangeRequestSubmitted => {
  const queryClient = useQueryClient();
  const { projectId } = useProject();

  return useCallback(
    async (environments, text) => {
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
        .then((policies) =>
          policies.some((policy) => Boolean(policy && policy.autoApproval?.rules.length))
        )
        .catch(() => false);

      if (!hasAutoApproval) {
        createNotification({ type: "info", text });
        return;
      }

      const isSeveral = environments.length > 1;
      createNotification(
        {
          type: "info",
          title: isSeveral
            ? "Change requests can be auto-approved"
            : "Change request can be auto-approved",
          text: `${text}${/[.!?]$/.test(text) ? "" : "."} Check ${
            isSeveral ? "their" : "its"
          } status in Approvals > Change Requests.`
        },
        { duration: 8000 }
      );
    },
    [queryClient, projectId, secretPath]
  );
};
