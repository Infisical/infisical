import { AgentVaultOauthStatus, AgentVaultVariableType } from "@app/hooks/api/agentVault/enums";
import type { TStartAgentVaultOauthVariableSignInDTO } from "@app/hooks/api/agentVault/types";

import { agentVaultDemoStore, updateDemoProject } from "../agent-vault-demo-store";
import { demoAuthorization, withVariableCredentials } from "../agent-vault-resources/demo";
import { fixtureMutation } from "../fixture-store";
import type { AgentVaultOauthVariablesAdapter } from "./contract";

const connect = (variableId: string): string[] => {
  const entry = Object.entries(agentVaultDemoStore.get().projects).find(([, project]) =>
    project.variables.some((variable) => variable.id === variableId)
  );
  if (!entry) throw new Error("Variable not found");
  const scopes =
    entry[1].variables.find((variable) => variable.id === variableId)?.oauth?.scopes ?? [];
  const now = new Date().toISOString();
  updateDemoProject(entry[0], (project) => {
    const variables = project.variables.map((variable) =>
      variable.id === variableId && variable.type === AgentVaultVariableType.OAuth && variable.oauth
        ? {
            ...variable,
            updatedAt: now,
            oauth: {
              ...variable.oauth,
              status: AgentVaultOauthStatus.Connected,
              connection: {
                issuer: variable.oauth.issuer ?? variable.oauth.serverUrl ?? "",
                grantedScopes: variable.oauth.scopes,
                requiredScopes: variable.oauth.scopes,
                expiresAt: new Date(Date.now() + 14 * 86_400_000).toISOString(),
                authorizedAt: now,
                lastError: null
              }
            }
          }
        : variable
    );
    const connected = variables.find((variable) => variable.id === variableId);
    const next = { ...project, variables };
    return connected ? withVariableCredentials(next, connected) : next;
  });
  return scopes;
};

export const agentVaultOauthVariablesDemo: AgentVaultOauthVariablesAdapter = {
  useStartSignIn: fixtureMutation(({ variableId }: TStartAgentVaultOauthVariableSignInDTO) => {
    const id = crypto.randomUUID();
    demoAuthorization(id, connect(variableId));
    return {
      authorization: {
        id,
        authorizeUrl: "about:blank",
        expiresAt: new Date(Date.now() + 600_000).toISOString()
      },
      registrationRequired: false,
      manualSetupRequired: false,
      prefill: null,
      redirectUri: `${window.location.origin}/agent-vault/oauth/callback`
    };
  }),
  useRefreshVariables: () => () => undefined
};
