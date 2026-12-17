import { TOauthResourceProvider } from "@app/domains/platform/oauth-server/ce/module";
import { TMembershipDALFactory } from "@app/services/membership/membership-dal";

import { TAgentVaultAllowedAppConfigDALFactory } from "../agent-vault-allowed-apps/agent-vault-allowed-app-config-dal";
import {
  appNoLongerAllowedMessage,
  isAppAllowed,
  toAllowedAppsConfig
} from "../agent-vault-allowed-apps/agent-vault-allowed-apps-fns";
import { TAgentVaultProxyDALFactory } from "../agent-vault-proxy/agent-vault-proxy-dal";
import { TAgentVaultSessionDALFactory } from "../agent-vault-session/agent-vault-session-dal";
import { isEndedOauthSession } from "../agent-vault-session/agent-vault-session-fns";
import { fromMcpResource } from "./agent-vault-mcp-endpoint-fns";

type TAgentVaultMcpEndpointOauthResourceDep = {
  agentVaultSessionDAL: Pick<TAgentVaultSessionDALFactory, "findByOauthTokenSessionId">;
  agentVaultProxyDAL: Pick<TAgentVaultProxyDALFactory, "findLiveMcpGatewayById">;
  agentVaultAllowedAppConfigDAL: Pick<TAgentVaultAllowedAppConfigDALFactory, "findByProjectId">;
  membershipDAL: Pick<TMembershipDALFactory, "transaction" | "isUserProjectMember">;
};

// Agent Vault's side of an MCP gateway in the OAuth Server, which asks checkRefresh before every refresh; a
// refusal deletes the sign-in, which ends the MCP session through its link.
export const agentVaultMcpEndpointOauthResourceFactory = ({
  agentVaultSessionDAL,
  agentVaultProxyDAL,
  agentVaultAllowedAppConfigDAL,
  membershipDAL
}: TAgentVaultMcpEndpointOauthResourceDep): TOauthResourceProvider => ({
  // Reads the primary, since a refusal ends the sign-in for good and a replica may trail a change that allows it. A
  // database error throws, which fails only this refresh. A revoked gateway token is no reason to refuse: the gateway
  // keeps its sessions, and apps resume once it is back.
  checkRefresh: async ({ resourceUrl, orgId, userId, tokenSessionId }) => {
    const session = await agentVaultSessionDAL.findByOauthTokenSessionId(tokenSessionId, { onPrimary: true });
    if (!session || session.revokedAt || isEndedOauthSession(session) || session.userId !== userId) {
      return { refused: true, reason: "This app was disconnected from Agent Vault. Connect it again." };
    }

    // Saving allowed apps revokes a blocked app's sessions, so this only catches one that slipped past the save.
    const oauthClientId = session.oauthClientId ?? "";
    const allowedApps = toAllowedAppsConfig(
      await agentVaultAllowedAppConfigDAL.findByProjectId(session.projectId, { onPrimary: true })
    );
    if (!isAppAllowed(allowedApps, oauthClientId)) {
      return { refused: true, reason: appNoLongerAllowedMessage(oauthClientId) };
    }

    // A removed member's app would otherwise keep refreshing into refusals at the gateway, and work again with no new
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

    // A sign-in is bound to the MCP gateway it was made through and the URL it was made at. Deleting the gateway
    // leaves no gateway id, and changing its URL revokes the session, so this refuses a session that slipped past
    // either, and one created before sessions recorded their gateway.
    const publicUrl = fromMcpResource(resourceUrl);
    const gateway =
      session.mcpGatewayId && publicUrl
        ? await agentVaultProxyDAL.findLiveMcpGatewayById({ id: session.mcpGatewayId, onPrimary: true })
        : undefined;
    if (
      !gateway ||
      gateway.orgId !== orgId ||
      gateway.projectId !== session.projectId ||
      gateway.publicUrl !== publicUrl
    ) {
      return {
        refused: true,
        reason: "This app's MCP gateway was deleted or moved to another URL. Connect it again."
      };
    }

    return { refused: false };
  }
});
