import { TAccessBundlePermissionService } from "@app/domains/agent-vault/agent-vault/ce/module";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TOauthResourceService } from "@app/domains/platform/oauth-server/ce/module";
import {
  ProjectPermissionAgentVaultSessionActions,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";
import { PgSqlLock } from "@app/keystore/keystore";
import { AuthMethod, MfaMethod } from "@app/lib/auth/actor-types";
import { OauthProductResource } from "@app/lib/auth/oauth";
import { crypto } from "@app/lib/crypto/cryptography";
import { BadRequestError, ForbiddenRequestError, NotFoundError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";

import { TAgentVaultAllowedAppConfigDALFactory } from "../agent-vault-allowed-apps/agent-vault-allowed-app-config-dal";
import {
  appNotAllowedMessage,
  isAppAllowed,
  toAllowedAppsConfig
} from "../agent-vault-allowed-apps/agent-vault-allowed-apps-fns";
import { TAgentVaultPersonalValueDALFactory } from "../agent-vault-personal-value/agent-vault-personal-value-dal";
import { TAgentVaultMcpGatewayMatch, TAgentVaultProxyDALFactory } from "../agent-vault-proxy/agent-vault-proxy-dal";
import { TAgentVaultResolveDALFactory } from "../agent-vault-proxy/agent-vault-resolve-dal";
import { toSetPersonalFields } from "../agent-vault-proxy/agent-vault-session-services-fns";
import { generateSessionLogKey, wrapSessionLogKey } from "../agent-vault-session-log/agent-vault-session-log-secrets";
import { TAgentVaultSessionDALFactory } from "../agent-vault-session/agent-vault-session-dal";
import {
  AgentVaultCredentialType,
  AgentVaultMcpTransport,
  AgentVaultMemberType,
  AgentVaultProxyHosting,
  AgentVaultServiceType,
  AgentVaultSessionServiceScope,
  AgentVaultSessionSource
} from "../agent-vault/agent-vault-enums";
import { toMcpAppView } from "../agent-vault/agent-vault-known-mcp-apps";
import { toResolvedNativeTarget } from "../agent-vault/agent-vault-native-config-schemas";
import type { TAgentVaultServiceReach } from "../agent-vault/agent-vault-permission";
import { getServiceServerUrl, getServiceTransport } from "../agent-vault/agent-vault-service-type-fns";
import {
  AGENT_VAULT_MANAGED_MCP_GATEWAY_NAME,
  getMcpGatewayResource,
  isManagedMcpGatewayOnInstance,
  MANAGED_MCP_GATEWAY_OFF_TEXT,
  parseMcpResource
} from "./agent-vault-mcp-endpoint-fns";

export enum AgentVaultMcpAuthorizationRefusal {
  // An unknown URL, one in an org the user isn't in, and one in another org all read the same, naming nothing.
  NotInOrg = "not-in-org",
  ChooseOrg = "choose-org",
  SwitchOrg = "switch-org",
  NotAMember = "not-a-member",
  SubOrg = "sub-org",
  AppNotAllowed = "app-not-allowed",
  McpGatewayOff = "mcp-gateway-off"
}

export enum AgentVaultMcpAvailability {
  Available = "available",
  // A legacy HTTP+SSE server, which an MCP gateway doesn't speak to.
  UnsupportedTransport = "unsupportedTransport"
}

const NOT_IN_ORG_MESSAGE =
  "This MCP URL isn't an Agent Vault MCP gateway in any organization you belong to. Check the URL you added to the app.";

const URL_CHANGED_MESSAGE =
  "This MCP gateway's URL changed while you were connecting. Add the new URL to the app and connect again.";

const REFUSAL_MESSAGES: Record<AgentVaultMcpAuthorizationRefusal, string> = {
  [AgentVaultMcpAuthorizationRefusal.NotInOrg]: NOT_IN_ORG_MESSAGE,
  [AgentVaultMcpAuthorizationRefusal.ChooseOrg]: "Choose the organization to connect this app in.",
  [AgentVaultMcpAuthorizationRefusal.SwitchOrg]:
    "This MCP URL belongs to another of your organizations. Switch to it to continue.",
  [AgentVaultMcpAuthorizationRefusal.NotAMember]:
    "You aren't a member of the Agent Vault project this MCP URL belongs to. Ask a project admin to add you.",
  [AgentVaultMcpAuthorizationRefusal.SubOrg]:
    "Apps connect in the parent organization, not a sub-organization. Switch to the parent organization to continue.",
  // The refusal names the project and the app instead; this is what a caller that doesn't get that sees.
  [AgentVaultMcpAuthorizationRefusal.AppNotAllowed]:
    "This project doesn't allow this app. Ask a project admin if you need it.",
  [AgentVaultMcpAuthorizationRefusal.McpGatewayOff]: `${MANAGED_MCP_GATEWAY_OFF_TEXT} Ask a project admin to turn it on, then connect again.`
};

type TOrgRef = { id: string; name: string };

type TAgentVaultMcpEndpointServiceFactoryDep = {
  oauthResourceService: Pick<
    TOauthResourceService,
    "getResourceClient" | "getResourceDenyUrl" | "authorizeResourceConsent"
  >;
  agentVaultProxyDAL: Pick<
    TAgentVaultProxyDALFactory,
    | "findMcpGatewaysByPublicUrlInOrgs"
    | "findLiveManagedMcpGatewayByProjectId"
    | "ensureManagedMcpGateway"
    | "findMcpGatewayForShare"
    | "findMemberRootOrgs"
  >;
  agentVaultSessionDAL: Pick<TAgentVaultSessionDALFactory, "createWithId" | "transaction">;
  agentVaultResolveDAL: Pick<TAgentVaultResolveDALFactory, "findOwnerServices">;
  agentVaultPersonalValueDAL: Pick<TAgentVaultPersonalValueDALFactory, "findForResolve">;
  agentVaultAllowedAppConfigDAL: Pick<TAgentVaultAllowedAppConfigDALFactory, "findByProjectId">;
  accessBundlePermissionService: Pick<TAccessBundlePermissionService, "getAccessBundlePermission">;
  kmsDataKeyService: TKmsDataKeyService;
};

export type TAgentVaultMcpEndpointServiceFactory = ReturnType<typeof agentVaultMcpEndpointServiceFactory>;

type TAuthorizationRequestDTO = {
  ctx: TActorContext;
  userId: string;
  clientId: string;
  redirectUri: string;
  resource: string;
  // Set by the page after the user picked one of several orgs.
  orgId?: string;
};

type TSubmitAuthorizationDTO = {
  ctx: TActorContext;
  clientId: string;
  redirectUri: string;
  state?: string;
  codeChallenge: string;
  codeChallengeMethod: "S256";
  resource: string;
  orgId: string;
  // The project the approval page showed, so a URL moved to another project meanwhile isn't approved for it.
  projectId: string;
  userId: string;
  actorName: string;
  actorEmail: string | null;
  authMethod: AuthMethod;
  issuingRootOrgId?: string;
  isMfaVerified?: boolean;
  mfaMethod?: MfaMethod;
  idpMfaOrgId?: string;
  ip: string;
};

const isMembershipMissing = (error: unknown) => error instanceof Error && error.name === "ProjectMembershipNotFound";

export const agentVaultMcpEndpointServiceFactory = ({
  oauthResourceService,
  agentVaultProxyDAL,
  agentVaultSessionDAL,
  agentVaultResolveDAL,
  agentVaultPersonalValueDAL,
  agentVaultAllowedAppConfigDAL,
  accessBundlePermissionService,
  kmsDataKeyService
}: TAgentVaultMcpEndpointServiceFactoryDep) => {
  // The session's permission in the MCP gateway's project: a member who may start sessions and see their own.
  const $getSessionPermission = async (ctx: TActorContext, projectId: string) => {
    try {
      const { permission, accessBundleIds, grantedServiceIds } =
        await accessBundlePermissionService.getAccessBundlePermission({
          actor: ctx,
          projectId
        });
      const allowed =
        permission.can({
          action: ProjectPermissionAgentVaultSessionActions.Create,
          subject: ProjectPermissionSub.AgentVaultSessions
        }) &&
        permission.can({
          action: ProjectPermissionAgentVaultSessionActions.Read,
          subject: ProjectPermissionSub.AgentVaultSessions
        });
      return allowed ? { reach: { accessBundleIds, grantedServiceIds } } : null;
    } catch (error) {
      if (isMembershipMissing(error)) return null;
      throw error;
    }
  };

  // What the app will be able to use: the services the user reaches that an MCP gateway serves, the same set resolve
  // reads. A database names its host and database where an MCP service names its server URL.
  const $listServices = async (userId: string, projectId: string, reach: TAgentVaultServiceReach) => {
    const rows = await agentVaultResolveDAL.findOwnerServices({ projectId, ...reach });
    const personalValueRows = await agentVaultPersonalValueDAL.findForResolve({
      serviceIds: rows.filter((row) => row.memberProvidedFields?.length).map((row) => row.id),
      owner: { userId }
    });
    const setFields = toSetPersonalFields(rows, personalValueRows);
    return rows.map((row) => {
      const memberFields = row.memberProvidedFields ?? [];
      const mcpAvailability =
        getServiceTransport(row.config) === AgentVaultMcpTransport.Sse
          ? AgentVaultMcpAvailability.UnsupportedTransport
          : AgentVaultMcpAvailability.Available;
      const native = toResolvedNativeTarget(row.type, row.config);
      return {
        id: row.id,
        name: row.name,
        type: row.type as AgentVaultServiceType,
        hostPattern: row.hostPattern,
        credentialType: row.credentialType as AgentVaultCredentialType,
        serverUrl: getServiceServerUrl(row.config),
        host: native?.host ?? null,
        database: native?.database ?? null,
        needsPersonalSetup: memberFields.length > 0,
        personalValuesSet: memberFields.every((field) => setFields.get(row.id)?.has(field)),
        mcpAvailability
      };
    });
  };

  // Finds the MCP gateway a URL names. A registered application belongs to one org and is looked up only there, the same pin
  // core applies at consent; anything else is looked up in every root org the user belongs to, never beyond.
  // A project whose managed row is missing (see ensureManagedMcpGateway) gets it here, so signing an app in repairs it.
  const $findManagedMcpGateway = async (projectId: string) => {
    const found = await agentVaultProxyDAL.findLiveManagedMcpGatewayByProjectId({ projectId });
    if (found) return found;
    await agentVaultProxyDAL.ensureManagedMcpGateway({ projectId, name: AGENT_VAULT_MANAGED_MCP_GATEWAY_NAME });
    // From the primary whoever created it, since another request at the same moment may have, and no replica has it yet.
    return agentVaultProxyDAL.findLiveManagedMcpGatewayByProjectId({ projectId, onPrimary: true });
  };

  const $findMcpGateway = async ({
    userId,
    clientOrgId,
    resource,
    orgId
  }: {
    userId: string;
    clientOrgId: string | null;
    resource: string;
    orgId?: string;
  }): Promise<
    | { refusal: AgentVaultMcpAuthorizationRefusal.NotInOrg }
    | { refusal: AgentVaultMcpAuthorizationRefusal.ChooseOrg; organizations: TOrgRef[] }
    | { refusal: null; organization: TOrgRef; mcpGateway: TAgentVaultMcpGatewayMatch }
  > => {
    const target = parseMcpResource(resource);
    if (!target) return { refusal: AgentVaultMcpAuthorizationRefusal.NotInOrg };

    const userOrgs = await agentVaultProxyDAL.findMemberRootOrgs(userId);
    const candidates = userOrgs.filter(
      (org) => (!clientOrgId || org.id === clientOrgId) && (!orgId || org.id === orgId)
    );

    // A managed MCP gateway's URL names its project, which has one, accepted only in an org the user may connect in;
    // anything else reads like an unknown URL.
    if (target.hosting === AgentVaultProxyHosting.Managed) {
      const gateway = isManagedMcpGatewayOnInstance() ? await $findManagedMcpGateway(target.projectId) : undefined;
      const organization = gateway && candidates.find((org) => org.id === gateway.orgId);
      if (!gateway || gateway.hosting !== AgentVaultProxyHosting.Managed || !organization) {
        return { refusal: AgentVaultMcpAuthorizationRefusal.NotInOrg };
      }
      return { refusal: null, organization, mcpGateway: gateway };
    }

    const matches = await agentVaultProxyDAL.findMcpGatewaysByPublicUrlInOrgs({
      orgIds: candidates.map((org) => org.id),
      publicUrl: target.publicUrl
    });

    const byOrg = new Map<string, TAgentVaultMcpGatewayMatch[]>();
    matches.forEach((match) => byOrg.set(match.orgId, [...(byOrg.get(match.orgId) ?? []), match]));
    // A URL is unique per org; if that ever fails, no gateway is picked over another.
    byOrg.forEach((orgMatches, matchOrgId) => {
      if (orgMatches.length > 1) {
        logger.warn(`agentVaultMcpAuthorize: public URL matches several MCP gateways in one org [orgId=${matchOrgId}]`);
        byOrg.delete(matchOrgId);
      }
    });

    const orgs = candidates.filter((org) => byOrg.has(org.id));
    if (!orgs.length) return { refusal: AgentVaultMcpAuthorizationRefusal.NotInOrg };
    if (orgs.length > 1) return { refusal: AgentVaultMcpAuthorizationRefusal.ChooseOrg, organizations: orgs };
    return { refusal: null, organization: orgs[0], mcpGateway: byOrg.get(orgs[0].id)![0] };
  };

  const getAuthorizationRequest = async ({
    ctx,
    userId,
    clientId,
    redirectUri,
    resource,
    orgId
  }: TAuthorizationRequestDTO) => {
    // Throws for an unknown client or an unregistered redirect URI, the only errors this answers with: past this point
    // the page can always send the user back to the app.
    const client = await oauthResourceService.getResourceClient({ clientId, redirectUri });
    const base = {
      app: { ...toMcpAppView({ clientId: client.clientId, clientName: client.name }), host: client.host }
    };
    const refuse = (
      code: AgentVaultMcpAuthorizationRefusal,
      extra: { organization?: TOrgRef; organizations?: TOrgRef[]; message?: string } = {}
    ) => ({
      ...base,
      organization: extra.organization ?? null,
      ...(extra.organizations && { organizations: extra.organizations }),
      refusal: { code, message: extra.message ?? REFUSAL_MESSAGES[code] }
    });

    const found = await $findMcpGateway({ userId, clientOrgId: client.orgId, resource, orgId });
    if (found.refusal === AgentVaultMcpAuthorizationRefusal.NotInOrg) return refuse(found.refusal);
    if (found.refusal === AgentVaultMcpAuthorizationRefusal.ChooseOrg) {
      return refuse(found.refusal, { organizations: found.organizations });
    }

    const { organization, mcpGateway } = found;
    // Anything about the project, MCP gateway or services is shown only inside the org the session is signed in to, where
    // that org's sign-in policy has been applied. The page switches orgs through the usual org switch.
    if (organization.id !== ctx.org.id) {
      const code =
        ctx.org.rootOrgId === organization.id
          ? AgentVaultMcpAuthorizationRefusal.SubOrg
          : AgentVaultMcpAuthorizationRefusal.SwitchOrg;
      return refuse(code, { organization });
    }

    const access = await $getSessionPermission(ctx, mcpGateway.projectId);
    if (!access) return refuse(AgentVaultMcpAuthorizationRefusal.NotAMember, { organization });
    if (!mcpGateway.enabled) return refuse(AgentVaultMcpAuthorizationRefusal.McpGatewayOff, { organization });

    const allowedApps = toAllowedAppsConfig(await agentVaultAllowedAppConfigDAL.findByProjectId(mcpGateway.projectId));
    if (!isAppAllowed(allowedApps, client.clientId)) {
      return refuse(AgentVaultMcpAuthorizationRefusal.AppNotAllowed, {
        organization,
        message: appNotAllowedMessage({
          projectName: mcpGateway.projectName,
          clientId: client.clientId,
          clientName: client.name,
          host: client.host
        })
      });
    }

    return {
      ...base,
      organization,
      project: { id: mcpGateway.projectId, name: mcpGateway.projectName },
      mcpGateway: { name: mcpGateway.name, publicUrl: mcpGateway.publicUrl, mcpUrl: getMcpGatewayResource(mcpGateway) },
      refusal: null,
      services: await $listServices(userId, mcpGateway.projectId, access.reach)
    };
  };

  const getDenyUrl = async ({
    clientId,
    redirectUri,
    state
  }: {
    clientId: string;
    redirectUri: string;
    state?: string;
  }) => oauthResourceService.getResourceDenyUrl({ clientId, redirectUri, state });

  const submitAuthorization = async (dto: TSubmitAuthorizationDTO) => {
    const { ctx } = dto;
    // The page switches to the MCP gateway's org first, so the org's sign-in policy applies to the session that consents.
    if (dto.orgId !== ctx.org.id) {
      throw new BadRequestError({
        message: "Switch to the organization this app is connecting to, then allow it again."
      });
    }
    if (ctx.org.rootOrgId !== ctx.org.id) {
      throw new BadRequestError({ message: REFUSAL_MESSAGES[AgentVaultMcpAuthorizationRefusal.SubOrg] });
    }

    const client = await oauthResourceService.getResourceClient({
      clientId: dto.clientId,
      redirectUri: dto.redirectUri
    });
    const found = await $findMcpGateway({
      userId: dto.userId,
      clientOrgId: client.orgId,
      resource: dto.resource,
      orgId: dto.orgId
    });
    if (found.refusal !== null) throw new NotFoundError({ message: REFUSAL_MESSAGES[found.refusal] });
    const { mcpGateway } = found;
    if (mcpGateway.projectId !== dto.projectId) throw new BadRequestError({ message: URL_CHANGED_MESSAGE });

    const access = await $getSessionPermission(ctx, mcpGateway.projectId);
    if (!access) {
      throw new NotFoundError({ message: REFUSAL_MESSAGES[AgentVaultMcpAuthorizationRefusal.NotAMember] });
    }
    if (!mcpGateway.enabled) {
      throw new ForbiddenRequestError({ message: REFUSAL_MESSAGES[AgentVaultMcpAuthorizationRefusal.McpGatewayOff] });
    }
    // Checked again under the lock in recordSignIn; this only spares a blocked app the KMS work and the sign-in.
    if (
      !isAppAllowed(
        toAllowedAppsConfig(await agentVaultAllowedAppConfigDAL.findByProjectId(mcpGateway.projectId)),
        client.clientId
      )
    ) {
      throw new ForbiddenRequestError({
        message: appNotAllowedMessage({
          projectName: mcpGateway.projectName,
          clientId: client.clientId,
          clientName: client.name,
          host: client.host
        })
      });
    }

    // Everything slow happens before the session is written: the key is wrapped by the KMS, possibly remote.
    const sessionId = crypto.nativeCrypto.randomUUID();
    const encryptedSessionLogKey = await wrapSessionLogKey(
      { projectId: mcpGateway.projectId, sessionId, sessionLogKey: generateSessionLogKey() },
      kmsDataKeyService
    );
    const { publicUrl } = mcpGateway;
    const resourceUrl = getMcpGatewayResource(mcpGateway);

    // Runs once the OAuth Server has committed the sign-in's session and before it issues a code; a throw here ends that
    // session. The gateway's row is read FOR SHARE so it can't be moved to another URL or deleted between the checks
    // above and the session's insert. The project's allowed-apps lock is held shared first (the order a save takes
    // them), so a save that turns this app off either waits for this insert and revokes it, or commits first and this
    // check sees it.
    const recordSignIn = ({
      tokenSessionId,
      clientId,
      clientName
    }: {
      tokenSessionId: string;
      clientId: string;
      clientName: string;
    }) =>
      agentVaultSessionDAL.transaction(async (tx) => {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-call
        await tx.raw("SELECT pg_advisory_xact_lock_shared(?)", [PgSqlLock.AgentVaultAllowedApps(mcpGateway.projectId)]);
        const locked = await agentVaultProxyDAL.findMcpGatewayForShare(mcpGateway.id, tx);
        if (!locked || locked.projectId !== mcpGateway.projectId || locked.publicUrl !== publicUrl) {
          throw new BadRequestError({ message: URL_CHANGED_MESSAGE });
        }
        if (!locked.enabled) {
          throw new ForbiddenRequestError({
            message: REFUSAL_MESSAGES[AgentVaultMcpAuthorizationRefusal.McpGatewayOff]
          });
        }
        const allowedApps = toAllowedAppsConfig(
          await agentVaultAllowedAppConfigDAL.findByProjectId(mcpGateway.projectId, { tx })
        );
        if (!isAppAllowed(allowedApps, clientId)) {
          throw new ForbiddenRequestError({
            message: appNotAllowedMessage({
              projectName: mcpGateway.projectName,
              clientId,
              clientName,
              host: client.host
            })
          });
        }
        await agentVaultSessionDAL.createWithId(
          {
            id: sessionId,
            projectId: mcpGateway.projectId,
            userId: dto.userId,
            actorType: AgentVaultMemberType.User,
            actorName: dto.actorName,
            actorEmail: dto.actorEmail,
            label: null,
            source: AgentVaultSessionSource.App,
            tokenHash: null,
            expiresAt: null,
            encryptedSessionLogKey,
            oauthTokenSessionId: tokenSessionId,
            mcpGatewayId: mcpGateway.id,
            oauthClientId: clientId,
            oauthClientName: clientName,
            serviceScope: AgentVaultSessionServiceScope.All
          },
          tx
        );
      });

    const consent = await oauthResourceService.authorizeResourceConsent({
      clientId: dto.clientId,
      redirectUri: dto.redirectUri,
      state: dto.state,
      codeChallenge: dto.codeChallenge,
      codeChallengeMethod: dto.codeChallengeMethod,
      orgId: dto.orgId,
      userId: dto.userId,
      authMethod: dto.authMethod,
      issuingRootOrgId: dto.issuingRootOrgId,
      isMfaVerified: dto.isMfaVerified,
      mfaMethod: dto.mfaMethod,
      idpMfaOrgId: dto.idpMfaOrgId,
      ip: dto.ip,
      kind: OauthProductResource.AgentVaultMcp,
      resourceUrl,
      recordSignIn
    });

    return {
      callbackUrl: consent.callbackUrl,
      sessionId,
      projectId: mcpGateway.projectId,
      mcpGateway: {
        id: mcpGateway.id,
        name: mcpGateway.name,
        publicUrl,
        hosting: mcpGateway.hosting as AgentVaultProxyHosting
      },
      resourceUrl,
      client: { ...toMcpAppView({ clientId: consent.clientId, clientName: consent.clientName }), host: client.host }
    };
  };

  return { getAuthorizationRequest, getDenyUrl, submitAuthorization };
};
