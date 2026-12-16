import { Knex } from "knex";

import { ProjectType, TAgentVaultProxies } from "@app/db/schemas";
import { sealKnexTransaction } from "@app/domains/lib/transactions";
import {
  ProjectPermissionAgentVaultProxyActions,
  ProjectPermissionSub,
  TProjectPermissionService
} from "@app/domains/platform/projects/ce/module";
import {
  ResourceAuthMethodType,
  ResourceType,
  TResourceAuthMethodService,
  TResourceTokenService
} from "@app/domains/platform/resource-auth/ce/module";
import { PgSqlLock } from "@app/keystore/keystore";
import { canonicalizeOauthResourceUrl } from "@app/lib/auth/oauth";
import { getConfig } from "@app/lib/config/env";
import { BadRequestError, ConflictError, InternalServerError, NotFoundError } from "@app/lib/errors";

import {
  getAgentVaultMcpIssuer,
  parseMcpPublicUrl,
  toMcpResource
} from "../agent-vault-mcp-endpoint/agent-vault-mcp-endpoint-fns";
import { TAgentVaultProxyDALFactory } from "../agent-vault-proxy/agent-vault-proxy-dal";
import {
  AGENT_VAULT_MAX_PROXIES_PER_PROJECT,
  isProxyHealthy,
  proxyNameTakenMessage
} from "../agent-vault-proxy/agent-vault-proxy-fns";
import { TAgentVaultProxyScoped } from "../agent-vault-proxy/agent-vault-proxy-types";
import { TAgentVaultSessionDALFactory } from "../agent-vault-session/agent-vault-session-dal";
import { isUniqueViolation } from "../agent-vault/agent-vault-db-error-fns";
import { AgentVaultProxyType } from "../agent-vault/agent-vault-enums";
import {
  TCreateMcpGatewayDTO,
  TListMcpGatewaysDTO,
  TMcpGatewayByIdDTO,
  TUpdateMcpGatewayDTO
} from "./agent-vault-mcp-gateway-types";

type TAgentVaultMcpGatewayServiceFactoryDep = {
  agentVaultProxyDAL: Pick<
    TAgentVaultProxyDALFactory,
    | "transaction"
    | "create"
    | "updateById"
    | "deleteById"
    | "findOne"
    | "findByIdWithOrg"
    | "findByIdInProject"
    | "findForList"
    | "countByProjectId"
    | "findMcpGatewaysByPublicUrlInOrgs"
    | "findMcpGatewayForUpdate"
  >;
  agentVaultSessionDAL: Pick<TAgentVaultSessionDALFactory, "revokeActiveByMcpGatewayId">;
  projectPermissionService: Pick<TProjectPermissionService, "getProjectPermission">;
  resourceAuthMethodService: Pick<TResourceAuthMethodService, "findMethod" | "within">;
  resourceTokenService: Pick<TResourceTokenService, "issueAccessToken">;
};

export type TAgentVaultMcpGatewayServiceFactory = ReturnType<typeof agentVaultMcpGatewayServiceFactory>;

// An MCP gateway is a row of agent_vault_proxies with type 'mcp-gateway': it shares the proxies' token, heartbeat and
// permission, has no certificate authority or traffic policy, and always has a public URL.
export const agentVaultMcpGatewayServiceFactory = ({
  agentVaultProxyDAL,
  agentVaultSessionDAL,
  projectPermissionService,
  resourceAuthMethodService,
  resourceTokenService
}: TAgentVaultMcpGatewayServiceFactoryDep) => {
  const toMemberView = (gateway: TAgentVaultProxies) => ({
    id: gateway.id,
    name: gateway.name,
    mcpUrl: toMcpResource(gateway.publicUrl as string),
    heartbeat: gateway.heartbeat ?? null,
    isHealthy: isProxyHealthy(gateway)
  });

  const toAdminView = (gateway: TAgentVaultProxies) => ({
    ...toMemberView(gateway),
    projectId: gateway.projectId,
    description: gateway.description ?? null,
    publicUrl: gateway.publicUrl as string,
    pollInterval: gateway.pollInterval,
    createdAt: gateway.createdAt,
    updatedAt: gateway.updatedAt
  });

  const $authorize = async (
    { projectId, ctx }: TAgentVaultProxyScoped,
    action: ProjectPermissionAgentVaultProxyActions
  ) => {
    const permission = await projectPermissionService.getProjectPermission({
      actor: ctx,
      projectId,
      type: ProjectType.AgentVault
    });
    permission.assert({ action, subject: ProjectPermissionSub.AgentVaultProxies });
    return { permission };
  };

  const $notFound = (mcpGatewayId: string) =>
    new NotFoundError({ message: `MCP gateway with ID '${mcpGatewayId}' not found` });

  const $findMcpGatewayOr404 = async ({ projectId, mcpGatewayId }: { projectId: string; mcpGatewayId: string }) => {
    const gateway = await agentVaultProxyDAL.findByIdInProject({
      id: mcpGatewayId,
      projectId,
      type: AgentVaultProxyType.McpGateway
    });
    if (!gateway) throw $notFound(mcpGatewayId);
    return gateway;
  };

  // Apps sign in to Infisical before they reach a gateway, so it serves nothing until Infisical knows its own https
  // address. Sign-in is granted in the root organization, like OAuth applications.
  const $assertCanServe = (ctx: TAgentVaultProxyScoped["ctx"]) => {
    if (ctx.org.rootOrgId !== ctx.org.id) {
      throw new BadRequestError({
        message:
          "MCP gateways are only available in the parent organization's projects, not in a sub-organization. Use a project of the parent organization."
      });
    }
    if (!getConfig().SITE_URL) {
      throw new BadRequestError({
        message:
          "An MCP gateway needs this Infisical instance's public address, which apps sign in at. Set SITE_URL on the Infisical server, then try again."
      });
    }
    // The gateway refuses to send apps to a sign-in address they'd reach over plain HTTP, so it would serve nothing.
    if (!canonicalizeOauthResourceUrl(getAgentVaultMcpIssuer())) {
      throw new BadRequestError({
        message:
          "An MCP gateway needs Infisical to be reachable over HTTPS, since apps sign in there. Set SITE_URL to an https:// address, then try again."
      });
    }
  };

  // A URL is unique within an org, which nothing in the schema enforces (the row has no org column), so every write
  // that sets one takes the org's lock and checks under it. Only that org's gateways are looked at or named.
  const $lockPublicUrls = async (orgId: string, tx: Knex) => {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-call
    await tx.raw("SELECT pg_advisory_xact_lock(?)", [PgSqlLock.AgentVaultProxyPublicUrl(orgId)]);
  };

  const $assertPublicUrlFree = async (
    { orgId, publicUrl, mcpGatewayId }: { orgId: string; publicUrl: string; mcpGatewayId?: string },
    tx: Knex
  ) => {
    const [taken] = await agentVaultProxyDAL.findMcpGatewaysByPublicUrlInOrgs(
      { orgIds: [orgId], publicUrl, excludeId: mcpGatewayId },
      tx
    );
    // Names the project, which org members can already see, but not its gateway, which the caller may have no access to.
    if (taken) {
      throw new ConflictError({
        message: `'${publicUrl}' is already used by an MCP gateway in project '${taken.projectName}'. Each MCP gateway needs its own public URL.`
      });
    }
  };

  const $signToken = (mcpGatewayId: string, orgId: string, tokenVersion: number) =>
    resourceTokenService.issueAccessToken({
      resource: { type: ResourceType.AgentVaultProxy, id: mcpGatewayId },
      orgId,
      tokenVersion
    });

  const listMcpGateways = async ({ search, orderBy, orderDirection, limit, offset, ...dto }: TListMcpGatewaysDTO) => {
    const { permission } = await $authorize(dto, ProjectPermissionAgentVaultProxyActions.Read);
    // Whoever can change a gateway's settings sees them; everyone else gets what connecting an app needs.
    const showsSettings = permission.can({
      action: ProjectPermissionAgentVaultProxyActions.Edit,
      subject: ProjectPermissionSub.AgentVaultProxies
    });
    const { proxies, totalCount } = await agentVaultProxyDAL.findForList({
      projectId: dto.projectId,
      type: AgentVaultProxyType.McpGateway,
      search,
      orderBy,
      orderDirection,
      limit,
      offset
    });
    return {
      mcpGateways: proxies.map((gateway) => (showsSettings ? toAdminView(gateway) : toMemberView(gateway))),
      totalCount
    };
  };

  const createMcpGateway = async ({
    projectId,
    ctx,
    name,
    description,
    publicUrl,
    pollInterval
  }: TCreateMcpGatewayDTO) => {
    await $authorize({ projectId, ctx }, ProjectPermissionAgentVaultProxyActions.Create);
    const canonicalUrl = parseMcpPublicUrl(publicUrl);
    $assertCanServe(ctx);

    const existing = await agentVaultProxyDAL.findOne({ projectId, type: AgentVaultProxyType.McpGateway, name });
    if (existing) throw new BadRequestError({ message: proxyNameTakenMessage(AgentVaultProxyType.McpGateway, name) });

    const create = () =>
      agentVaultProxyDAL.transaction(async (tx) => {
        // Serialised per project so two creates at once can't both slip under the cap. The project's lock is taken
        // before the org's URL lock, the order every write that takes both uses.
        // eslint-disable-next-line @typescript-eslint/no-unsafe-call
        await tx.raw("SELECT pg_advisory_xact_lock(?)", [PgSqlLock.CreateAgentVaultProxy(projectId)]);
        if (
          (await agentVaultProxyDAL.countByProjectId(projectId, AgentVaultProxyType.McpGateway, tx)) >=
          AGENT_VAULT_MAX_PROXIES_PER_PROJECT
        ) {
          throw new BadRequestError({
            message: `Agent Vault allows up to ${AGENT_VAULT_MAX_PROXIES_PER_PROJECT} MCP gateways per project. Delete one you no longer use to add another.`
          });
        }
        await $lockPublicUrls(ctx.org.id, tx);
        await $assertPublicUrlFree({ orgId: ctx.org.id, publicUrl: canonicalUrl }, tx);

        // tokenVersion starts at 1: Revoke Access only counts a resource as revocable once it is above 0.
        const created = await agentVaultProxyDAL.create(
          {
            projectId,
            type: AgentVaultProxyType.McpGateway,
            name,
            description,
            publicUrl: canonicalUrl,
            pollInterval: pollInterval ?? 60,
            tokenVersion: 1
          },
          tx
        );

        await resourceAuthMethodService.within(sealKnexTransaction(tx)).bind({
          resource: { type: ResourceType.AgentVaultProxy, id: created.id },
          authMethod: { method: ResourceAuthMethodType.Token }
        });

        const withOrg = await agentVaultProxyDAL.findByIdWithOrg(created.id, tx);
        if (!withOrg) throw new InternalServerError({ message: "Failed to create the MCP gateway" });
        return withOrg;
      });

    let gateway;
    try {
      gateway = await create();
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new BadRequestError({ message: proxyNameTakenMessage(AgentVaultProxyType.McpGateway, name) });
      }
      throw err;
    }

    return {
      mcpGateway: toAdminView(gateway),
      mcpGatewayToken: $signToken(gateway.id, gateway.orgId, gateway.tokenVersion)
    };
  };

  // An app's sign-in is bound to the gateway it connected through and to the URL it signed in at, so changing the public
  // URL revokes the gateway's app sessions in the same transaction, as deleting the gateway does. Only the rows are
  // revoked: resolve refuses them at once, and each app's next refresh is refused (checkRefresh), which deletes its
  // sign-in. A URL reused for another gateway picks none of them back up.
  const updateMcpGateway = async ({
    projectId,
    ctx,
    mcpGatewayId,
    name,
    publicUrl,
    ...settings
  }: TUpdateMcpGatewayDTO) => {
    await $authorize({ projectId, ctx }, ProjectPermissionAgentVaultProxyActions.Edit);
    const gateway = await $findMcpGatewayOr404({ projectId, mcpGatewayId });

    if (name && name !== gateway.name) {
      const existing = await agentVaultProxyDAL.findOne({ projectId, type: AgentVaultProxyType.McpGateway, name });
      if (existing) throw new BadRequestError({ message: proxyNameTakenMessage(AgentVaultProxyType.McpGateway, name) });
    }

    const canonicalUrl = publicUrl === undefined ? undefined : parseMcpPublicUrl(publicUrl);
    if (canonicalUrl !== undefined) $assertCanServe(ctx);

    const update = (tx?: Knex) =>
      agentVaultProxyDAL.updateById(
        gateway.id,
        { name, ...settings, ...(canonicalUrl !== undefined && { publicUrl: canonicalUrl }) },
        tx
      );

    try {
      const { updated, disconnectedAppSessionCount } =
        canonicalUrl === undefined
          ? { updated: await update(), disconnectedAppSessionCount: undefined }
          : await agentVaultProxyDAL.transaction(async (tx) => {
              await $lockPublicUrls(ctx.org.id, tx);
              const current = await agentVaultProxyDAL.findByIdInProject(
                { id: gateway.id, projectId, type: AgentVaultProxyType.McpGateway },
                tx
              );
              if (!current) throw $notFound(mcpGatewayId);
              if (canonicalUrl === current.publicUrl) {
                return { updated: await update(tx), disconnectedAppSessionCount: undefined };
              }
              await $assertPublicUrlFree({ orgId: ctx.org.id, publicUrl: canonicalUrl, mcpGatewayId: gateway.id }, tx);
              // The update locks the row first, so a sign-in being recorded through the old URL either committed
              // before it, and is revoked below, or sees the new URL and is refused.
              const row = await update(tx);
              return {
                updated: row,
                disconnectedAppSessionCount: await agentVaultSessionDAL.revokeActiveByMcpGatewayId(
                  gateway.id,
                  new Date(),
                  tx
                )
              };
            });
      return { mcpGateway: toAdminView(updated), disconnectedAppSessionCount };
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new BadRequestError({
          message: proxyNameTakenMessage(AgentVaultProxyType.McpGateway, name ?? gateway.name)
        });
      }
      throw err;
    }
  };

  const deleteMcpGateway = async ({ projectId, ctx, mcpGatewayId }: TMcpGatewayByIdDTO) => {
    await $authorize({ projectId, ctx }, ProjectPermissionAgentVaultProxyActions.Delete);
    const gateway = await $findMcpGatewayOr404({ projectId, mcpGatewayId });
    // The row is locked before the revoke, so no sign-in through the gateway is recorded between the revoke and the
    // delete, whose SET NULL would leave that session unrevoked.
    const disconnectedAppSessionCount = await agentVaultProxyDAL.transaction(async (tx) => {
      if (!(await agentVaultProxyDAL.findMcpGatewayForUpdate(gateway.id, tx))) throw $notFound(mcpGatewayId);
      const count = await agentVaultSessionDAL.revokeActiveByMcpGatewayId(gateway.id, new Date(), tx);
      await agentVaultProxyDAL.deleteById(gateway.id, tx);
      return count;
    });
    return { id: gateway.id, name: gateway.name, disconnectedAppSessionCount };
  };

  const rotateMcpGatewayToken = async ({ projectId, ctx, mcpGatewayId }: TMcpGatewayByIdDTO) => {
    await $authorize({ projectId, ctx }, ProjectPermissionAgentVaultProxyActions.IssueToken);
    const gateway = await $findMcpGatewayOr404({ projectId, mcpGatewayId });

    const rotated = await agentVaultProxyDAL.transaction(async (tx) => {
      const updated = await agentVaultProxyDAL.updateById(
        gateway.id,
        { $incr: { tokenVersion: 1 }, heartbeat: null, heartbeatTTL: null },
        tx
      );
      if (!updated) throw $notFound(mcpGatewayId);
      const withOrg = await agentVaultProxyDAL.findByIdWithOrg(gateway.id, tx);
      if (!withOrg) throw $notFound(mcpGatewayId);
      return withOrg;
    });

    return {
      mcpGateway: toAdminView(rotated),
      mcpGatewayToken: $signToken(rotated.id, rotated.orgId, rotated.tokenVersion)
    };
  };

  const revokeMcpGatewayAccess = async ({ projectId, ctx, mcpGatewayId }: TMcpGatewayByIdDTO) => {
    await $authorize({ projectId, ctx }, ProjectPermissionAgentVaultProxyActions.Revoke);
    const gateway = await $findMcpGatewayOr404({ projectId, mcpGatewayId });
    const resource = { type: ResourceType.AgentVaultProxy, id: gateway.id };
    const method = await resourceAuthMethodService.findMethod(resource);
    if (!method) throw new NotFoundError({ message: "MCP gateway has no auth method configured" });
    // The gateway owns its tokenVersion: bumping it here invalidates the JWT it holds, and dropping the unused
    // enrollment token in the same transaction stops it from enrolling again.
    await agentVaultProxyDAL.transaction(async (tx) => {
      await resourceAuthMethodService.within(sealKnexTransaction(tx)).dropPendingTokens(resource);
      await agentVaultProxyDAL.updateById(
        gateway.id,
        { $incr: { tokenVersion: 1 }, heartbeat: null, heartbeatTTL: null },
        tx
      );
    });
    return toAdminView({ ...gateway, heartbeat: null });
  };

  return {
    listMcpGateways,
    createMcpGateway,
    updateMcpGateway,
    deleteMcpGateway,
    rotateMcpGatewayToken,
    revokeMcpGatewayAccess
  };
};
