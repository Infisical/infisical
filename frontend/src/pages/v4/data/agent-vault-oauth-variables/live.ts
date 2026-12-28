import { useMutation, useQueryClient } from "@tanstack/react-query";

import { apiRequest } from "@app/config/request";
import { agentVaultKeys } from "@app/hooks/api/agentVault/queries";
import type {
  TAgentVaultOauthVariableSignInStart,
  TStartAgentVaultOauthVariableSignInDTO
} from "@app/hooks/api/agentVault/types";

import { useOrgId } from "../agent-vault-resources/live";
import type { AgentVaultOauthVariablesAdapter } from "./contract";

export const agentVaultOauthVariablesLive: AgentVaultOauthVariablesAdapter = {
  useStartSignIn: () =>
    useMutation({
      mutationFn: async ({ variableId, ...params }: TStartAgentVaultOauthVariableSignInDTO) => {
        const { data } = await apiRequest.post<TAgentVaultOauthVariableSignInStart>(
          `/api/v1/agent-vault/variables/${variableId}/authorizations`,
          params
        );
        return data;
      }
    }),
  useRefreshVariables: (projectId) => {
    const orgId = useOrgId();
    const queryClient = useQueryClient();
    return () => {
      queryClient.invalidateQueries({ queryKey: agentVaultKeys.variables(orgId, projectId) });
      queryClient.invalidateQueries({ queryKey: agentVaultKeys.services(orgId, projectId) });
    };
  }
};
