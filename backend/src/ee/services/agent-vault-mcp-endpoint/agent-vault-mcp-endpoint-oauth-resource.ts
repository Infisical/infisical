import { TMembershipDALFactory } from "@app/services/membership/membership-dal";
import { TOauthResourceProvider } from "@app/services/oauth-client/oauth-resource-provider-types";

import { TAgentVaultProxyDALFactory } from "../agent-vault-proxy/agent-vault-proxy-dal";
import { TAgentVaultSessionDALFactory } from "../agent-vault-session/agent-vault-session-dal";
import { isEndedOauthSession } from "../agent-vault-session/agent-vault-session-fns";
import { fromMcpResource } from "./agent-vault-mcp-endpoint-fns";

export const AGENT_VAULT_MCP_CONSENT_PATH = "/agent-vault/mcp/authorize";

type TAgentVaultMcpEndpointOauthResourceDep = {
  agentVaultSessionDAL: Pick<TAgentVaultSessionDALFactory, "findByOauthTokenSessionId">;
  agentVaultProxyDAL: Pick<TAgentVaultProxyDALFactory, "findByMcpPublicUrlInOrgs">;
  membershipDAL: Pick<TMembershipDALFactory, "transaction" | "isUserProjectMember">;
};

// Agent Vault's side of a proxy's MCP endpoint in core's OAuth server. Core sends the browser to the consent page and
// asks checkRefresh before every refresh; a refusal deletes the sign-in, which ends the MCP session through its link.
export const agentVaultMcpEndpointOauthResourceFactory = ({
  agentVaultSessionDAL,
  agentVaultProxyDAL,
  membershipDAL
}: TAgentVaultMcpEndpointOauthResourceDep): TOauthResourceProvider => ({
  consentPath: AGENT_VAULT_MCP_CONSENT_PATH,
  // Reads the primary, since a refusal ends the sign-in for good and a replica may trail a change that allows it. A
  // database error throws, which fails only this refresh. The endpoint being off is no reason to refuse: it keeps
  // sessions, and apps resume once it is back on.
  checkRefresh: async ({ resourceUrl, orgId, userId, tokenSessionId }) => {
    const session = await agentVaultSessionDAL.findByOauthTokenSessionId(tokenSessionId, { onPrimary: true });
    if (!session || session.revokedAt || isEndedOauthSession(session) || session.userId !== userId) {
      return { refused: true, reason: "This app was disconnected from Agent Vault. Connect it again." };
    }

    // A removed member's app would otherwise keep refreshing into refusals at the proxy, and work again with no new
    // approval if they were ever added back.
    const isMember = await membershipDAL.transaction((tx) =>
      membershipDAL.isUserProjectMember({ projectId: session.projectId, userId }, tx)
    );
    if (!isMember) {
      return {
        refused: true,
        reason: "You're no longer a member of this Agent Vault project, so this app was disconnected."
      };
    }

    // The URL is looked up in the token's org only. It must still name a proxy in the session's own project: a token
    // is bound to a URL, not to a proxy, so a URL moved to a proxy in another project mustn't carry the session there.
    const publicUrl = fromMcpResource(resourceUrl);
    const matches = publicUrl
      ? await agentVaultProxyDAL.findByMcpPublicUrlInOrgs({ orgIds: [orgId], mcpPublicUrl: publicUrl, onPrimary: true })
      : [];
    if (matches.length !== 1 || matches[0].projectId !== session.projectId) {
      return {
        refused: true,
        reason: "The MCP URL this app connected to no longer belongs to this Agent Vault project. Connect it again."
      };
    }

    return { refused: false };
  }
});
