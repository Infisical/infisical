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
  AGENT_VAULT_MANAGED_MCP_GATEWAY_NAME,
  getAgentVaultMcpIssuer,
  getMcpGatewayResource,
  isManagedMcpGateway,
  isManagedMcpGatewayOnInstance,
  parseMcpPublicUrl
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
import { AgentVaultProxyHosting, AgentVaultProxyType } from "../agent-vault/agent-vault-enums";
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
    | "ensureManagedMcpGateway"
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
  // Why an MCP gateway in the actor's org can't serve apps on this instance, or null when it can. Apps sign in to
  // Infisical before they reach a gateway, so it serves nothing until Infisical knows its own https address. Sign-in is
  // granted in the root organization, like OAuth applications.
  const $cantServeReason = (ctx: TAgentVaultProxyScoped["ctx"]) => {
    if (ctx.org.rootOrgId !== ctx.org.id) {
      return "MCP gateways are only available in the parent organization's projects, not in a sub-organization. Use a project of the parent organization.";
    }
    if (!getConfig().SITE_URL) {
      return "An MCP gateway needs this Infisical instance's public address, which apps sign in at. Set SITE_URL on the Infisical server, then try again.";
    }
    // The gateway refuses to send apps to a sign-in address they'd reach over plain HTTP, so it would serve nothing.
    if (!canonicalizeOauthResourceUrl(getAgentVaultMcpIssuer())) {
      return "An MCP gateway needs Infisical to be reachable over HTTPS, since apps sign in there. Set SITE_URL to an https:// address, then try again.";
    }
    return null;
  };

  // Only the managed MCP gateway reports availability: it is served by this instance, so it can't work where the
  // instance can't. A self-hosted one is checked when it is created instead.
  const toMemberView = (gateway: TAgentVaultProxies, ctx: TAgentVaultProxyScoped["ctx"]) => {
    const isManaged = isManagedMcpGateway(gateway);
    const unavailableReason = isManaged ? $cantServeReason(ctx) : null;
    return {
      id: gateway.id,
      name: gateway.name,
      hosting: gateway.hosting as AgentVaultProxyHosting,
      enabled: gateway.enabled,
      isAvailable: !unavailableReason,
      unavailableReason,
      mcpUrl: unavailableReason ? null : getMcpGatewayResource(gateway),
      heartbeat: isManaged ? null : (gateway.heartbeat ?? null),
      isHealthy: isManaged ? gateway.enabled && !unavailableReason : isProxyHealthy(gateway)
    };
  };

  const toAdminView = (gateway: TAgentVaultProxies, ctx: TAgentVaultProxyScoped["ctx"]) => ({
    ...toMemberView(gateway, ctx),
    projectId: gateway.projectId,
    description: gateway.description ?? null,
    publicUrl: isManagedMcpGateway(gateway) ? null : (gateway.publicUrl as string),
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

  // With the instance's switch off the managed MCP gateway doesn't exist as far as anyone can tell.
  const $findMcpGatewayOr404 = async ({ projectId, mcpGatewayId }: { projectId: string; mcpGatewayId: string }) => {
    const gateway = await agentVaultProxyDAL.findByIdInProject({
      id: mcpGatewayId,
      projectId,
      type: AgentVaultProxyType.McpGateway
    });
    if (!gateway || (isManagedMcpGateway(gateway) && !isManagedMcpGatewayOnInstance())) throw $notFound(mcpGatewayId);
    return gateway;
  };

  const $assertCanServe = (ctx: TAgentVaultProxyScoped["ctx"]) => {
    const reason = $cantServeReason(ctx);
    if (reason) throw new BadRequestError({ message: reason });
  };

  // Infisical runs the managed MCP gateway, so it has no token, URL or poll interval for anyone to change.
  const $assertSelfHosted = (gateway: TAgentVaultProxies, action: "deleted" | "revoked" | "given a token") => {
    if (!isManagedMcpGateway(gateway)) return;
    // Disabling is what an admin deleting or revoking it is after; one asking for a token isn't trying to stop it.
    throw new BadRequestError({
      message:
        action === "given a token"
          ? "The managed MCP gateway can't be given a token. Infisical runs it, so it has no token to rotate."
          : `The managed MCP gateway can't be ${action}. Disable it instead if apps shouldn't use it.`
    });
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
    const servesManaged = isManagedMcpGatewayOnInstance();
    const created =
      servesManaged &&
      (await agentVaultProxyDAL.ensureManagedMcpGateway({
        projectId: dto.projectId,
        name: AGENT_VAULT_MANAGED_MCP_GATEWAY_NAME
      }));
    const listFor = (tx?: Knex) =>
      agentVaultProxyDAL.findForList(
        {
          projectId: dto.projectId,
          type: AgentVaultProxyType.McpGateway,
          search,
          orderBy,
          orderDirection,
          limit,
          offset,
          excludeManaged: !servesManaged
        },
        tx
      );
    // A row just created isn't on the replica yet.
    const { proxies, totalCount } = created
      ? await agentVaultProxyDAL.transaction((tx) => listFor(tx))
      : await listFor();
    return {
      mcpGateways: proxies.map((gateway) =>
        showsSettings ? toAdminView(gateway, dto.ctx) : toMemberView(gateway, dto.ctx)
      ),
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
      mcpGateway: toAdminView(gateway, ctx),
      mcpGatewayToken: $signToken(gateway.id, gateway.orgId, gateway.tokenVersion)
    };
  };

  // Every Agent Vault project gets one, in the transaction that creates the project. Created even while the instance's
  // switch is off, so turning it on serves every project.
  const createManagedMcpGateway = (projectId: string, tx: Knex) =>
    agentVaultProxyDAL.create(
      {
        projectId,
        type: AgentVaultProxyType.McpGateway,
        hosting: AgentVaultProxyHosting.Managed,
        name: AGENT_VAULT_MANAGED_MCP_GATEWAY_NAME,
        enabled: true,
        tokenVersion: 0,
        pollInterval: 60
      },
      tx
    );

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
    enabled,
    ...settings
  }: TUpdateMcpGatewayDTO) => {
    await $authorize({ projectId, ctx }, ProjectPermissionAgentVaultProxyActions.Edit);
    const gateway = await $findMcpGatewayOr404({ projectId, mcpGatewayId });

    // Turning the managed MCP gateway off pauses it: app sessions are kept, and every call reads the row, so the change
    // applies on the next call. Nothing else about it can be changed but its description.
    if (isManagedMcpGateway(gateway)) {
      if (name !== undefined || publicUrl !== undefined || settings.pollInterval !== undefined) {
        throw new BadRequestError({
          message: "The managed MCP gateway's name, URL and poll interval are set by Infisical and can't be changed."
        });
      }
      const updated = await agentVaultProxyDAL.updateById(gateway.id, {
        ...(enabled !== undefined && { enabled }),
        ...(settings.description !== undefined && { description: settings.description })
      });
      return { mcpGateway: toAdminView(updated, ctx), disconnectedAppSessionCount: undefined };
    }
    if (enabled !== undefined) {
      throw new BadRequestError({
        message: "Only the managed MCP gateway can be disabled. Revoke this MCP gateway's access to stop it instead."
      });
    }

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
      return { mcpGateway: toAdminView(updated, ctx), disconnectedAppSessionCount };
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
    $assertSelfHosted(gateway, "deleted");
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
    $assertSelfHosted(gateway, "given a token");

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
      mcpGateway: toAdminView(rotated, ctx),
      mcpGatewayToken: $signToken(rotated.id, rotated.orgId, rotated.tokenVersion)
    };
  };

  const revokeMcpGatewayAccess = async ({ projectId, ctx, mcpGatewayId }: TMcpGatewayByIdDTO) => {
    await $authorize({ projectId, ctx }, ProjectPermissionAgentVaultProxyActions.Revoke);
    const gateway = await $findMcpGatewayOr404({ projectId, mcpGatewayId });
    $assertSelfHosted(gateway, "revoked");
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
    return toAdminView({ ...gateway, heartbeat: null }, ctx);
  };

  return {
    listMcpGateways,
    createMcpGateway,
    createManagedMcpGateway,
    updateMcpGateway,
    deleteMcpGateway,
    rotateMcpGatewayToken,
    revokeMcpGatewayAccess
  };
};
