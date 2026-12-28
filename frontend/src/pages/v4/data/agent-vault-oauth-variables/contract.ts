import type {
  TAgentVaultOauthVariableSignInStart,
  TStartAgentVaultOauthVariableSignInDTO
} from "@app/hooks/api/agentVault/types";

import type { V4Mutation } from "../contract";

export type AgentVaultOauthVariablesAdapter = {
  useStartSignIn: V4Mutation<
    TStartAgentVaultOauthVariableSignInDTO,
    TAgentVaultOauthVariableSignInStart
  >;
  useRefreshVariables: (projectId: string) => () => void;
};
