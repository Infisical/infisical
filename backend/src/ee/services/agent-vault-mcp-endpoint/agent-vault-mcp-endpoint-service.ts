import { Knex } from "knex";

import { OrgMembershipStatus } from "@app/db/schemas";
import { TAccessBundlePermissionService } from "@app/domains/agent-vault/agent-vault/ce/module";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import {
  ProjectPermissionAgentVaultSessionActions,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";
import { AuthMethod, MfaMethod } from "@app/lib/auth/actor-types";
import { crypto } from "@app/lib/crypto/cryptography";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { TOauthClientServiceFactory } from "@app/services/oauth-client/oauth-client-service";
import { OauthAuthorizationResource } from "@app/services/oauth-client/oauth-client-types";
import { TOrgDALFactory } from "@app/services/org/org-dal";

import { TAgentVaultPersonalValueDALFactory } from "../agent-vault-personal-value/agent-vault-personal-value-dal";
import { TAgentVaultMcpProxyMatch, TAgentVaultProxyDALFactory } from "../agent-vault-proxy/agent-vault-proxy-dal";
import { TAgentVaultResolveDALFactory } from "../agent-vault-proxy/agent-vault-resolve-dal";
import { toSetPersonalFields } from "../agent-vault-proxy/agent-vault-session-services-fns";
import { generateSessionLogKey, wrapSessionLogKey } from "../agent-vault-session-log/agent-vault-session-log-secrets";
import { TAgentVaultSessionDALFactory } from "../agent-vault-session/agent-vault-session-dal";
import {
  AgentVaultCredentialType,
  AgentVaultMcpTransport,
  AgentVaultMemberType,
  AgentVaultServiceType,
  AgentVaultSessionServiceScope,
  AgentVaultSessionSource
} from "../agent-vault/agent-vault-enums";
import { toMcpAppView } from "../agent-vault/agent-vault-known-mcp-apps";
import { getServiceTransport } from "../agent-vault/agent-vault-service-type-fns";
import { fromMcpResource, toMcpResource } from "./agent-vault-mcp-endpoint-fns";

export enum AgentVaultMcpAuthorizationRefusal {
  // An unknown URL, one in an org the user isn't in, and one in another org all read the same, naming nothing.
  NotInOrg = "not-in-org",
  ChooseOrg = "choose-org",
  SwitchOrg = "switch-org",
  NotAMember = "not-a-member",
  EndpointOff = "endpoint-off",
  SubOrg = "sub-org"
}

export enum AgentVaultMcpAvailability {
  Available = "available",
  // A legacy HTTP+SSE server, which the MCP endpoint doesn't speak to.
  UnsupportedTransport = "unsupportedTransport",
  // A pass-through credential sends the app's own credential, which the MCP endpoint never forwards.
  Passthrough = "passthrough"
}

const NOT_IN_ORG_MESSAGE =
  "This MCP URL isn't an Agent Vault MCP endpoint in any organization you belong to. Check the URL you added to the app.";

const REFUSAL_MESSAGES: Record<AgentVaultMcpAuthorizationRefusal, string> = {
  [AgentVaultMcpAuthorizationRefusal.NotInOrg]: NOT_IN_ORG_MESSAGE,
  [AgentVaultMcpAuthorizationRefusal.ChooseOrg]: "Choose the organization to connect this app in.",
  [AgentVaultMcpAuthorizationRefusal.SwitchOrg]:
    "This MCP URL belongs to another of your organizations. Switch to it to continue.",
  [AgentVaultMcpAuthorizationRefusal.NotAMember]: `${NOT_IN_ORG_MESSAGE} If it should be, ask an Agent Vault admin to add you to its project.`,
  [AgentVaultMcpAuthorizationRefusal.EndpointOff]:
    "This proxy's MCP endpoint is turned off. Ask an Agent Vault admin to turn it on in the proxy's settings.",
  [AgentVaultMcpAuthorizationRefusal.SubOrg]:
    "AI apps connect in the parent organization, not a sub-organization. Switch to the parent organization to continue."
};

type TOrgRef = { id: string; name: string };

type TAgentVaultMcpEndpointServiceFactoryDep = {
  oauthClientService: Pick<
    TOauthClientServiceFactory,
    "getResourceClient" | "getResourceDenyUrl" | "authorizeResourceConsent"
  >;
  agentVaultProxyDAL: Pick<TAgentVaultProxyDALFactory, "findByMcpPublicUrlInOrgs" | "findMcpSettingsForShare">;
  agentVaultSessionDAL: Pick<TAgentVaultSessionDALFactory, "createWithId">;
  agentVaultResolveDAL: Pick<TAgentVaultResolveDALFactory, "findOwnerMcpServices">;
  agentVaultPersonalValueDAL: Pick<TAgentVaultPersonalValueDALFactory, "findForResolve">;
  orgDAL: Pick<TOrgDALFactory, "findAllOrgsByUserId">;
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
  oauthClientService,
  agentVaultProxyDAL,
  agentVaultSessionDAL,
  agentVaultResolveDAL,
  agentVaultPersonalValueDAL,
  orgDAL,
  accessBundlePermissionService,
  kmsDataKeyService
}: TAgentVaultMcpEndpointServiceFactoryDep) => {
  // The root orgs the user has accepted a place in. The only orgs a URL is ever looked up in.
  const $findUserOrgs = async (userId: string): Promise<TOrgRef[]> => {
    const orgs = await orgDAL.findAllOrgsByUserId(userId);
    const byId = new Map<string, TOrgRef>();
    orgs
      .filter((org) => org.userStatus === OrgMembershipStatus.Accepted)
      .forEach((org) => byId.set(org.id, { id: org.id, name: org.name }));
    return [...byId.values()];
  };

  // The session's permission in the proxy's project: a member who may start sessions and see their own.
  const $getSessionPermission = async (ctx: TActorContext, projectId: string) => {
    try {
      const { permission, accessBundleIds } = await accessBundlePermissionService.getAccessBundlePermission({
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
      return allowed ? { accessBundleIds } : null;
    } catch (error) {
      if (isMembershipMissing(error)) return null;
      throw error;
    }
  };

  // What the app will be able to use: the MCP services the user reaches, the same set resolve reads.
  const $listServices = async (userId: string, projectId: string, accessBundleIds: string[] | null) => {
    const rows = await agentVaultResolveDAL.findOwnerMcpServices({ projectId, accessBundleIds });
    const personalValueRows = await agentVaultPersonalValueDAL.findForResolve({
      serviceIds: rows.filter((row) => row.memberProvidedFields?.length).map((row) => row.id),
      owner: { userId }
    });
    const setFields = toSetPersonalFields(rows, personalValueRows);
    return rows.map((row) => {
      const memberFields = row.memberProvidedFields ?? [];
      let mcpAvailability = AgentVaultMcpAvailability.Available;
      if (getServiceTransport(row.config) === AgentVaultMcpTransport.Sse) {
        mcpAvailability = AgentVaultMcpAvailability.UnsupportedTransport;
      } else if (row.credentialType === AgentVaultCredentialType.Passthrough) {
        mcpAvailability = AgentVaultMcpAvailability.Passthrough;
      }
      return {
        id: row.id,
        name: row.name,
        type: row.type as AgentVaultServiceType,
        hostPattern: row.hostPattern,
        needsPersonalSetup: memberFields.length > 0,
        personalValuesSet: memberFields.every((field) => setFields.get(row.id)?.has(field)),
        mcpAvailability
      };
    });
  };

  // Finds the proxy a URL names. A registered application belongs to one org and is looked up only there, the same pin
  // core applies at consent; anything else is looked up in every root org the user belongs to, never beyond.
  const $findProxy = async ({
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
    | { refusal: null; organization: TOrgRef; proxy: TAgentVaultMcpProxyMatch }
  > => {
    const publicUrl = fromMcpResource(resource);
    if (!publicUrl) return { refusal: AgentVaultMcpAuthorizationRefusal.NotInOrg };

    const userOrgs = await $findUserOrgs(userId);
    const candidates = userOrgs.filter(
      (org) => (!clientOrgId || org.id === clientOrgId) && (!orgId || org.id === orgId)
    );
    const matches = await agentVaultProxyDAL.findByMcpPublicUrlInOrgs({
      orgIds: candidates.map((org) => org.id),
      mcpPublicUrl: publicUrl
    });

    const byOrg = new Map<string, TAgentVaultMcpProxyMatch[]>();
    matches.forEach((match) => byOrg.set(match.orgId, [...(byOrg.get(match.orgId) ?? []), match]));
    // A URL is unique per org; if that ever fails, no proxy is picked over another.
    byOrg.forEach((orgMatches, matchOrgId) => {
      if (orgMatches.length > 1) {
        logger.warn(`agentVaultMcpAuthorize: MCP public URL matches several proxies in one org [orgId=${matchOrgId}]`);
        byOrg.delete(matchOrgId);
      }
    });

    const orgs = candidates.filter((org) => byOrg.has(org.id));
    if (!orgs.length) return { refusal: AgentVaultMcpAuthorizationRefusal.NotInOrg };
    if (orgs.length > 1) return { refusal: AgentVaultMcpAuthorizationRefusal.ChooseOrg, organizations: orgs };
    return { refusal: null, organization: orgs[0], proxy: byOrg.get(orgs[0].id)![0] };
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
    const client = await oauthClientService.getResourceClient({ clientId, redirectUri });
    const base = {
      app: { ...toMcpAppView({ clientId: client.clientId, clientName: client.name }), host: client.host },
      issuer: client.issuer,
      requirePkce: true
    };
    const refuse = (
      code: AgentVaultMcpAuthorizationRefusal,
      extra: { organization?: TOrgRef; organizations?: TOrgRef[] } = {}
    ) => ({
      ...base,
      organization: extra.organization ?? null,
      ...(extra.organizations && { organizations: extra.organizations }),
      refusal: { code, message: REFUSAL_MESSAGES[code] }
    });

    const found = await $findProxy({ userId, clientOrgId: client.orgId, resource, orgId });
    if (found.refusal === AgentVaultMcpAuthorizationRefusal.NotInOrg) return refuse(found.refusal);
    if (found.refusal === AgentVaultMcpAuthorizationRefusal.ChooseOrg) {
      return refuse(found.refusal, { organizations: found.organizations });
    }

    const { organization, proxy } = found;
    // Anything about the project, proxy or services is shown only inside the org the session is signed in to, where
    // that org's sign-in policy has been applied. The page switches orgs through the usual org switch.
    if (organization.id !== ctx.org.id) {
      const code =
        ctx.org.rootOrgId === organization.id
          ? AgentVaultMcpAuthorizationRefusal.SubOrg
          : AgentVaultMcpAuthorizationRefusal.SwitchOrg;
      return refuse(code, { organization });
    }

    const access = await $getSessionPermission(ctx, proxy.projectId);
    if (!access) return refuse(AgentVaultMcpAuthorizationRefusal.NotAMember, { organization });

    const details = {
      ...base,
      organization,
      project: { id: proxy.projectId, name: proxy.projectName },
      proxy: { name: proxy.name, publicUrl: proxy.mcpPublicUrl }
    };
    if (!proxy.mcpEndpointEnabled) {
      return {
        ...details,
        refusal: {
          code: AgentVaultMcpAuthorizationRefusal.EndpointOff,
          message: REFUSAL_MESSAGES[AgentVaultMcpAuthorizationRefusal.EndpointOff]
        }
      };
    }

    return {
      ...details,
      refusal: null,
      services: await $listServices(userId, proxy.projectId, access.accessBundleIds)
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
  }) => oauthClientService.getResourceDenyUrl({ clientId, redirectUri, state });

  const submitAuthorization = async (dto: TSubmitAuthorizationDTO) => {
    const { ctx } = dto;
    // The page switches to the proxy's org first, so the org's sign-in policy applies to the session that consents.
    if (dto.orgId !== ctx.org.id) {
      throw new BadRequestError({
        message: "Switch to the organization this app is connecting to, then allow it again."
      });
    }
    if (ctx.org.rootOrgId !== ctx.org.id) {
      throw new BadRequestError({ message: REFUSAL_MESSAGES[AgentVaultMcpAuthorizationRefusal.SubOrg] });
    }

    const client = await oauthClientService.getResourceClient({ clientId: dto.clientId, redirectUri: dto.redirectUri });
    const found = await $findProxy({
      userId: dto.userId,
      clientOrgId: client.orgId,
      resource: dto.resource,
      orgId: dto.orgId
    });
    if (found.refusal !== null) throw new NotFoundError({ message: NOT_IN_ORG_MESSAGE });
    const { proxy } = found;

    const access = await $getSessionPermission(ctx, proxy.projectId);
    if (!access) {
      throw new NotFoundError({ message: REFUSAL_MESSAGES[AgentVaultMcpAuthorizationRefusal.NotAMember] });
    }
    if (!proxy.mcpEndpointEnabled) {
      throw new BadRequestError({ message: REFUSAL_MESSAGES[AgentVaultMcpAuthorizationRefusal.EndpointOff] });
    }

    // Everything slow happens before core opens its transaction: the key is wrapped by the KMS, possibly remote.
    const sessionId = crypto.nativeCrypto.randomUUID();
    const encryptedSessionLogKey = await wrapSessionLogKey(
      { projectId: proxy.projectId, sessionId, sessionLogKey: generateSessionLogKey() },
      kmsDataKeyService
    );
    const publicUrl = proxy.mcpPublicUrl;

    // Writes only, in core's transaction. The proxy row is read FOR SHARE so its endpoint can't be turned off or moved
    // to another URL between the checks above and the session's insert.
    const recordConsent = async ({
      tx,
      tokenSessionId,
      clientId,
      clientName
    }: {
      tx: Knex;
      tokenSessionId: string;
      clientId: string;
      clientName: string;
    }) => {
      const locked = await agentVaultProxyDAL.findMcpSettingsForShare(proxy.id, tx);
      if (!locked || locked.projectId !== proxy.projectId || locked.mcpPublicUrl !== publicUrl) {
        throw new BadRequestError({
          message:
            "This proxy's MCP URL changed while you were connecting. Add the new URL to the app and connect again."
        });
      }
      if (!locked.mcpEndpointEnabled) {
        throw new BadRequestError({ message: REFUSAL_MESSAGES[AgentVaultMcpAuthorizationRefusal.EndpointOff] });
      }
      await agentVaultSessionDAL.createWithId(
        {
          id: sessionId,
          projectId: proxy.projectId,
          userId: dto.userId,
          actorType: AgentVaultMemberType.User,
          actorName: dto.actorName,
          actorEmail: dto.actorEmail,
          label: null,
          source: AgentVaultSessionSource.OAuth,
          tokenHash: null,
          expiresAt: null,
          encryptedSessionLogKey,
          oauthTokenSessionId: tokenSessionId,
          oauthClientId: clientId,
          oauthClientName: clientName,
          serviceScope: AgentVaultSessionServiceScope.All
        },
        tx
      );
    };

    const consent = await oauthClientService.authorizeResourceConsent({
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
      kind: OauthAuthorizationResource.AgentVaultMcp,
      resourceUrl: toMcpResource(publicUrl),
      recordConsent
    });

    return {
      callbackUrl: consent.callbackUrl,
      sessionId,
      projectId: proxy.projectId,
      proxy: { id: proxy.id, name: proxy.name, publicUrl },
      resourceUrl: toMcpResource(publicUrl),
      client: { ...toMcpAppView({ clientId: consent.clientId, clientName: consent.clientName }), host: client.host }
    };
  };

  return { getAuthorizationRequest, getDenyUrl, submitAuthorization };
};
