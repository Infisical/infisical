import { TAccessBundlePermissionService } from "@app/domains/agent-vault/agent-vault/ce/module";
import type { TActorContext } from "@app/domains/lib/actor-context";
import {
  ProjectPermissionActions,
  ProjectPermissionAgentVaultSessionActions,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";
import { PgSqlLock, TKeyStoreFactory } from "@app/keystore/keystore";
import { BadRequestError } from "@app/lib/errors";

import { markManagedMcpSessionsRevoked } from "../agent-vault-managed-mcp-gateway/agent-vault-managed-mcp-revocation";
import { TAgentVaultProxyDALFactory } from "../agent-vault-proxy/agent-vault-proxy-dal";
import { TAgentVaultSessionDALFactory } from "../agent-vault-session/agent-vault-session-dal";
import { TAgentVaultAllowedAppConfigDALFactory } from "./agent-vault-allowed-app-config-dal";
import {
  applyPatch,
  changedSwitches,
  createConfig,
  isAppAllowed,
  resolveAllowedApps,
  TAllowedAppsPatch,
  toAllowedAppsConfig
} from "./agent-vault-allowed-apps-fns";

type TAgentVaultAllowedAppsServiceFactoryDep = {
  agentVaultAllowedAppConfigDAL: Pick<
    TAgentVaultAllowedAppConfigDALFactory,
    "transaction" | "findByProjectId" | "upsert"
  >;
  agentVaultProxyDAL: Pick<TAgentVaultProxyDALFactory, "lockMcpGatewaysInProjectForShare">;
  agentVaultSessionDAL: Pick<TAgentVaultSessionDALFactory, "findActiveAppClientIds" | "revokeActiveByOauthClientIds">;
  accessBundlePermissionService: Pick<TAccessBundlePermissionService, "getAgentVaultPermission">;
  keyStore: Pick<TKeyStoreFactory, "setItemWithExpiry">;
};

type TAllowedAppsScoped = { projectId: string; ctx: TActorContext };

export type TAgentVaultAllowedAppsServiceFactory = ReturnType<typeof agentVaultAllowedAppsServiceFactory>;

export const agentVaultAllowedAppsServiceFactory = ({
  agentVaultAllowedAppConfigDAL,
  agentVaultProxyDAL,
  agentVaultSessionDAL,
  accessBundlePermissionService,
  keyStore
}: TAgentVaultAllowedAppsServiceFactoryDep) => {
  const getAllowedApps = async ({ projectId, ctx }: TAllowedAppsScoped) => {
    const { permission } = await accessBundlePermissionService.getAgentVaultPermission({ actor: ctx, projectId });
    permission.assert({ action: ProjectPermissionActions.Read, subject: ProjectPermissionSub.Settings });

    return resolveAllowedApps(toAllowedAppsConfig(await agentVaultAllowedAppConfigDAL.findByProjectId(projectId)));
  };

  // Turning an app off revokes its connections in the same transaction. Only the rows are revoked: resolve refuses them
  // at once, and each app's next refresh is refused (checkRefresh), which deletes its sign-in.
  const updateAllowedApps = async ({ projectId, ctx, ...patch }: TAllowedAppsScoped & TAllowedAppsPatch) => {
    const { permission } = await accessBundlePermissionService.getAgentVaultPermission({ actor: ctx, projectId });
    permission.assert({ action: ProjectPermissionActions.Edit, subject: ProjectPermissionSub.Settings });
    permission.assert({
      action: ProjectPermissionAgentVaultSessionActions.RevokeAny,
      subject: ProjectPermissionSub.AgentVaultSessions
    });
    // Apps sign in only in the parent organization, like MCP gateways, so there is nothing to allow here.
    if (ctx.org.rootOrgId !== ctx.org.id) {
      throw new BadRequestError({
        message:
          "Apps connect only to projects in the parent organization, so allowed apps can't be set in a sub-organization's project."
      });
    }

    const saved = await agentVaultAllowedAppConfigDAL.transaction(async (tx) => {
      // Waits for sign-ins being recorded (they hold it shared), and makes any that start now check the new config.
      // eslint-disable-next-line @typescript-eslint/no-unsafe-call
      await tx.raw("SELECT pg_advisory_xact_lock(?)", [PgSqlLock.AgentVaultAllowedApps(projectId)]);
      await agentVaultProxyDAL.lockMcpGatewaysInProjectForShare(projectId, tx);

      const current = toAllowedAppsConfig(await agentVaultAllowedAppConfigDAL.findByProjectId(projectId, { tx }));
      const next = current ? applyPatch(current, patch) : createConfig(patch);
      await agentVaultAllowedAppConfigDAL.upsert(
        [{ projectId, apps: next.apps, allowOtherApps: next.allowOtherApps }],
        "projectId",
        tx
      );

      // Every blocked app, not only the ones this save turned off, so a sign-in a pod on the previous release let
      // through is revoked too.
      const blocked = (await agentVaultSessionDAL.findActiveAppClientIds(projectId, tx)).filter(
        (clientId) => !isAppAllowed(next, clientId)
      );
      const revokedSessionIds = await agentVaultSessionDAL.revokeActiveByOauthClientIds(
        { projectId, oauthClientIds: blocked },
        new Date(),
        tx
      );
      return { next, changes: changedSwitches(current, patch), revokedSessionIds };
    });
    await markManagedMcpSessionsRevoked(keyStore, saved.revokedSessionIds);

    return {
      allowedApps: resolveAllowedApps(saved.next),
      changes: saved.changes,
      disconnectedAppSessionCount: saved.revokedSessionIds.length
    };
  };

  return { getAllowedApps, updateAllowedApps };
};
