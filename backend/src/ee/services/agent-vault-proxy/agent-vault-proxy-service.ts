import { OrgMembershipStatus, ProjectType, TAgentVaultProxies, TAgentVaultSessions } from "@app/db/schemas";
import {
  TAccessBundlePermissionService,
  TAgentVaultAccessService,
  TAgentVaultReach
} from "@app/domains/agent-vault/agent-vault/ce/module";
import { BlockScope, TBlocklistService } from "@app/domains/domains";
import { ReadFrom } from "@app/domains/lib/data-access";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import { sealKnexTransaction } from "@app/domains/lib/transactions";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import { TIdentityService } from "@app/domains/platform/machine-identities/ce/module";
import { TOauthResourceService } from "@app/domains/platform/oauth-server/ce/module";
import { TActorContextService } from "@app/domains/platform/organizations/ce/module";
import {
  ProjectPermissionAgentVaultProxyActions,
  ProjectPermissionAgentVaultSessionActions,
  ProjectPermissionSub,
  TProjectPermissionService
} from "@app/domains/platform/projects/ce/module";
import {
  ResourceAuthMethodType,
  ResourceType,
  TResourceAuthMethodService,
  TResourceTokenService
} from "@app/domains/platform/resource-auth/ce/module";
import { TSessionService } from "@app/domains/platform/user-accounts/ce/module";
import { PgSqlLock } from "@app/keystore/keystore";
import { ActorType } from "@app/lib/auth/actor-types";
import { OauthProductResource } from "@app/lib/auth/oauth";
import {
  BadRequestError,
  ConflictError,
  ForbiddenRequestError,
  InternalServerError,
  NotFoundError,
  UnauthorizedError
} from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { TOrgDALFactory } from "@app/services/org/org-dal";
import { TProjectDALFactory } from "@app/services/project/project-dal";
import { TUserDALFactory } from "@app/services/user/user-dal";

import { TAgentVaultServiceCustomHeaderDALFactory } from "../agent-vault-access-bundle/agent-vault-service-custom-header-dal";
import { TAgentVaultServiceSubstitutionDALFactory } from "../agent-vault-access-bundle/agent-vault-service-substitution-dal";
import { TAgentVaultDelegationDALFactory } from "../agent-vault-delegation/agent-vault-delegation-dal";
import { TAgentVaultGitHubService } from "../agent-vault-github/agent-vault-github-service";
import { pickHookNarrowing } from "../agent-vault-hook/agent-vault-hook-fns";
import {
  getMcpGatewayResource,
  isManagedMcpGateway,
  toMcpGatewayConfig
} from "../agent-vault-mcp-endpoint/agent-vault-mcp-endpoint-fns";
import {
  AGENT_VAULT_SERVICE_MOVED_MESSAGE,
  TAgentVaultOauthServiceFactory
} from "../agent-vault-oauth/agent-vault-oauth-service";
import {
  isInlineTokensOauth,
  isMemberOauthConnectionUsable,
  isMemberProvidedOauth,
  isServiceOauthNotConnected,
  isVariableOauth,
  oauthVariableIdOf,
  toResolvedOauthCredential
} from "../agent-vault-oauth/agent-vault-oauth-token-fns";
import { TAgentVaultOauthConfig, TAgentVaultOauthSecret } from "../agent-vault-oauth/agent-vault-oauth-types";
import { TAgentVaultPersonalValueDALFactory } from "../agent-vault-personal-value/agent-vault-personal-value-dal";
import { TAgentVaultSessionLogConfigDALFactory } from "../agent-vault-session-log/agent-vault-session-log-config-dal";
import { getSessionLogEntitlement } from "../agent-vault-session-log/agent-vault-session-log-license-fns";
import { openSessionLogKey } from "../agent-vault-session-log/agent-vault-session-log-secrets";
import { getEffectiveSessionLogConfig } from "../agent-vault-session-log/agent-vault-session-log-storage-fns";
import { TAgentVaultSessionDALFactory } from "../agent-vault-session/agent-vault-session-dal";
import {
  describeSessionForAudit,
  hashSessionToken,
  isEndedOauthSession
} from "../agent-vault-session/agent-vault-session-fns";
import { TAgentVaultSessionInlineServiceDALFactory } from "../agent-vault-session/agent-vault-session-inline-service-dal";
import {
  inlineServiceDisplayName,
  openInlineServiceSecrets,
  TInlineOauthResolution,
  toInlineServiceFacts,
  toResolvedInlineService,
  withoutShadowedServices
} from "../agent-vault-session/agent-vault-session-inline-service-fns";
import { TAgentVaultSessionInlineSkillDALFactory } from "../agent-vault-session/agent-vault-session-inline-skill-dal";
import { deserializeSkillFiles } from "../agent-vault-skill/agent-vault-skill-fns";
import { TAgentVaultVariableDALFactory } from "../agent-vault-variable/agent-vault-variable-dal";
import { TAgentVaultOauthVariableConfig } from "../agent-vault-variable/agent-vault-variable-types";
import { isUniqueViolation } from "../agent-vault/agent-vault-db-error-fns";
import {
  AgentVaultCredentialType,
  AgentVaultMcpTransport,
  AgentVaultMemberType,
  AgentVaultOauthStatus,
  AgentVaultProxyHosting,
  AgentVaultProxyType,
  AgentVaultServiceType,
  AgentVaultSessionServiceScope,
  AgentVaultSessionSource,
  AgentVaultTrafficPolicy,
  AgentVaultVariableReferenceField,
  TAgentVaultMemberProvidedField,
  toStoredTrafficPolicy,
  toTrafficPolicyView
} from "../agent-vault/agent-vault-enums";
import { toMcpAppView } from "../agent-vault/agent-vault-known-mcp-apps";
import { toResolvedNativeTarget } from "../agent-vault/agent-vault-native-config-schemas";
import { TAgentVaultOwner } from "../agent-vault/agent-vault-owner-fns";
import { agentVaultActorContext } from "../agent-vault/agent-vault-permission";
import { withResolvedResponseMasking } from "../agent-vault/agent-vault-response-masking-schemas";
import { getServiceServerUrl, getServiceTransport } from "../agent-vault/agent-vault-service-type-fns";
import { expandStoredVariableReferences, findStoredVariableIds } from "../agent-vault/agent-vault-variable-fns";
import { generateProxyRootCa, getRootCaFingerprint, parseRootCaCertificate } from "./agent-vault-ca-fns";
import {
  TAgentVaultLiveMcpGateway,
  TAgentVaultProxyDALFactory,
  TAgentVaultProxyWithOrg
} from "./agent-vault-proxy-dal";
import { AGENT_VAULT_MAX_PROXIES_PER_PROJECT, isProxyHealthy, proxyNameTakenMessage } from "./agent-vault-proxy-fns";
import {
  TAgentVaultProxyConfig,
  TAgentVaultProxyScoped,
  TAuthorizeSessionDTO,
  TBootstrapProxyDTO,
  TCreateProxyDTO,
  TGetSessionProxyCaFingerprintsDTO,
  TGetSessionServicesDTO,
  TGetSessionSkillsDTO,
  TRevokeSessionByTokenDTO,
  THeartbeatDTO,
  TListProxiesDTO,
  TProxyByIdDTO,
  TRevokeProxyAccessDTO,
  TProxyRootCa,
  TRefreshCredentialDTO,
  TReportMissingScopesDTO,
  TResolvedService,
  TResolvedServiceHook,
  TResolveSessionDTO,
  TUpdateProxyDTO
} from "./agent-vault-proxy-types";
import { TAgentVaultResolveDALFactory, TResolveServiceRow } from "./agent-vault-resolve-dal";
import {
  buildSessionServicesDocument,
  oauthVariableSignedInOf,
  toBundleServiceFacts,
  toSetPersonalFields
} from "./agent-vault-session-services-fns";

type TPersonalValueResolveRow = Awaited<ReturnType<TAgentVaultPersonalValueDALFactory["findForResolve"]>>[number];

const MCP_GATEWAY_REFUSES_AGENTS_MESSAGE = "This MCP gateway serves apps only. Agents connect through a proxy.";
const PROXY_REFUSES_APPS_MESSAGE = "This proxy serves agents only. Apps connect through an MCP gateway.";

const TOKEN_FOR_COMMAND_MESSAGE: Record<AgentVaultProxyType, string> = {
  [AgentVaultProxyType.Proxy]: "This token belongs to a proxy. Run `infisical agent-vault proxy` with it.",
  [AgentVaultProxyType.McpGateway]:
    "This token belongs to an MCP gateway. Run `infisical agent-vault mcp-gateway` with it."
};

// A proxy's token is only ever used with agent sessions and an MCP gateway's only with apps' sign-ins, so a mix-up is
// a configuration mistake the caller is told about plainly.
const assertServesSelector = (proxy: Pick<TAgentVaultProxies, "type">, selector: "session-token" | "access-token") => {
  if (selector === "session-token" && proxy.type === AgentVaultProxyType.McpGateway) {
    throw new ForbiddenRequestError({
      name: "AgentVaultProxyTypeMismatch",
      message: MCP_GATEWAY_REFUSES_AGENTS_MESSAGE
    });
  }
  if (selector === "access-token" && proxy.type !== AgentVaultProxyType.McpGateway) {
    throw new ForbiddenRequestError({ name: "AgentVaultProxyTypeMismatch", message: PROXY_REFUSES_APPS_MESSAGE });
  }
};

const RESOLVE_REFRESH_BUDGET_MS = 4_000;

type TAgentVaultProxyServiceFactoryDep = {
  agentVaultGitHubService: Pick<
    TAgentVaultGitHubService,
    "readSessionPolicies" | "readSessionCredential" | "recordSessionRevocation" | "revokeSessionCredential"
  >;
  agentVaultProxyDAL: TAgentVaultProxyDALFactory;
  agentVaultResolveDAL: Pick<
    TAgentVaultResolveDALFactory,
    | "findResolvableServices"
    | "findOwnerMcpServices"
    | "findSessionSkills"
    | "findReachableBundles"
    | "findHooks"
    | "findSessionMetadata"
  >;
  agentVaultServiceCustomHeaderDAL: Pick<TAgentVaultServiceCustomHeaderDALFactory, "findByServiceIds">;
  agentVaultServiceSubstitutionDAL: Pick<TAgentVaultServiceSubstitutionDALFactory, "findByServiceIds">;
  agentVaultVariableDAL: Pick<TAgentVaultVariableDALFactory, "findValuesForResolve" | "findOauthForResolve">;
  agentVaultPersonalValueDAL: Pick<TAgentVaultPersonalValueDALFactory, "findForResolve">;
  agentVaultSessionDAL: Pick<
    TAgentVaultSessionDALFactory,
    | "findByTokenHash"
    | "findByTokenHashOnPrimary"
    | "findByOauthTokenSessionId"
    | "revokeIfActive"
    | "findByIdOnPrimary"
    | "findForList"
    | "transaction"
  >;
  agentVaultSessionInlineServiceDAL: Pick<
    TAgentVaultSessionInlineServiceDALFactory,
    "findBySessionId" | "deleteSecretsBySessionId"
  >;
  agentVaultSessionInlineSkillDAL: Pick<
    TAgentVaultSessionInlineSkillDALFactory,
    "findWithFilesBySessionId" | "deleteFilesBySessionId"
  >;
  agentVaultDelegationDAL: Pick<TAgentVaultDelegationDALFactory, "identityCoversUser">;
  agentVaultSessionLogConfigDAL: Pick<TAgentVaultSessionLogConfigDALFactory, "findOne" | "findByProjectIdFromPrimary">;
  orgDAL: Pick<TOrgDALFactory, "findEffectiveOrgMembership">;
  projectDAL: Pick<TProjectDALFactory, "findById">;
  userDAL: Pick<TUserDALFactory, "findById">;
  machineIdentityService: Pick<TIdentityService, "findById">;
  projectPermissionService: Pick<TProjectPermissionService, "getProjectPermission">;
  accessBundlePermissionService: Pick<TAccessBundlePermissionService, "getAccessBundlePermission" | "intersectReach">;
  actorContextService: Pick<TActorContextService, "forPrincipal">;
  kmsDataKeyService: TKmsDataKeyService;
  licenseService: TLicenseService;
  agentVaultAccessService: Pick<TAgentVaultAccessService, "assertCanBroker">;
  resourceAuthMethodService: Pick<TResourceAuthMethodService, "findMethod" | "within">;
  resourceTokenService: Pick<TResourceTokenService, "issueAccessToken">;
  agentVaultOauthService: Pick<TAgentVaultOauthServiceFactory, "refreshServiceToken" | "reportMissingScopes">;
  oauthResourceService: Pick<TOauthResourceService, "verifyResourceAccessToken">;
  sessionService: Pick<TSessionService, "markSessionUsed">;
  blocklistService: Pick<TBlocklistService, "findBlock">;
};

export type TAgentVaultProxyServiceFactory = ReturnType<typeof agentVaultProxyServiceFactory>;

// A session on a user's behalf uses that user's personal values, never those of the identity that owns it. Called only
// after the session is authorized, which refuses one whose owner or user is gone.
const personalValuesOwner = (
  session: Pick<TAgentVaultSessions, "userId" | "identityId" | "onBehalfOfUserId">
): TAgentVaultOwner => {
  if (session.onBehalfOfUserId) return { userId: session.onBehalfOfUserId };
  if (session.userId) return { userId: session.userId };
  return { identityId: session.identityId! };
};

// Opens each variable at most once per resolve. An id with no row stays as text, and the service that used it is
// recorded so one log line can name every service affected.
const createVariableLookup = (
  rows: { id: string; encryptedValue: Buffer }[],
  decryptValue: (encryptedValue: Buffer) => string
) => {
  const encrypted = new Map(rows.map((row) => [row.id, row.encryptedValue]));
  const opened = new Map<string, string>();
  const unresolvedServiceIds = new Set<string>();
  const valueOfFor = (serviceId: string) => (variableId: string) => {
    const encryptedValue = encrypted.get(variableId);
    if (!encryptedValue) {
      unresolvedServiceIds.add(serviceId);
      return undefined;
    }
    let value = opened.get(variableId);
    if (value === undefined) {
      value = decryptValue(encryptedValue);
      opened.set(variableId, value);
    }
    return value;
  };
  return { valueOfFor, unresolvedServiceIds };
};

export const agentVaultProxyServiceFactory = ({
  agentVaultGitHubService,
  agentVaultProxyDAL,
  agentVaultResolveDAL,
  agentVaultServiceCustomHeaderDAL,
  agentVaultServiceSubstitutionDAL,
  agentVaultVariableDAL,
  agentVaultPersonalValueDAL,
  agentVaultSessionDAL,
  agentVaultSessionInlineServiceDAL,
  agentVaultSessionInlineSkillDAL,
  agentVaultDelegationDAL,
  agentVaultSessionLogConfigDAL,
  orgDAL,
  projectDAL,
  userDAL,
  machineIdentityService,
  projectPermissionService,
  accessBundlePermissionService,
  actorContextService,
  kmsDataKeyService,
  licenseService,
  agentVaultAccessService,
  resourceAuthMethodService,
  resourceTokenService,
  agentVaultOauthService,
  oauthResourceService,
  sessionService,
  blocklistService
}: TAgentVaultProxyServiceFactoryDep) => {
  const toConfig = (proxy: TAgentVaultProxies): TAgentVaultProxyConfig => ({
    trafficPolicy: toStoredTrafficPolicy(proxy.trafficPolicy as AgentVaultTrafficPolicy),
    allowedHosts: proxy.allowedHosts ?? null,
    pollInterval: proxy.pollInterval,
    mcp: toMcpGatewayConfig(proxy)
  });

  const toMemberView = (proxy: TAgentVaultProxies) => ({
    id: proxy.id,
    name: proxy.name,
    description: proxy.description ?? null,
    heartbeat: proxy.heartbeat ?? null,
    isHealthy: isProxyHealthy(proxy),
    rootCaFingerprint: proxy.rootCaFingerprint ?? null,
    rootCaExpiresAt: proxy.rootCaExpiresAt ?? null
  });

  const toAdminView = (proxy: TAgentVaultProxies) => {
    const { mcp, ...config } = toConfig(proxy);
    return {
      ...toMemberView(proxy),
      ...config,
      trafficPolicy: toTrafficPolicyView(config.trafficPolicy),
      createdAt: proxy.createdAt
    };
  };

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

  const $findProxyOr404 = async ({ projectId, proxyId }: { projectId: string; proxyId: string }) => {
    const proxy = await agentVaultProxyDAL.findByIdInProject({
      id: proxyId,
      projectId,
      type: AgentVaultProxyType.Proxy
    });
    if (!proxy) throw new NotFoundError({ message: `Proxy with ID '${proxyId}' not found` });
    return proxy;
  };

  // A managed MCP gateway has no token (tokenVersion 0, which no token is issued at), and is refused here too, so no proxy
  // token can ever act as one.
  const getProxyForAuth = async (proxyId: string) => {
    const proxy = await agentVaultProxyDAL.findByIdWithOrg(proxyId);
    return proxy && proxy.hosting === AgentVaultProxyHosting.Managed ? undefined : proxy;
  };

  const $sealRootCaKey = async (projectId: string, privateKey: string) => {
    const { encryptor } = await kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.SecretManager,
      projectId
    });
    return encryptor({ plainText: Buffer.from(privateKey) }).cipherTextBlob;
  };

  const $openRootCa = async (proxy: TAgentVaultProxies): Promise<TProxyRootCa | null> => {
    if (!proxy.rootCaCertificate || !proxy.encryptedRootCaPrivateKey) return null;
    const { decryptor } = await kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.SecretManager,
      projectId: proxy.projectId
    });
    return {
      certificate: proxy.rootCaCertificate,
      privateKey: decryptor({ cipherTextBlob: proxy.encryptedRootCaPrivateKey }).toString()
    };
  };

  // Key generation is CPU-bound and the KMS may be remote, so a CA is always made before any write. Create and
  // rotate record its fingerprint too, so it can be pinned before any start; a start serving another CA replaces it.
  const $newRootCa = async (projectId: string) => {
    const generated = await generateProxyRootCa();
    return {
      privateKey: generated.privateKey,
      stored: {
        rootCaCertificate: generated.certificate,
        encryptedRootCaPrivateKey: await $sealRootCaKey(projectId, generated.privateKey)
      },
      reported: {
        rootCaFingerprint: generated.fingerprint,
        rootCaExpiresAt: generated.expiresAt
      }
    };
  };

  // Every proxy created or rotated gets a CA. Only proxies enrolled before that reach the fill-in path, and
  // several of their starts can race: storeRootCaIfMissing lets one win and the rest read its CA back. A
  // rotation can also land while the CA is being made, and its CA must never reach the old token.
  // recorded: this call already wrote the fingerprint, so the caller has nothing left to record.
  const $getOrCreateRootCa = async (
    proxy: TAgentVaultProxies
  ): Promise<{ rootCa: TProxyRootCa; recorded: boolean }> => {
    const existing = await $openRootCa(proxy);
    if (existing) return { rootCa: existing, recorded: false };

    const { stored, reported, privateKey } = await $newRootCa(proxy.projectId);
    const filled = await agentVaultProxyDAL.storeRootCaIfMissing(proxy.id, proxy.tokenVersion, {
      ...stored,
      ...reported
    });
    if (filled) return { rootCa: { certificate: stored.rootCaCertificate, privateKey }, recorded: true };

    // Read on the primary, inside a transaction: the replica may not have the winner's CA yet.
    const winner = await agentVaultProxyDAL.transaction((tx) => agentVaultProxyDAL.findById(proxy.id, tx));
    if (!winner) throw new UnauthorizedError({ message: "This proxy no longer exists" });
    if (winner.tokenVersion !== proxy.tokenVersion) {
      throw new UnauthorizedError({ name: "ProxyTokenRejected", message: "This Agent Vault token has been revoked" });
    }
    const opened = await $openRootCa(winner);
    if (!opened) throw new InternalServerError({ message: "Failed to load this proxy's certificate authority" });
    return { rootCa: opened, recorded: false };
  };

  const listProxies = async ({ search, orderBy, orderDirection, limit, offset, ...dto }: TListProxiesDTO) => {
    const { permission } = await $authorize(dto, ProjectPermissionAgentVaultProxyActions.Read);
    // Whoever can change a proxy's settings sees them; everyone else gets the view without them.
    const showsSettings = permission.can({
      action: ProjectPermissionAgentVaultProxyActions.Edit,
      subject: ProjectPermissionSub.AgentVaultProxies
    });
    const { proxies, totalCount } = await agentVaultProxyDAL.findForList({
      projectId: dto.projectId,
      type: AgentVaultProxyType.Proxy,
      search,
      orderBy,
      orderDirection,
      limit,
      offset
    });
    return {
      proxies: proxies.map((proxy) => (showsSettings ? toAdminView(proxy) : toMemberView(proxy))),
      totalCount
    };
  };

  // A proxy started with its own CA reports only that CA's fingerprint, so the certificate Infisical holds is not
  // the one it serves and can't be handed out as if it were.
  const getProxyCa = async ({ projectId, ctx, proxyId }: TProxyByIdDTO) => {
    await $authorize({ projectId, ctx }, ProjectPermissionAgentVaultProxyActions.Read);
    const proxy = await $findProxyOr404({ projectId, proxyId });
    const servesOwnCa = new ConflictError({
      message: `Proxy '${proxy.name}' serves its own certificate authority. Use the certificate you passed to it with --ca-cert.`
    });
    // Rows without a certificate predate stored CAs and proxy tokens. A rotation stores a CA and issues a token.
    if (!proxy.rootCaCertificate) {
      throw new ConflictError({
        message: proxy.rootCaFingerprint
          ? `Proxy '${proxy.name}' was set up before Infisical stored its certificate authority, so it serves the ca.crt in its data directory. To manage the CA from Infisical, rotate the proxy token and restart the proxy with it.`
          : `Proxy '${proxy.name}' has no certificate authority yet. Rotate its proxy token, then start the proxy with the new token.`
      });
    }
    const held = parseRootCaCertificate(proxy.rootCaCertificate);
    if (proxy.rootCaFingerprint && proxy.rootCaFingerprint !== held.fingerprint) throw servesOwnCa;
    return { ca: { certificate: proxy.rootCaCertificate, fingerprint: held.fingerprint, expiresAt: held.expiresAt } };
  };

  const $signProxyToken = (proxyId: string, orgId: string, tokenVersion: number) =>
    resourceTokenService.issueAccessToken({
      resource: { type: ResourceType.AgentVaultProxy, id: proxyId },
      orgId,
      tokenVersion
    });

  const createProxy = async ({ projectId, ctx, name, description, ...settings }: TCreateProxyDTO) => {
    await $authorize({ projectId, ctx }, ProjectPermissionAgentVaultProxyActions.Create);

    const existing = await agentVaultProxyDAL.findOne({ projectId, type: AgentVaultProxyType.Proxy, name });
    if (existing) throw new BadRequestError({ message: proxyNameTakenMessage(AgentVaultProxyType.Proxy, name) });

    const { stored, reported } = await $newRootCa(projectId);
    const rootCa = { ...stored, ...reported };

    const create = () =>
      agentVaultProxyDAL.transaction(async (tx) => {
        // Serialised per project so two creates at once can't both slip under the cap.
        // eslint-disable-next-line @typescript-eslint/no-unsafe-call
        await tx.raw("SELECT pg_advisory_xact_lock(?)", [PgSqlLock.CreateAgentVaultProxy(projectId)]);
        if (
          (await agentVaultProxyDAL.countByProjectId(projectId, AgentVaultProxyType.Proxy, tx)) >=
          AGENT_VAULT_MAX_PROXIES_PER_PROJECT
        ) {
          throw new BadRequestError({
            message: `Agent Vault allows up to ${AGENT_VAULT_MAX_PROXIES_PER_PROJECT} proxies per project. Delete one you no longer use to add another.`
          });
        }
        // tokenVersion starts at 1: Revoke Access only counts a resource as revocable once it is above 0.
        const created = await agentVaultProxyDAL.create(
          {
            projectId,
            type: AgentVaultProxyType.Proxy,
            name,
            description,
            trafficPolicy: toStoredTrafficPolicy(settings.trafficPolicy ?? AgentVaultTrafficPolicy.AnyHost),
            allowedHosts: settings.allowedHosts ?? null,
            pollInterval: settings.pollInterval ?? 60,
            tokenVersion: 1,
            ...rootCa
          },
          tx
        );

        await resourceAuthMethodService.within(sealKnexTransaction(tx)).bind({
          resource: { type: ResourceType.AgentVaultProxy, id: created.id },
          authMethod: { method: ResourceAuthMethodType.Token }
        });

        const withOrg = await agentVaultProxyDAL.findByIdWithOrg(created.id, tx);
        if (!withOrg) throw new InternalServerError({ message: "Failed to create the proxy" });
        return withOrg;
      });

    let proxy;
    try {
      proxy = await create();
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new BadRequestError({ message: proxyNameTakenMessage(AgentVaultProxyType.Proxy, name) });
      }
      throw err;
    }

    return { proxy: toAdminView(proxy), proxyToken: $signProxyToken(proxy.id, proxy.orgId, proxy.tokenVersion) };
  };

  // One UPDATE bumps tokenVersion and swaps the CA, so no token ever pairs with the wrong CA. Two rotations at
  // once queue on the row lock, and each response carries the version and CA its own UPDATE returned.
  const rotateProxyToken = async ({ projectId, ctx, proxyId }: TProxyByIdDTO) => {
    await $authorize({ projectId, ctx }, ProjectPermissionAgentVaultProxyActions.IssueToken);
    const proxy = await $findProxyOr404({ projectId, proxyId });

    const { stored, reported } = await $newRootCa(proxy.projectId);
    // The fingerprint is the only record that a proxy serves its own CA, and its next start reports that CA again.
    // Overwriting it here would make the CA download hand out the new CA, which the proxy never serves. A row with no
    // certificate predates stored CAs, and its next start serves the CA stored here.
    const servesOwnCa =
      Boolean(proxy.rootCaCertificate && proxy.rootCaFingerprint) &&
      proxy.rootCaFingerprint !== getRootCaFingerprint(proxy.rootCaCertificate as string);

    const rotated = await agentVaultProxyDAL.transaction(async (tx) => {
      const updated = await agentVaultProxyDAL.updateById(
        proxy.id,
        {
          $incr: { tokenVersion: 1 },
          heartbeat: null,
          heartbeatTTL: null,
          ...stored,
          ...(servesOwnCa ? {} : reported)
        },
        tx
      );
      if (!updated) throw new NotFoundError({ message: `Proxy with ID '${proxyId}' not found` });
      const withOrg = await agentVaultProxyDAL.findByIdWithOrg(proxy.id, tx);
      if (!withOrg) throw new NotFoundError({ message: `Proxy with ID '${proxyId}' not found` });
      return withOrg;
    });

    return {
      proxy: toAdminView(rotated),
      proxyToken: $signProxyToken(rotated.id, rotated.orgId, rotated.tokenVersion)
    };
  };

  const updateProxy = async ({ projectId, ctx, proxyId, name, ...settings }: TUpdateProxyDTO) => {
    await $authorize({ projectId, ctx }, ProjectPermissionAgentVaultProxyActions.Edit);
    const proxy = await $findProxyOr404({ projectId, proxyId });

    if (name && name !== proxy.name) {
      const existing = await agentVaultProxyDAL.findOne({ projectId, type: AgentVaultProxyType.Proxy, name });
      if (existing) throw new BadRequestError({ message: proxyNameTakenMessage(AgentVaultProxyType.Proxy, name) });
    }

    try {
      const updated = await agentVaultProxyDAL.updateById(proxy.id, {
        name,
        ...settings,
        ...(settings.trafficPolicy && { trafficPolicy: toStoredTrafficPolicy(settings.trafficPolicy) })
      });
      return toAdminView(updated);
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new BadRequestError({ message: proxyNameTakenMessage(AgentVaultProxyType.Proxy, name ?? proxy.name) });
      }
      throw err;
    }
  };

  const deleteProxy = async ({ projectId, ctx, proxyId }: TProxyByIdDTO) => {
    await $authorize({ projectId, ctx }, ProjectPermissionAgentVaultProxyActions.Delete);
    const proxy = await $findProxyOr404({ projectId, proxyId });
    await agentVaultProxyDAL.deleteById(proxy.id);
    return { id: proxy.id, name: proxy.name };
  };

  const revokeProxyAccess = async ({ projectId, ctx, proxyId }: TRevokeProxyAccessDTO) => {
    await $authorize({ projectId, ctx }, ProjectPermissionAgentVaultProxyActions.Revoke);
    const proxy = await $findProxyOr404({ projectId, proxyId });
    const resource = { type: ResourceType.AgentVaultProxy, id: proxy.id };
    const method = await resourceAuthMethodService.findMethod(resource);
    if (!method) throw new NotFoundError({ message: "Agent Vault proxy has no auth method configured" });
    // The proxy owns its tokenVersion: bumping it here invalidates the JWT it holds, and dropping the unused enrollment
    // token in the same transaction stops it from enrolling again.
    await agentVaultProxyDAL.transaction(async (tx) => {
      await resourceAuthMethodService.within(sealKnexTransaction(tx)).dropPendingTokens(resource);
      await agentVaultProxyDAL.updateById(
        proxy.id,
        { $incr: { tokenVersion: 1 }, heartbeat: null, heartbeatTTL: null },
        tx
      );
    });
    return toAdminView({ ...proxy, heartbeat: null });
  };

  // Every proxy and MCP gateway calls this on start. A proxy serving its own CA reports it and gets none back; either
  // way the row ends up showing the CA the most recent start serves. An MCP gateway never has a CA: `type` tells the
  // CLI which one its token is for, so a token passed to the wrong command stops at start.
  const bootstrap = async ({ proxyId, tokenVersion, servedCaCertificate, type }: TBootstrapProxyDTO) => {
    const proxy = await agentVaultProxyDAL.findByIdWithOrg(proxyId);
    if (!proxy) throw new UnauthorizedError({ message: "This proxy no longer exists" });
    // The auth check ran on an earlier read; a rotation landing in between must not hand the old token the new CA.
    if (proxy.tokenVersion !== tokenVersion) {
      throw new UnauthorizedError({ name: "ProxyTokenRejected", message: "This Agent Vault token has been revoked" });
    }

    // Refused before any CA work, so a token passed to the wrong command writes nothing. A released CLI sends no type,
    // but only `proxy --ca-cert` sends a served CA, which an MCP gateway never has.
    const isWrongCommand =
      (type !== undefined && type !== proxy.type) ||
      (proxy.type === AgentVaultProxyType.McpGateway && Boolean(servedCaCertificate));
    if (isWrongCommand) {
      throw new ForbiddenRequestError({
        name: "AgentVaultProxyTypeMismatch",
        message: TOKEN_FOR_COMMAND_MESSAGE[proxy.type as AgentVaultProxyType]
      });
    }

    if (proxy.type === AgentVaultProxyType.McpGateway) {
      return {
        proxyId: proxy.id,
        name: proxy.name,
        type: AgentVaultProxyType.McpGateway,
        config: toConfig(proxy),
        rootCa: null
      };
    }

    const servedCa = servedCaCertificate ? parseRootCaCertificate(servedCaCertificate) : null;
    const infisicalCa = servedCa ? null : await $getOrCreateRootCa(proxy);
    const reported = servedCa ?? parseRootCaCertificate((infisicalCa as { rootCa: TProxyRootCa }).rootCa.certificate);

    // Tied to the checked version, so a start whose token was rotated in between can't overwrite the rotation.
    if (!infisicalCa?.recorded && proxy.rootCaFingerprint !== reported.fingerprint) {
      const [recorded] = await agentVaultProxyDAL.update(
        { id: proxy.id, tokenVersion },
        { rootCaFingerprint: reported.fingerprint, rootCaExpiresAt: reported.expiresAt }
      );
      if (!recorded) {
        throw new UnauthorizedError({
          name: "ProxyTokenRejected",
          message: "This Agent Vault token has been revoked"
        });
      }
    }

    return {
      proxyId: proxy.id,
      name: proxy.name,
      type: AgentVaultProxyType.Proxy,
      config: toConfig(proxy),
      rootCa: infisicalCa?.rootCa
    };
  };

  const heartbeat = async ({ proxyId, tokenVersion }: THeartbeatDTO) => {
    // The auth check ran on an earlier read, so a revoke or rotation landing in between leaves no row to update.
    const proxy = await agentVaultProxyDAL.recordHeartbeat(proxyId, tokenVersion);
    if (!proxy) {
      throw new UnauthorizedError({ name: "ProxyTokenRejected", message: "This Agent Vault token has been revoked" });
    }
    return { config: toConfig(proxy) };
  };

  const $decryptCredential = (
    row: {
      credentialType: string;
      credentialConfig: unknown;
      encryptedCredential: Buffer | null;
      memberProvidedFields: string[] | null;
    },
    decryptor: ((input: { cipherTextBlob: Buffer }) => Buffer) | null
  ): TResolvedService["credential"] => {
    const config = (row.credentialConfig ?? {}) as Record<string, string>;
    // The sealed half of a sign-in left to members, or of a service not signed in yet, is the client's secret, never a
    // token. $applyPersonalValues fills in the member's own token, and an OAuth variable's token is read from the
    // variable.
    if (
      row.credentialType === AgentVaultCredentialType.Passthrough ||
      !row.encryptedCredential ||
      isMemberProvidedOauth(row) ||
      isVariableOauth(row) ||
      isServiceOauthNotConnected(row)
    ) {
      return { type: AgentVaultCredentialType.Passthrough };
    }
    if (!decryptor) throw new InternalServerError({ message: "Failed to resolve the session's credentials" });

    const secret = JSON.parse(decryptor({ cipherTextBlob: row.encryptedCredential }).toString("utf-8")) as Record<
      string,
      string
    >;

    if (row.credentialType === AgentVaultCredentialType.Bearer) {
      return {
        type: AgentVaultCredentialType.Bearer,
        headerName: config.headerName,
        headerPrefix: config.headerPrefix,
        value: secret.value
      };
    }
    if (row.credentialType === AgentVaultCredentialType.OAuth) {
      return toResolvedOauthCredential(row.credentialConfig as TAgentVaultOauthConfig, secret.accessToken);
    }
    if (row.credentialType === AgentVaultCredentialType.SshKey) {
      return {
        type: AgentVaultCredentialType.SshKey,
        username: secret.username,
        privateKey: secret.privateKey,
        ...(secret.certificate ? { certificate: secret.certificate } : {})
      };
    }
    if (row.credentialType !== AgentVaultCredentialType.Basic) {
      throw new InternalServerError({ message: `Unknown credential type '${row.credentialType}'` });
    }
    return { type: AgentVaultCredentialType.Basic, username: secret.username ?? "", password: secret.password ?? "" };
  };

  // The ids come out of the decrypted fields rather than the reference rows, so a service saved mid-poll can
  // never leave the two describing different versions of a field. An id with nothing behind it stays as text:
  // dropping the service instead would also drop its method and path restrictions.
  const $expandVariableReferences = async ({
    sessionId,
    projectId,
    services,
    decryptValue
  }: {
    sessionId: string;
    projectId: string;
    services: TResolvedService[];
    decryptValue: (encryptedValue: Buffer) => string;
  }): Promise<TResolvedService[]> => {
    // An OAuth token is issued by the provider, never typed, so it holds no reference to expand.
    const sealedTextsOf = ({ credential, customHeaders, substitutions }: TResolvedService) => [
      ...(credential.type === AgentVaultCredentialType.Bearer && !credential.source ? [credential.value] : []),
      ...(credential.type === AgentVaultCredentialType.Basic ? [credential.username, credential.password] : []),
      ...customHeaders.map((header) => header.value),
      ...substitutions.map((substitution) => substitution.value)
    ];

    const variableIds = [
      ...new Set(services.flatMap((service) => sealedTextsOf(service).flatMap(findStoredVariableIds)))
    ];
    if (!variableIds.length) return services;

    // The lookup is scoped to the session's project, so a stored id never reaches another org's variable.
    const { valueOfFor, unresolvedServiceIds } = createVariableLookup(
      await agentVaultVariableDAL.findValuesForResolve({ variableIds, projectId, owner: null }),
      decryptValue
    );

    const expanded = services.map((service) => {
      const valueOf = valueOfFor(service.id);
      const expand = (text: string) => expandStoredVariableReferences(text, valueOf);

      let { credential } = service;
      if (credential.type === AgentVaultCredentialType.Bearer && !credential.source) {
        credential = { ...credential, value: expand(credential.value) };
      }
      // A typed username is trimmed on save, and a username can't start or end with a space (RFC 8265), so one a
      // variable fills in is trimmed too. Every other field keeps its spaces, as it does when typed.
      if (credential.type === AgentVaultCredentialType.Basic) {
        credential = {
          ...credential,
          username: expand(credential.username).trim(),
          password: expand(credential.password)
        };
      }

      return {
        ...service,
        credential,
        customHeaders: service.customHeaders.map((header) => ({ ...header, value: expand(header.value) })),
        substitutions: service.substitutions.map((substitution) => ({
          ...substitution,
          value: expand(substitution.value)
        }))
      };
    });

    if (unresolvedServiceIds.size) {
      logger.error(
        `agentVaultResolve: stored variable reference with no variable [sessionId=${sessionId}] [serviceIds=${[...unresolvedServiceIds].join(",")}]`
      );
    }
    return expanded;
  };

  /**
   * A member-provided field comes from what the session's owner saved for the service, or, on a user's behalf, what
   * that user saved, expanded against their own personal variables only, after the admin's fields were expanded
   * against the global ones: a value is never expanded twice. If they haven't set every field the admin leaves to them,
   * the service goes out flagged and without a credential, so the proxy refuses it instead of sending a half-built one.
   */
  const $applyPersonalValues = async ({
    sessionId,
    projectId,
    owner,
    rows,
    services,
    personalValueRows,
    refreshedOauth,
    decryptValue,
    decryptJson
  }: {
    sessionId: string;
    projectId: string;
    owner: TAgentVaultOwner;
    rows: TResolveServiceRow[];
    services: TResolvedService[];
    personalValueRows: TPersonalValueResolveRow[];
    // A member's OAuth token resolve refreshed within its budget, by service.
    refreshedOauth: Map<string, { credential: TResolvedService["credential"]; status: AgentVaultOauthStatus }>;
    decryptValue: (encryptedValue: Buffer) => string;
    decryptJson: (encrypted: Buffer) => unknown;
  }): Promise<TResolvedService[]> => {
    const rowById = new Map(rows.map((row) => [row.id, row]));
    const memberFieldsOf = (serviceId: string) =>
      (rowById.get(serviceId)?.memberProvidedFields ?? []) as TAgentVaultMemberProvidedField[];

    const serviceIds = services.filter((service) => memberFieldsOf(service.id).length).map((service) => service.id);
    if (!serviceIds.length) return services;

    // A member's OAuth connection holds tokens the provider issued, so like a shared one it is never expanded.
    const oauthByService = new Map(
      personalValueRows.filter((row) => row.oauthConfig).map((row) => [row.serviceId, row])
    );

    // Stored text per service, then per field, with personal variable references still as ids.
    const stored = new Map<string, Map<string, string>>();
    personalValueRows.forEach((row) => {
      if (row.oauthConfig) return;
      const fields = stored.get(row.serviceId) ?? new Map<string, string>();
      fields.set(row.field, (decryptJson(row.encryptedValue) as { value: string }).value);
      stored.set(row.serviceId, fields);
    });

    const variableIds = [
      ...new Set([...stored.values()].flatMap((fields) => [...fields.values()].flatMap(findStoredVariableIds)))
    ];
    const { valueOfFor, unresolvedServiceIds } = createVariableLookup(
      await agentVaultVariableDAL.findValuesForResolve({ variableIds, projectId, owner }),
      decryptValue
    );

    const missing = (service: TResolvedService): TResolvedService => ({
      ...service,
      credential: { type: AgentVaultCredentialType.Passthrough },
      personalValuesMissing: true
    });

    const resolved = services.map((service): TResolvedService => {
      const memberFields = memberFieldsOf(service.id);
      if (!memberFields.length) return service;

      // A login that died reads as not set up: the proxy refuses the service rather than sending a token the
      // provider has already refused, and a token authorized for another server is refused the same way.
      const row = rowById.get(service.id)!;
      if (isMemberProvidedOauth(row)) {
        const connection = oauthByService.get(service.id);
        const refreshed = refreshedOauth.get(service.id);
        if (!connection || !isMemberOauthConnectionUsable(row, connection.oauthConfig, refreshed?.status)) {
          return missing(service);
        }
        return {
          ...service,
          credential:
            refreshed?.credential ??
            toResolvedOauthCredential(
              connection.oauthConfig as TAgentVaultOauthConfig,
              (decryptJson(connection.encryptedValue) as TAgentVaultOauthSecret).accessToken
            )
        };
      }

      const fields = stored.get(service.id);
      if (!fields || memberFields.some((field) => !fields.has(field))) return missing(service);

      const valueOf = valueOfFor(service.id);
      const personalValue = (field: TAgentVaultMemberProvidedField) =>
        expandStoredVariableReferences(fields.get(field) ?? "", valueOf);

      const config = (row.credentialConfig ?? {}) as Record<string, string>;
      if (row.credentialType === AgentVaultCredentialType.Bearer) {
        return {
          ...service,
          credential: {
            type: AgentVaultCredentialType.Bearer,
            headerName: config.headerName,
            headerPrefix: config.headerPrefix,
            value: personalValue(AgentVaultVariableReferenceField.CredentialValue)
          }
        };
      }

      const adminHalves =
        service.credential.type === AgentVaultCredentialType.Basic
          ? service.credential
          : { username: "", password: "" };
      return {
        ...service,
        credential: {
          type: AgentVaultCredentialType.Basic,
          // Trimmed for the same reason as an admin's username a variable fills in.
          username: memberFields.includes(AgentVaultVariableReferenceField.CredentialUsername)
            ? personalValue(AgentVaultVariableReferenceField.CredentialUsername).trim()
            : adminHalves.username,
          password: memberFields.includes(AgentVaultVariableReferenceField.CredentialValue)
            ? personalValue(AgentVaultVariableReferenceField.CredentialValue)
            : adminHalves.password
        }
      };
    });

    if (unresolvedServiceIds.size) {
      logger.error(
        `agentVaultResolve: stored personal variable reference with no variable [sessionId=${sessionId}] [serviceIds=${[...unresolvedServiceIds].join(",")}]`
      );
    }
    return resolved;
  };

  // The user a session was started on behalf of has to still be in the org and in Agent Vault, and the delegation of the
  // identity that owns the session has to still cover them. Read on every resolve, so taking any of them away ends the
  // session on the proxy's next poll. Returns what the user reaches (null for every bundle), since the session reaches
  // only what both the identity and the user reach.
  const $getOnBehalfOfUserReach = async ({
    projectId,
    orgId,
    identityId,
    userId
  }: {
    projectId: string;
    orgId: string;
    identityId: string | null;
    userId: string | null;
  }): Promise<TAgentVaultReach> => {
    const refused = () =>
      new UnauthorizedError({
        message: "The machine identity that owns this session is no longer allowed to act on behalf of its user"
      });
    if (!identityId || !userId) throw refused();

    const orgMembership = await orgDAL.findEffectiveOrgMembership({
      actorType: ActorType.USER,
      actorId: userId,
      orgId,
      status: OrgMembershipStatus.Accepted
    });
    if (!orgMembership?.isActive) throw refused();

    let reach: TAgentVaultReach;
    try {
      const userCtx = await agentVaultActorContext(
        { actorContextService, userDAL, machineIdentityService },
        { actor: { type: ActorType.USER, id: userId }, orgId }
      );
      const { permission, accessBundleIds, grantedServiceIds, grantedSkillIds } =
        await accessBundlePermissionService.getAccessBundlePermission({ actor: userCtx, projectId });
      if (
        !permission.can({
          action: ProjectPermissionAgentVaultSessionActions.Read,
          subject: ProjectPermissionSub.AgentVaultSessions
        })
      ) {
        throw refused();
      }
      reach = { accessBundleIds, grantedServiceIds, grantedSkillIds };
    } catch (error) {
      if (error instanceof PermissionDeniedError && error.name === "ProjectMembershipNotFound") throw refused();
      throw error;
    }

    if (!(await agentVaultDelegationDAL.identityCoversUser({ projectId, identityId, userId }))) {
      throw refused();
    }

    return reach;
  };

  // Shared by the proxy's session routes and the CLI's skills fetch, so none of them can reach a bundle, service or skill
  // resolve would not. Returns what the session reaches now, null for every bundle: its owner's reach, and on a user's
  // behalf only what the user reaches the same way. Also whether the owner may still send inline services and inline
  // skills, which each need to be delivered.
  const $authorizeSessionOwner = async (session: TAgentVaultSessions, orgId: string) => {
    if (session.revokedAt) throw new UnauthorizedError({ message: "This session has been revoked" });
    if (session.expiresAt && session.expiresAt <= new Date()) {
      throw new UnauthorizedError({ message: "This session has expired" });
    }
    // The actor columns are SET NULL so the row outlives its owner for history. A null id must not reach the
    // lookups below: knex compiles `where col = null` to `IS NULL`, which matches every user row and made an
    // ownerless session resolve as an admin.
    if (!session.userId && !session.identityId) {
      throw new UnauthorizedError({ message: "The identity this session belonged to has been deleted" });
    }
    if (isEndedOauthSession(session)) {
      throw new UnauthorizedError({ message: "This app's sign-in has ended. Sign in again." });
    }
    // The name marks an on-behalf-of session, even after deleting the user nulls its id.
    const onBehalfOf =
      session.onBehalfOfUserName != null
        ? {
            reach: await $getOnBehalfOfUserReach({
              projectId: session.projectId,
              orgId,
              identityId: session.identityId ?? null,
              userId: session.onBehalfOfUserId ?? null
            })
          }
        : null;

    const actor = session.userId
      ? { type: ActorType.USER as const, id: session.userId }
      : { type: ActorType.IDENTITY as const, id: session.identityId! };

    // Deactivation writes isActive on the org-scope membership row, which getProjectPermission never reads.
    const orgMembership = await orgDAL.findEffectiveOrgMembership({
      actorType: actor.type,
      actorId: actor.id,
      orgId,
      status: OrgMembershipStatus.Accepted
    });
    if (!orgMembership?.isActive) {
      throw new UnauthorizedError({
        message: "The identity this session belongs to is no longer active in this organization"
      });
    }

    // A session is not an access token, so the token check never sees it. Read from the primary, as that check does,
    // so a disable stops the identity's sessions at once; enabling it lets them resolve again. The actor context
    // below reuses this read.
    const ownerIdentity =
      actor.type === ActorType.IDENTITY
        ? ((await machineIdentityService.findById(actor.id, { readFrom: ReadFrom.Primary })) ?? null)
        : undefined;
    if (ownerIdentity?.isDisabled) {
      throw new UnauthorizedError({
        message: "The machine identity this session belongs to is disabled. Ask an admin to enable it."
      });
    }

    // The role is re-derived here, never trusted from mint, and it has to be a live role: a time-limited one
    // leaves its row behind when it lapses. No sign-in method here (the session row stores none), so the org's
    // sign-in policy isn't applied.
    let actorReach: TAgentVaultReach;
    let canUseInlineServices: boolean;
    let canUseInlineSkills: boolean;
    try {
      const actorCtx = await agentVaultActorContext(
        { actorContextService, userDAL, machineIdentityService },
        { actor, orgId, identity: ownerIdentity }
      );
      const { permission, accessBundleIds, grantedServiceIds, grantedSkillIds } =
        await accessBundlePermissionService.getAccessBundlePermission(
          { actor: actorCtx, projectId: session.projectId },
          session.githubDelegation ? { readFrom: ReadFrom.Primary } : undefined
        );
      if (
        !permission.can({
          action: ProjectPermissionAgentVaultSessionActions.Read,
          subject: ProjectPermissionSub.AgentVaultSessions
        })
      ) {
        throw new UnauthorizedError({ message: "The role this session's actor held has expired" });
      }
      actorReach = { accessBundleIds, grantedServiceIds, grantedSkillIds };
      canUseInlineServices = permission.can({
        action: ProjectPermissionAgentVaultSessionActions.CreateWithInlineServices,
        subject: ProjectPermissionSub.AgentVaultSessions
      });
      canUseInlineSkills = permission.can({
        action: ProjectPermissionAgentVaultSessionActions.CreateWithInlineSkills,
        subject: ProjectPermissionSub.AgentVaultSessions
      });
    } catch (error) {
      // A 403 reads to the proxy as "Infisical is unreachable", which would keep a removed member's agent
      // running through its grace window.
      if (error instanceof PermissionDeniedError && error.name === "ProjectMembershipNotFound") {
        throw new UnauthorizedError({ message: "The actor no longer has Agent Vault access" });
      }
      throw error;
    }

    return {
      reach: onBehalfOf ? accessBundlePermissionService.intersectReach(actorReach, onBehalfOf.reach) : actorReach,
      ownerCanUseInlineServices: canUseInlineServices,
      ownerCanUseInlineSkills: canUseInlineSkills
    };
  };

  // A session minted a moment ago may not be on the replica yet. Reading the primary on a miss keeps a proxy from
  // refusing the new session, and remembering the refusal, while the replica catches up. The rows minted with the
  // session are just as new, so onPrimary sends the reads for them to the primary too.
  const $findSessionByToken = async (sessionToken: string) => {
    const tokenHash = hashSessionToken(sessionToken);
    const fromReplica = await agentVaultSessionDAL.findByTokenHash(tokenHash);
    // GitHub policy mismatches revoke the upstream token. Keep the service reads off lagging replicas.
    if (fromReplica) return { session: fromReplica, onPrimary: Boolean(fromReplica.githubDelegation) };
    const fromPrimary = await agentVaultSessionDAL.findByTokenHashOnPrimary(tokenHash);
    return { session: fromPrimary, onPrimary: Boolean(fromPrimary) };
  };

  // At an MCP gateway the selector is the access token an app holds for it. Core checks the token (signature,
  // audience = the gateway's URL, org = the gateway's org, the sign-in and its user); this checks the session it belongs
  // to is an MCP session signed in through this gateway, in its project, owned by that user. A session whose gateway was
  // deleted has no gateway id, so no gateway accepts it. Every refusal of the token is a plain 401, which
  // the gateway reads as "sign in again", except that a proxy-type caller gets the 403 AgentVaultProxyTypeMismatch.
  // Never decoded here.
  // The managed MCP gateway runs in this process and passes its row in, read by its route on this request; a self-hosted
  // one is the caller's own row. A proxy token never authenticates as a managed MCP gateway (getProxyForAuth refuses
  // one), so a managed row only ever arrives this way.
  const $findMcpGatewayCaller = async ({
    proxyId,
    managedMcpGateway
  }: Pick<TAuthorizeSessionDTO, "proxyId" | "managedMcpGateway">): Promise<
    TAgentVaultProxyWithOrg | TAgentVaultLiveMcpGateway | undefined
  > => {
    if (managedMcpGateway) return isManagedMcpGateway(managedMcpGateway) ? managedMcpGateway : undefined;
    const proxy = await agentVaultProxyDAL.findByIdWithOrg(proxyId);
    if (!proxy) return undefined;
    assertServesSelector(proxy, "access-token");
    return isManagedMcpGateway(proxy) || !proxy.publicUrl ? undefined : proxy;
  };

  const $authorizeMcpSession = async ({
    proxyId,
    orgId,
    accessToken,
    managedMcpGateway
  }: TAuthorizeSessionDTO & { accessToken: string }) => {
    const proxy = await $findMcpGatewayCaller({ proxyId, managedMcpGateway });
    // A 401 like every other refusal here: the proxy reads a 404 on credential refresh as "service gone".
    if (!proxy || proxy.orgId !== orgId) {
      throw new UnauthorizedError({ message: "This sign-in can't be used at this MCP gateway. Sign in again." });
    }

    const signIn = await oauthResourceService.verifyResourceAccessToken({
      accessToken,
      kind: OauthProductResource.AgentVaultMcp,
      orgId: proxy.orgId,
      resourceUrl: getMcpGatewayResource(proxy)
    });

    // The gateway's own request is what passes the auth plugin, so its blocklist check only ever sees the gateway and
    // the token's user is matched here. Refused while the block lasts, not ended, so the app works again once the block
    // is lifted.
    const block = blocklistService.findBlock({
      orgIds: [signIn.orgId, signIn.rootOrgId],
      userId: signIn.userId,
      email: signIn.userEmail
    });
    if (block) {
      throw new ForbiddenRequestError({
        name: block.scope === BlockScope.User ? "AccountBlocked" : "OrganizationBlocked",
        message: block.message
      });
    }

    void sessionService.markSessionUsed(signIn.tokenSessionId, signIn.sessionLastUsed).catch((error) => {
      logger.warn(error, `Failed to record the use of an OAuth session [sessionId=${signIn.tokenSessionId}]`);
    });

    let onPrimary = false;
    let session = await agentVaultSessionDAL.findByOauthTokenSessionId(signIn.tokenSessionId);
    if (!session) {
      session = await agentVaultSessionDAL.findByOauthTokenSessionId(signIn.tokenSessionId, { onPrimary: true });
      onPrimary = Boolean(session);
    }
    if (
      !session ||
      session.source !== AgentVaultSessionSource.App ||
      session.mcpGatewayId !== proxy.id ||
      session.projectId !== proxy.projectId ||
      !session.userId ||
      session.userId !== signIn.userId
    ) {
      throw new UnauthorizedError({ message: "This sign-in can't be used at this MCP gateway. Sign in again." });
    }

    const { reach } = await $authorizeSessionOwner(session, orgId);
    return {
      session,
      onPrimary,
      proxy,
      reach,
      ownerCanUseInlineServices: false,
      accessTokenExpiresAt: signIn.expiresAt,
      signIn
    };
  };

  const $authorizeSession = async ({
    proxyId,
    orgId,
    sessionToken,
    accessToken,
    managedMcpGateway
  }: TAuthorizeSessionDTO) => {
    if (accessToken) return $authorizeMcpSession({ proxyId, orgId, accessToken, managedMcpGateway });
    if (managedMcpGateway) throw new UnauthorizedError({ message: "Send an access token" });
    if (!sessionToken) throw new UnauthorizedError({ message: "Send a session token or an access token" });

    // The caller's own row: its type is checked before anything about the session is read.
    const proxy: TAgentVaultProxyWithOrg | undefined = await agentVaultProxyDAL.findByIdWithOrg(proxyId);
    if (proxy) assertServesSelector(proxy, "session-token");

    const { session, onPrimary } = await $findSessionByToken(sessionToken);
    if (!session) throw new NotFoundError({ message: "Session not found" });

    // A mismatch is 404, not 403, so a proxy cannot probe another tenant for session ids.
    if (!proxy || proxy.projectId !== session.projectId || proxy.orgId !== orgId) {
      throw new NotFoundError({ message: "Session not found" });
    }

    const { reach, ownerCanUseInlineServices } = await $authorizeSessionOwner(session, orgId);
    return { session, onPrimary, proxy, reach, ownerCanUseInlineServices, accessTokenExpiresAt: null, signIn: null };
  };

  // What a session reaches before inline services: an MCP session every MCP service its owner reaches, read live; any
  // other session its bundles, the services it lists, and the services granted to its owner directly.
  const $findSessionServices = async (
    session: TAgentVaultSessions,
    { reach, onPrimary, serviceId }: { reach: TAgentVaultReach; onPrimary: boolean; serviceId?: string }
  ) => {
    if (session.source !== AgentVaultSessionSource.App) {
      return agentVaultResolveDAL.findResolvableServices({
        sessionId: session.id,
        projectId: session.projectId,
        ...reach,
        serviceId,
        onPrimary
      });
    }
    // Only `all` has a meaning yet. Any other reach gets nothing, so a future `selected` row can't reach everything
    // before resolve learns to read its list.
    if (session.serviceScope !== AgentVaultSessionServiceScope.All) return [];
    return agentVaultResolveDAL.findOwnerMcpServices({
      projectId: session.projectId,
      accessBundleIds: reach.accessBundleIds,
      grantedServiceIds: reach.grantedServiceIds,
      serviceId,
      onPrimary
    });
  };

  // A service added later to the same bundle must not inherit this session's GitHub credential.
  const applyGitHubPolicies = (
    rows: TResolveServiceRow[],
    policies?: Awaited<ReturnType<TAgentVaultGitHubService["readSessionPolicies"]>>
  ) =>
    rows.flatMap((row) => {
      if (row.credentialType !== AgentVaultCredentialType.GitHubApp) return [row];
      const policy = policies?.get(row.id);
      return policy ? [{ ...row, ...policy }] : [];
    });

  /** Resolve services and decrypt their credentials. The proxy's JWT authorizes; the session token is a selector. */
  const $resolveSession = async ({
    proxyId,
    orgId,
    sessionToken,
    accessToken,
    managedMcpGateway,
    hasSessionLogKey,
    supportsResponseMasking = false
  }: TResolveSessionDTO) => {
    const { session, onPrimary, proxy, reach, ownerCanUseInlineServices, accessTokenExpiresAt, signIn } =
      await $authorizeSession({
        proxyId,
        orgId,
        sessionToken,
        accessToken,
        managedMcpGateway
      });
    // After the session check, so a refusal never tells a caller anything about a token that isn't theirs.
    await agentVaultAccessService.assertCanBroker(orgId);

    // Sending inline services takes its own permission, and like a grant it is re-checked on every resolve: an owner who
    // loses it keeps the session's bundle, if it has one, and loses its inline services until they hold it again.
    const { bundleServices: reachableRows, inlineServices: inlineServiceRows } = withoutShadowedServices(
      await $findSessionServices(session, { reach, onPrimary }),
      ownerCanUseInlineServices
        ? await agentVaultSessionInlineServiceDAL.findBySessionId(session.id, { onPrimary })
        : []
    );
    const github = session.githubDelegation
      ? await agentVaultGitHubService.readSessionCredential(session, reachableRows)
      : undefined;
    const rows = applyGitHubPolicies(reachableRows, github?.servicePolicies);

    // The values of whoever the session uses (its owner, or the user it acts for), read once: a member's OAuth
    // connection is refreshed below with the services' own tokens, and every value is applied after expansion.
    const owner = personalValuesOwner(session);
    const personalValueRows = await agentVaultPersonalValueDAL.findForResolve({
      serviceIds: rows.filter((row) => row.memberProvidedFields?.length).map((row) => row.id),
      owner
    });
    const personalOauthConfigs = new Map(
      personalValueRows
        .filter((row) => row.oauthConfig)
        .map((row) => [row.serviceId, row.oauthConfig as TAgentVaultOauthConfig])
    );

    // The OAuth variables the session's services send, read once like the personal values: a variable shared by several
    // services is refreshed once, and each service sends what it holds.
    const liveInlineRows = inlineServiceRows.filter((row) => !row.secretsDeletedAt);
    const oauthVariableRows = await agentVaultVariableDAL.findOauthForResolve({
      variableIds: [
        ...new Set([...rows, ...liveInlineRows].map(oauthVariableIdOf).filter((id): id is string => Boolean(id)))
      ],
      projectId: session.projectId
    });
    const oauthVariableById = new Map(oauthVariableRows.map((row) => [row.id, row]));
    const oauthVariableConnectionOf = (variableId: string) =>
      (oauthVariableById.get(variableId)?.oauthConfig as TAgentVaultOauthVariableConfig | undefined)?.connection ??
      null;

    // A token that expires before the proxy's next poll is refreshed now, which also keeps proxies that can't
    // refresh on their own working. The proxy gives up on resolve after 15 seconds, and one refresh can wait on
    // another's lock and then on a slow provider, so resolve waits for all of them together for a short budget
    // only. A refresh that fails or is still running sends the stored token; one still running finishes in the
    // background and stores its result for the next poll.
    const refreshWithinSeconds = proxy.pollInterval + 60;
    type TRefreshed = { credential: TResolvedService["credential"]; status: AgentVaultOauthStatus };
    // By service, for a service's own tokens, a member's and those sent with the session; by variable for the rest.
    const refreshedCredentials = new Map<string, TRefreshed>();
    const refreshedVariables = new Map<string, TRefreshed>();
    // Services whose refresh was refused because they moved or switched variables: a token refreshed through a
    // sibling must not reach the host this snapshot still holds for them. Only services tried before the one that
    // refreshed are checked; a later one that moved gets the token until the next poll, an accepted window.
    const refusedVariableServices = new Set<string>();
    const isDue = (oauth: Pick<TAgentVaultOauthConfig, "status" | "expiresAt">) =>
      oauth.status !== AgentVaultOauthStatus.NeedsReauthorization &&
      Boolean(oauth.expiresAt) &&
      new Date(oauth.expiresAt!).getTime() <= Date.now() + refreshWithinSeconds * 1000;
    const destinationOf = (row: { hostPattern?: string | null; config?: unknown }) => ({
      hostPattern: row.hostPattern ?? null,
      serverUrl: getServiceServerUrl(row.config)
    });

    type TRefreshTask = { id: string; run: (isCurrent: () => boolean) => Promise<void> };
    const refreshTasks: TRefreshTask[] = [];
    const logRefreshFailure = (error: unknown, label: string, removedMessage?: string) => {
      if (error instanceof ConflictError) {
        logger.info(
          `agentVaultResolve: service moved during its OAuth refresh, sending the stored token until the next poll [sessionId=${session.id}] ${label}`
        );
        return;
      }
      if (error instanceof NotFoundError && removedMessage) {
        logger.info(`agentVaultResolve: ${removedMessage} [sessionId=${session.id}] ${label}`);
        return;
      }
      logger.error(
        error,
        `agentVaultResolve: OAuth refresh failed, sending the stored token [sessionId=${session.id}] ${label}`
      );
    };

    rows.forEach((row) => {
      if (
        row.credentialType !== AgentVaultCredentialType.OAuth ||
        isVariableOauth(row) ||
        isServiceOauthNotConnected(row)
      ) {
        return;
      }
      const memberOauth = isMemberProvidedOauth(row);
      const connection = memberOauth
        ? personalOauthConfigs.get(row.id)
        : (row.credentialConfig as TAgentVaultOauthConfig);
      if (!connection || !isDue(connection)) return;
      refreshTasks.push({
        id: row.id,
        run: (isCurrent) =>
          agentVaultOauthService
            .refreshServiceToken({
              serviceId: row.id,
              projectId: session.projectId,
              ...(memberOauth ? { owner } : {}),
              expiresWithinSeconds: refreshWithinSeconds,
              // The answer pairs this row's host with the credential, so a refreshed one has to be for the same server.
              destination: destinationOf(row)
            })
            .then((refreshed) => {
              if (isCurrent()) refreshedCredentials.set(row.id, refreshed);
            })
            .catch((error) =>
              // The member disconnected, or an admin's edit ended every member's connection, while it ran.
              logRefreshFailure(
                error,
                `[serviceId=${row.id}]${memberOauth ? ` [ownerId=${owner.userId ?? owner.identityId}]` : ""}`,
                memberOauth ? "member's OAuth connection removed during its refresh" : undefined
              )
            )
      });
    });

    liveInlineRows.forEach((row) => {
      if (!isInlineTokensOauth(row) || !isDue(row.credentialConfig as TAgentVaultOauthConfig)) return;
      refreshTasks.push({
        id: row.id,
        run: (isCurrent) =>
          agentVaultOauthService
            .refreshServiceToken({
              serviceId: row.id,
              projectId: session.projectId,
              inline: true,
              expiresWithinSeconds: refreshWithinSeconds,
              destination: destinationOf(row)
            })
            .then((refreshed) => {
              if (isCurrent()) refreshedCredentials.set(row.id, refreshed);
            })
            .catch((error) =>
              logRefreshFailure(
                error,
                `[inlineServiceId=${row.id}]`,
                "session's OAuth tokens deleted during their refresh"
              )
            )
      });
    });

    // Once per variable, through the first service that still points where this snapshot says. Every service using the
    // variable then sends its token, which is the variable's whichever service refreshed it.
    const servicesByVariable = new Map<string, { id: string; hostPattern?: string | null; config?: unknown }[]>();
    [...rows, ...liveInlineRows].forEach((row) => {
      const variableId = oauthVariableIdOf(row);
      if (!variableId) return;
      servicesByVariable.set(variableId, [...(servicesByVariable.get(variableId) ?? []), row]);
    });
    servicesByVariable.forEach((services, variableId) => {
      const connection = oauthVariableConnectionOf(variableId);
      if (!connection || !isDue(connection)) return;
      refreshTasks.push({
        id: `variable:${variableId}`,
        run: async (isCurrent) => {
          for (const service of services) {
            try {
              // eslint-disable-next-line no-await-in-loop
              const refreshed = await agentVaultOauthService.refreshServiceToken({
                serviceId: service.id,
                projectId: session.projectId,
                variableId,
                expiresWithinSeconds: refreshWithinSeconds,
                destination: destinationOf(service)
              });
              if (isCurrent()) refreshedVariables.set(variableId, refreshed);
              return;
            } catch (error) {
              if (!(error instanceof ConflictError)) {
                logRefreshFailure(
                  error,
                  `[variableId=${variableId}] [serviceId=${service.id}]`,
                  "OAuth variable disconnected or deleted during its refresh"
                );
                return;
              }
              refusedVariableServices.add(service.id);
            }
          }
          logger.info(
            `agentVaultResolve: every service using an OAuth variable moved during its refresh, sending the stored token until the next poll [sessionId=${session.id}] [variableId=${variableId}]`
          );
        }
      });
    });

    if (refreshTasks.length) {
      let budgetSpent = false;
      const pending = new Set(refreshTasks.map((task) => task.id));
      const refreshes = refreshTasks.map((task) => task.run(() => !budgetSpent).finally(() => pending.delete(task.id)));

      let budgetTimer: NodeJS.Timeout | undefined;
      await Promise.race([
        Promise.all(refreshes),
        new Promise<void>((resolve) => {
          budgetTimer = setTimeout(resolve, RESOLVE_REFRESH_BUDGET_MS);
        })
      ]);
      clearTimeout(budgetTimer);
      budgetSpent = true;

      if (pending.size) {
        logger.warn(
          `agentVaultResolve: OAuth refresh still running, sending the stored token [sessionId=${session.id}] [serviceIds=${[...pending].join(",")}]`
        );
      }
    }

    // A service sent with a session before hooks were their own resource carries its hook's URL and secret on its row.
    // It keeps checking every request until the session ends, so a running session loses no check at the upgrade.
    const legacyInlineHookRows = liveInlineRows.filter((row) => !row.hookId && row.hookUrl && row.encryptedHookSecret);
    const hookIds = [...new Set([...rows, ...liveInlineRows].flatMap((row) => (row.hookId ? [row.hookId] : [])))];
    const $findHooks = async () => {
      const scope = { hookIds, projectId: session.projectId };
      const found = await agentVaultResolveDAL.findHooks({ ...scope, onPrimary });
      // The services and their hooks can come from different replicas, so a hook missing here may just not have
      // arrived. One missing on the primary too was deleted, and its services go out without it.
      const missing = hookIds.filter((id) => !found.some((hook) => hook.id === id));
      if (missing.length && !onPrimary) {
        found.push(...(await agentVaultResolveDAL.findHooks({ ...scope, hookIds: missing, onPrimary: true })));
      }
      return new Map(found.map((hook) => [hook.id, hook]));
    };

    const serviceIds = rows.map((row) => row.id);
    const hasHook = hookIds.length > 0 || legacyInlineHookRows.length > 0;
    // Metadata goes to the proxy only for the hook's payload, so a session without a hook doesn't read it.
    const [customHeaderRows, substitutionRows, hooksById, sessionMetadata] = await Promise.all([
      agentVaultServiceCustomHeaderDAL.findByServiceIds(serviceIds),
      agentVaultServiceSubstitutionDAL.findByServiceIds(serviceIds),
      $findHooks(),
      hasHook ? agentVaultResolveDAL.findSessionMetadata({ sessionId: session.id, onPrimary }) : {}
    ]);

    const sessionLogConfig = await getEffectiveSessionLogConfig({ agentVaultSessionLogConfigDAL }, session.projectId, {
      fromPrimary: false
    });
    const entitlement =
      sessionLogConfig?.enabled && Boolean(session.encryptedSessionLogKey)
        ? (await getSessionLogEntitlement(licenseService, proxy.orgId, sessionLogConfig.storage.type)).entitlement
        : "unlicensed";
    const sessionLogsEnabled = entitlement === "licensed";
    const sessionLogKeyNeeded = entitlement === "licensed" && !hasSessionLogKey;

    // A bundle of pass-through services has nothing sealed, so deriving the project data key would be
    // a kms_keys read (or an external KMS round trip) per resolve for nothing.
    const hasSealedValue =
      hasHook ||
      rows.some((row) => row.encryptedCredential || row.memberProvidedFields?.length) ||
      oauthVariableRows.some((row) => row.encryptedValue) ||
      inlineServiceRows.some(
        (row) =>
          !row.secretsDeletedAt && (row.encryptedCredential || row.customHeaders.length || row.substitutions.length)
      ) ||
      customHeaderRows.length > 0 ||
      substitutionRows.length > 0 ||
      sessionLogKeyNeeded;
    const decryptor = hasSealedValue
      ? (
          await kmsDataKeyService.createCipherPairWithDataKey({
            type: KmsDataKey.SecretManager,
            projectId: session.projectId
          })
        ).decryptor
      : null;

    const $decryptJson = (encrypted: Buffer): unknown => {
      if (!decryptor) throw new InternalServerError({ message: "Failed to resolve the session's credentials" });
      return JSON.parse(decryptor({ cipherTextBlob: encrypted }).toString("utf-8"));
    };
    // Only an inline service's values are ever deleted, and those are opened by openInlineServiceSecrets.
    const $decryptValue = (encryptedValue: Buffer | null | undefined) => {
      if (!encryptedValue) throw new InternalServerError({ message: "Failed to resolve the session's credentials" });
      return ($decryptJson(encryptedValue) as { value: string }).value;
    };

    // An OAuth variable's token as resolve sends it: the one just refreshed, else the stored one. A service whose
    // variable is gone or isn't connected is flagged so the proxy refuses it rather than send it without a token.
    const $oauthVariableCredential = (variableId: string, serviceId: string): TInlineOauthResolution => {
      const variable = oauthVariableById.get(variableId);
      if (!variable) return { removed: true };
      const refreshed = refreshedVariables.get(variableId);
      if (refreshed && !refusedVariableServices.has(serviceId)) return { credential: refreshed.credential };
      const connection = oauthVariableConnectionOf(variableId);
      if (!variable.encryptedValue || !connection) return { notConnected: true };
      return {
        credential: toResolvedOauthCredential(
          connection as TAgentVaultOauthConfig,
          ($decryptJson(variable.encryptedValue) as TAgentVaultOauthSecret).accessToken
        )
      };
    };
    const variableCredentialFields = (variableId: string, serviceId: string) => {
      const { credential, removed, notConnected } = $oauthVariableCredential(variableId, serviceId);
      return {
        credential: credential ?? { type: AgentVaultCredentialType.Passthrough as const },
        personalValuesMissing: !credential,
        ...(removed ? { credentialRemoved: true } : {}),
        ...(notConnected ? { credentialNotConnected: true } : {})
      };
    };

    const resolveCredential = (row: (typeof rows)[number]): TResolvedService["credential"] => {
      if (row.credentialType === AgentVaultCredentialType.GitHubApp && github) {
        if (row.hostPattern === "github.com") {
          return { type: AgentVaultCredentialType.Basic, username: "x-access-token", password: github.token };
        }
        return {
          type: AgentVaultCredentialType.Bearer,
          headerName: "Authorization",
          headerPrefix: "Bearer",
          value: github.token
        };
      }
      const refreshed = isMemberProvidedOauth(row) ? undefined : refreshedCredentials.get(row.id)?.credential;
      return refreshed ?? $decryptCredential(row, decryptor);
    };

    const decryptedServices: TResolvedService[] = rows.map((row) => ({
      id: row.id,
      name: row.name,
      accessBundleName: row.accessBundleName,
      accessBundleId: row.accessBundleId,
      type: row.type as AgentVaultServiceType,
      hostPattern: row.hostPattern ?? null,
      native: toResolvedNativeTarget(row.type, row.config),
      allowedMethods: row.allowedMethods,
      allowedPathPrefixes: row.allowedPathPrefixes,
      allowedTools: row.allowedTools,
      credential: resolveCredential(row),
      customHeaders: customHeaderRows
        .filter((header) => header.serviceId === row.id)
        .map((header) => ({ name: header.name, prefix: header.prefix, value: $decryptValue(header.encryptedValue) })),
      substitutions: substitutionRows
        .filter((substitution) => substitution.serviceId === row.id)
        .map((substitution) => ({
          placeholder: substitution.placeholder,
          surfaces: substitution.surfaces,
          value: $decryptValue(substitution.encryptedValue)
        })),
      personalValuesMissing: false,
      memberProvided: Boolean(row.memberProvidedFields?.length),
      hook: null,
      ...(isVariableOauth(row) ? variableCredentialFields(oauthVariableIdOf(row)!, row.id) : {}),
      ...(isServiceOauthNotConnected(row) ? { personalValuesMissing: true, credentialNotConnected: true } : {})
    }));

    const bundleServices = await $applyPersonalValues({
      sessionId: session.id,
      projectId: session.projectId,
      owner,
      rows,
      personalValueRows,
      refreshedOauth: refreshedCredentials,
      services: await $expandVariableReferences({
        sessionId: session.id,
        projectId: session.projectId,
        services: decryptedServices,
        decryptValue: $decryptValue
      }),
      decryptValue: $decryptValue,
      decryptJson: $decryptJson
    });

    // Never expanded: an inline service's values were sent exactly as they are. After the bundle's services, so a host a
    // later bundle edit shares with one goes to the bundle's service, which the Go matcher picks on a tie by order.
    const inlineServices = inlineServiceRows.flatMap((row) => {
      const variableId = oauthVariableIdOf(row);
      const resolved = toResolvedInlineService(
        row,
        openInlineServiceSecrets(row, $decryptJson),
        variableId
          ? $oauthVariableCredential(variableId, row.id)
          : { credential: refreshedCredentials.get(row.id)?.credential }
      );
      if (!resolved) {
        logger.warn(
          `agentVaultResolve: inline service has no secrets to send, leaving it out [sessionId=${session.id}] [inlineServiceId=${row.id}]`
        );
        return [];
      }
      return [resolved];
    });
    // An override goes last, so it takes only a host that nothing else in the session names exactly: an exact host beats
    // a wildcard wherever it sits, and the Go matcher breaks a tie between two exact ones by order.
    const overrideIds = new Set(rows.filter((row) => row.isOverride).map((row) => row.id));
    // The secret is never expanded, and is opened once per hook however many services use it.
    const secretsByHookId = new Map<string, string>();
    const hookSecretOf = (hook: { id: string; encryptedSecret: Buffer }) => {
      if (!secretsByHookId.has(hook.id)) secretsByHookId.set(hook.id, $decryptValue(hook.encryptedSecret));
      return secretsByHookId.get(hook.id)!;
    };
    const legacyInlineHookIds = new Set(legacyInlineHookRows.map((row) => row.id));
    const hooksByServiceId = new Map<string, TResolvedServiceHook>();
    [...rows, ...liveInlineRows].forEach((row) => {
      const hook = row.hookId ? hooksById.get(row.hookId) : undefined;
      if (hook) {
        hooksByServiceId.set(row.id, {
          id: hook.id,
          name: hook.name,
          url: hook.url,
          secret: hookSecretOf(hook),
          ...pickHookNarrowing(row)
        });
      } else if (legacyInlineHookIds.has(row.id)) {
        const legacy = row as (typeof liveInlineRows)[number];
        hooksByServiceId.set(row.id, {
          id: row.id,
          name: `${inlineServiceDisplayName(legacy)}-hook`,
          url: legacy.hookUrl!,
          secret: $decryptValue(legacy.encryptedHookSecret)
        });
      }
    });
    const mcpByServiceId = new Map<string, NonNullable<TResolvedService["mcp"]>>();
    [...rows, ...liveInlineRows].forEach((row) => {
      const serverUrl = row.type === AgentVaultServiceType.Mcp ? getServiceServerUrl(row.config) : null;
      if (serverUrl) {
        mcpByServiceId.set(row.id, {
          serverUrl,
          transport: getServiceTransport(row.config) ?? AgentVaultMcpTransport.StreamableHttp
        });
      }
    });
    const withHook = (service: TResolvedService): TResolvedService => ({
      ...service,
      mcp: mcpByServiceId.get(service.id) ?? null,
      hook: hooksByServiceId.get(service.id) ?? null
    });

    const storedMaskingByServiceId = new Map<string, unknown>(
      [...rows, ...inlineServiceRows].map((row) => [row.id, row.responseMasking])
    );
    const services = [
      ...bundleServices.filter((service) => !overrideIds.has(service.id)),
      ...inlineServices,
      ...bundleServices.filter((service) => overrideIds.has(service.id))
    ].map((service) =>
      withResolvedResponseMasking(withHook(service), storedMaskingByServiceId.get(service.id), supportsResponseMasking)
    );

    // A key that can't be opened turns logs off for this session instead of cutting the agent off from its services.
    const $sessionLogs = (): { enabled: boolean; sessionKey: string | null } => {
      if (!sessionLogKeyNeeded || !session.encryptedSessionLogKey) {
        return { enabled: sessionLogsEnabled, sessionKey: null };
      }
      try {
        const sessionKey = openSessionLogKey({
          sessionId: session.id,
          payload: decryptor!({ cipherTextBlob: session.encryptedSessionLogKey })
        }).toString("base64");
        return { enabled: sessionLogsEnabled, sessionKey };
      } catch (error) {
        logger.error(
          error,
          `agentVaultResolve: could not open the session log key, session logs are off for this session [sessionId=${session.id}] [proxyId=${proxyId}]`
        );
        return { enabled: false, sessionKey: null };
      }
    };
    const sessionLogs = $sessionLogs();

    logger.info(
      `agentVaultResolve: resolved [sessionId=${session.id}] [proxyId=${proxyId}] [services=${services.length}] [inlineServices=${inlineServices.length}] [personalValuesMissing=${services.filter((service) => service.personalValuesMissing).length}] [maskedServices=${services.filter((service) => service.responseMasking).length}] [proxyMasks=${supportsResponseMasking}]`
    );

    const isMcpSession = session.source === AgentVaultSessionSource.App;
    const resolved = {
      sessionId: session.id,
      // An MCP session itself never expires; the access token the app sent does, and the proxy caches it until then.
      expiresAt: isMcpSession ? accessTokenExpiresAt : (session.expiresAt ?? null),
      services,
      sessionLogs,
      session: {
        source: isMcpSession ? AgentVaultSessionSource.App : AgentVaultSessionSource.Token,
        client:
          isMcpSession && session.oauthClientId
            ? toMcpAppView({
                clientId: session.oauthClientId,
                clientName: session.oauthClientName ?? session.oauthClientId
              })
            : null,
        label: session.label ?? null,
        metadata: sessionMetadata,
        actor: {
          // Null only on rows a pod on the previous release wrote. Resolve refused a session with neither id above.
          type:
            (session.actorType as AgentVaultMemberType.User | AgentVaultMemberType.MachineIdentity | null) ??
            (session.identityId ? AgentVaultMemberType.MachineIdentity : AgentVaultMemberType.User),
          id: (session.userId ?? session.identityId)!,
          name: session.actorName,
          email: session.actorEmail ?? null
        },
        onBehalfOf:
          session.onBehalfOfUserName != null
            ? {
                id: session.onBehalfOfUserId!,
                name: session.onBehalfOfUserName,
                email: session.onBehalfOfUserEmail ?? null
              }
            : null
      }
    };
    return { resolved, signIn };
  };

  const resolveSession = async (dto: TResolveSessionDTO) => (await $resolveSession(dto)).resolved;

  // The managed MCP gateway's resolve, called in-process for an app's access token. It masks and seals session logs
  // itself, so it takes masked services and needs no session key. Also returns the token's sign-in, which its auth cache
  // keeps to re-check the blocklist on every call it answers from the cache.
  const resolveManagedMcpSession = async ({
    managedMcpGateway,
    accessToken
  }: {
    managedMcpGateway: TAgentVaultLiveMcpGateway;
    accessToken: string;
  }) => {
    const { resolved, signIn } = await $resolveSession({
      proxyId: managedMcpGateway.id,
      orgId: managedMcpGateway.orgId,
      accessToken,
      managedMcpGateway,
      hasSessionLogKey: true,
      supportsResponseMasking: true
    });
    if (!signIn) {
      throw new UnauthorizedError({ message: "This sign-in can't be used at this MCP gateway. Sign in again." });
    }
    return { resolved, signIn };
  };

  const $findSessionOauthService = async ({
    proxyId,
    orgId,
    sessionToken,
    accessToken,
    managedMcpGateway,
    serviceId,
    hostPattern
  }: Pick<
    TRefreshCredentialDTO,
    "proxyId" | "orgId" | "sessionToken" | "accessToken" | "managedMcpGateway" | "serviceId" | "hostPattern"
  >) => {
    const { session, onPrimary, reach, ownerCanUseInlineServices } = await $authorizeSession({
      proxyId,
      orgId,
      sessionToken,
      accessToken,
      managedMcpGateway
    });
    const [bundleRow] = await $findSessionServices(session, { reach, serviceId, onPrimary });
    // A session's own service, while its owner may still send them and its secrets are kept, as resolve sends it.
    const inlineRow =
      !bundleRow && ownerCanUseInlineServices
        ? (await agentVaultSessionInlineServiceDAL.findBySessionId(session.id, { onPrimary })).find(
            (candidate) => candidate.id === serviceId && !candidate.secretsDeletedAt
          )
        : undefined;
    const row = bundleRow ?? inlineRow;
    if (!row) throw new NotFoundError({ message: `Service with ID '${serviceId}' not found in this session` });
    if (row.credentialType !== AgentVaultCredentialType.OAuth) {
      throw new BadRequestError({
        message: `The service '${row.name}' doesn't use an OAuth credential.`
      });
    }
    // The proxy retries with whatever comes back against the host it cached, so a service that moved since must
    // not hand it the new server's token. The refresh re-checks against the primary, which this replica read may
    // trail.
    if ((row.hostPattern ?? null) !== hostPattern) {
      throw new ConflictError({ message: AGENT_VAULT_SERVICE_MOVED_MESSAGE });
    }
    return { session, row };
  };

  // Which tokens a proxy's call is about: an OAuth variable's, tokens sent with the session, or the session's member's.
  const $tokenHolderFieldsOf = (
    session: TAgentVaultSessions,
    row: {
      credentialType: string;
      credentialConfig?: unknown;
      memberProvidedFields?: string[] | null;
      sessionId?: string | null;
    }
  ) => {
    const variableId = oauthVariableIdOf(row);
    if (variableId) return { variableId };
    if (isInlineTokensOauth(row)) return { inline: true };
    // The proxy caches credentials per session, so the token it was refused with is this session's member's.
    return isMemberProvidedOauth(row) ? { owner: personalValuesOwner(session) } : {};
  };

  // After the upstream rejected a token. Never audited, like resolve: it is proxy-driven and per request.
  const refreshCredential = async ({ rejectedTokenHash, ...dto }: TRefreshCredentialDTO) => {
    const { session, row } = await $findSessionOauthService(dto);
    await agentVaultAccessService.assertCanBroker(dto.orgId);
    const result = await agentVaultOauthService.refreshServiceToken({
      serviceId: row.id,
      projectId: session.projectId,
      ...$tokenHolderFieldsOf(session, row),
      rejectedTokenHash: rejectedTokenHash.toLowerCase(),
      destination: { hostPattern: dto.hostPattern }
    });
    logger.info(
      `agentVaultCredentialRefresh: answered [sessionId=${session.id}] [proxyId=${dto.proxyId}] [serviceId=${row.id}] [status=${result.status}]`
    );
    return result;
  };

  // After the upstream refused a token with `insufficient_scope`. Not audited, for the same reason as a refresh.
  const reportMissingScopes = async ({ rejectedTokenHash, requiredScopes, ...dto }: TReportMissingScopesDTO) => {
    const { session, row } = await $findSessionOauthService(dto);
    await agentVaultOauthService.reportMissingScopes({
      serviceId: row.id,
      ...$tokenHolderFieldsOf(session, row),
      rejectedTokenHash: rejectedTokenHash.toLowerCase(),
      requiredScopes,
      hostPattern: dto.hostPattern
    });
    logger.info(
      `agentVaultMissingScopes: recorded [sessionId=${session.id}] [proxyId=${dto.proxyId}] [serviceId=${row.id}] [scopes=${requiredScopes.length}]`
    );
  };

  // Called by the CLI once when an agent starts: the latest files of every skill on the session's reachable bundles and
  // every skill it lists that its owner still reaches, and the files of the skills sent with it. The session
  // token is the only credential, so an unknown one gets the same 401 as any other refusal.
  const getSessionSkills = async ({ sessionToken }: TGetSessionSkillsDTO) => {
    const { session } = await $findSessionByToken(sessionToken);
    const project = session ? await projectDAL.findById(session.projectId) : undefined;
    if (!session || !project) {
      throw new UnauthorizedError({ message: "This Agent Vault session token is not valid" });
    }

    const { reach, ownerCanUseInlineSkills } = await $authorizeSessionOwner(session, project.orgId);

    // Sending inline skills takes its own permission, re-checked on every fetch like the one inline services take.
    const [projectRows, inlineRows] = await Promise.all([
      agentVaultResolveDAL.findSessionSkills({
        sessionId: session.id,
        projectId: session.projectId,
        ...reach
      }),
      ownerCanUseInlineSkills ? agentVaultSessionInlineSkillDAL.findWithFilesBySessionId(session.id) : []
    ]);
    // The project's skill wins over one sent with the session that has its name. Creating the session refuses that clash,
    // so it only arises when a skill of the name joins the session's bundle, or a project skill takes the name, after the
    // session exists, and the project's copy is the one an admin put there. Each skill installs as a folder of its name,
    // so the agent can have only one by that name.
    const projectNames = new Set(projectRows.map((row) => row.name));
    const sentRows = inlineRows.filter((row) => !projectNames.has(row.name));

    const decryptor =
      projectRows.length || sentRows.length
        ? (
            await kmsDataKeyService.createCipherPairWithDataKey({
              type: KmsDataKey.SecretManager,
              projectId: session.projectId
            })
          ).decryptor
        : null;
    const filesOf = (encryptedFiles: Buffer) => deserializeSkillFiles(decryptor!({ cipherTextBlob: encryptedFiles }));

    const skills = [
      ...projectRows.map((row) => ({
        id: row.id,
        name: row.name,
        version: row.version,
        sha256: row.sha256,
        files: filesOf(row.encryptedFiles),
        accessBundleId: row.accessBundleId,
        accessBundleName: row.accessBundleName,
        isInline: false
      })),
      // An inline skill has one version, the files it was sent with.
      ...sentRows.map((row) => ({
        id: row.id,
        name: row.name,
        version: 1,
        sha256: row.sha256,
        files: filesOf(row.encryptedFiles),
        accessBundleId: null,
        accessBundleName: null,
        isInline: true
      }))
    ].sort((a, b) => (a.name < b.name ? -1 : 1));

    // The session snapshots its owner at mint. Name a user as they are now, as PAM does, and fall back to the
    // snapshot for one who is gone.
    let ownerUser: { username: string; email: string | null } | null = null;
    if (session.userId) {
      const user = await userDAL.findById(session.userId);
      ownerUser = user
        ? { username: user.username, email: user.email ?? null }
        : { username: session.actorEmail ?? session.actorName, email: session.actorEmail ?? null };
    }

    // The user a session acts for is named the same way, so the audit event can say whose session it was.
    let onBehalfOfUser: { id: string | null; username: string; email: string | null } | null = null;
    if (session.onBehalfOfUserName != null) {
      const user = session.onBehalfOfUserId ? await userDAL.findById(session.onBehalfOfUserId) : undefined;
      onBehalfOfUser = user
        ? { id: user.id, username: user.username, email: user.email ?? null }
        : {
            id: null,
            username: session.onBehalfOfUserEmail ?? session.onBehalfOfUserName,
            email: session.onBehalfOfUserEmail ?? null
          };
    }

    return { skills, session, ownerUser, onBehalfOfUser, orgId: project.orgId };
  };

  // Lets `infisical agent-vault connect` pin the proxy's CA without trusting the proxy for it. Only the fingerprint
  // each proxy serves is returned: a stored certificate that differs from it is one no proxy serves.
  const getSessionProxyCaFingerprints = async ({ sessionToken }: TGetSessionProxyCaFingerprintsDTO) => {
    const session = await agentVaultSessionDAL.findByTokenHashOnPrimary(hashSessionToken(sessionToken));
    const project = session ? await projectDAL.findById(session.projectId) : undefined;
    if (!session || !project) {
      throw new UnauthorizedError({ message: "This Agent Vault session token is not valid" });
    }
    await $authorizeSessionOwner(session, project.orgId);

    return { fingerprints: await agentVaultProxyDAL.findCaFingerprintsByProjectId(session.projectId) };
  };

  // What an agent reads to learn its session's services, through its proxy or, before an agent starts, straight from an
  // orchestrator. Built without decrypting anything, so it can never carry a credential or a value the proxy fills in.
  // Never audited, like resolve: an agent asks when it starts a task and again after any access error.
  const getSessionServices = async ({ sessionToken, proxyId, proxyVersion }: TGetSessionServicesDTO) => {
    const { session, onPrimary } = await $findSessionByToken(sessionToken);
    const project = session ? await projectDAL.findById(session.projectId) : undefined;
    if (!session || !project) {
      throw new UnauthorizedError({ message: "This Agent Vault session token is not valid" });
    }

    const { reach, ownerCanUseInlineServices } = await $authorizeSessionOwner(session, project.orgId);

    const scope = { sessionId: session.id, projectId: session.projectId, ...reach, onPrimary };
    const [resolvableRows, bundles, sessionInlineRows] = await Promise.all([
      agentVaultResolveDAL.findResolvableServices(scope),
      agentVaultResolveDAL.findReachableBundles(scope),
      ownerCanUseInlineServices ? agentVaultSessionInlineServiceDAL.findBySessionId(session.id, { onPrimary }) : []
    ]);
    // The same services resolve sends, one per name.
    const { bundleServices: reachableRows, inlineServices: inlineRows } = withoutShadowedServices(
      resolvableRows,
      sessionInlineRows
    );
    const policies = session.githubDelegation
      ? await agentVaultGitHubService.readSessionPolicies(session, reachableRows)
      : undefined;
    const rows = applyGitHubPolicies(reachableRows, policies);
    const serviceIds = rows.map((row) => row.id);
    const [customHeaderRows, substitutionRows, personalValueRows, oauthVariableRows, proxy] = await Promise.all([
      agentVaultServiceCustomHeaderDAL.findByServiceIds(serviceIds),
      agentVaultServiceSubstitutionDAL.findByServiceIds(serviceIds),
      agentVaultPersonalValueDAL.findForResolve({
        serviceIds: rows.filter((row) => row.memberProvidedFields?.length).map((row) => row.id),
        owner: personalValuesOwner(session)
      }),
      // Only to tell whether each variable is signed in, read for the same rows as resolve; nothing sealed is opened.
      agentVaultVariableDAL.findOauthForResolve({
        variableIds: [
          ...new Set(
            [...rows, ...inlineRows.filter((row) => !row.secretsDeletedAt)]
              .map(oauthVariableIdOf)
              .filter((id): id is string => Boolean(id))
          )
        ],
        projectId: session.projectId
      }),
      proxyId ? agentVaultProxyDAL.findByIdWithOrg(proxyId) : undefined
    ]);

    const setPersonalFields = toSetPersonalFields(rows, personalValueRows);
    const isOauthVariableSignedIn = oauthVariableSignedInOf(oauthVariableRows);
    const factsOf = (row: (typeof rows)[number]) =>
      toBundleServiceFacts(row, {
        customHeaderNames: customHeaderRows.filter((header) => header.serviceId === row.id).map(({ name }) => name),
        substitutions: substitutionRows
          .filter((substitution) => substitution.serviceId === row.id)
          .map(({ placeholder, surfaces }) => ({ placeholder, surfaces })),
        setPersonalFields: setPersonalFields.get(row.id) ?? new Set<string>(),
        isOauthVariableSignedIn
      });

    // The order resolve sends them in: bundle and listed services, inline ones, then overrides.
    const services = [
      ...rows.filter((row) => !row.isOverride).map(factsOf),
      ...inlineRows.flatMap((row) => {
        const facts = toInlineServiceFacts(row, isOauthVariableSignedIn);
        return facts ? [facts] : [];
      }),
      ...rows.filter((row) => row.isOverride).map(factsOf)
    ];

    // A proxy names itself on the requests it forwards. One outside the session's project is ignored rather than
    // refused, the same as no name: it only decides whether the list describes a traffic policy.
    const isSessionProxy = Boolean(
      proxy &&
      proxy.type === AgentVaultProxyType.Proxy &&
      proxy.projectId === session.projectId &&
      proxy.orgId === project.orgId
    );
    return buildSessionServicesDocument({
      proxy:
        isSessionProxy && proxy
          ? {
              name: proxy.name,
              version: proxyVersion ?? null,
              trafficPolicy: proxy.trafficPolicy,
              allowedHosts: proxy.allowedHosts ?? null
            }
          : null,
      // A session carries one access bundle today.
      // No label: someone's short summary of the session could steer an agent away from the prompt it was given.
      session: {
        expiresAt: session.expiresAt ?? null,
        accessBundle: bundles[0]?.name ?? null,
        onBehalfOfUser: Boolean(session.onBehalfOfUserId)
      },
      services
    });
  };

  const $describeSessionOwner = async (session: TAgentVaultSessions) => {
    if (!session.userId) return null;
    const user = await userDAL.findById(session.userId);
    return user
      ? { username: user.username, email: user.email ?? null }
      : { username: session.actorEmail ?? session.actorName, email: session.actorEmail ?? null };
  };

  // Whoever holds the token can end its session, as with Vault's token revoke: it already lets them use it. Unlike
  // resolve, nothing checks the owner can still reach the project, since ending a session is always allowed.
  const revokeSessionByToken = async ({ sessionToken }: TRevokeSessionByTokenDTO) => {
    const session = await agentVaultSessionDAL.findByTokenHashOnPrimary(hashSessionToken(sessionToken));
    if (!session) {
      throw new UnauthorizedError({ message: "This Agent Vault session token is not valid" });
    }

    // The timestamp comes from the written row: a read-back could land on a replica that has not seen it.
    const { project, revoked, current, view } = await agentVaultSessionDAL.transaction(async (tx) => {
      const sessionProject = await projectDAL.findById(session.projectId, tx);
      if (!sessionProject) {
        throw new UnauthorizedError({ message: "This Agent Vault session token is not valid" });
      }

      // revokeIfActive skips a session whose owner was deleted, which already reads as revoked.
      const revokedRow = session.revokedAt
        ? undefined
        : await agentVaultSessionDAL.revokeIfActive(session.id, new Date(), tx);
      if (revokedRow && session.githubDelegation) await agentVaultGitHubService.recordSessionRevocation(session.id, tx);
      // Revoked by this call or found already over, the session can't use its inline services' secrets or its inline
      // skills' files again.
      await agentVaultSessionInlineServiceDAL.deleteSecretsBySessionId(session.id, tx);
      await agentVaultSessionInlineSkillDAL.deleteFilesBySessionId(session.id, tx);

      const currentRow =
        revokedRow ?? (await agentVaultSessionDAL.findByIdOnPrimary(session.id, session.projectId, tx)) ?? session;
      const {
        sessions: [listRow]
      } = await agentVaultSessionDAL.findForList(
        { projectId: session.projectId, sessionId: session.id, limit: 1, offset: 0 },
        tx
      );
      return { project: sessionProject, revoked: revokedRow, current: currentRow, view: listRow };
    });

    if (session.githubDelegation) await agentVaultGitHubService.revokeSessionCredential(session.id);
    return {
      session: current,
      revokedNow: Boolean(revoked),
      ownerUser: await $describeSessionOwner(session),
      auditDescription: view
        ? describeSessionForAudit(view)
        : { sessionOwner: session.actorEmail ?? session.actorName, accessBundleName: null },
      orgId: project.orgId
    };
  };

  return {
    getProxyForAuth,
    listProxies,
    getProxyCa,
    createProxy,
    rotateProxyToken,
    updateProxy,
    deleteProxy,
    revokeProxyAccess,
    bootstrap,
    heartbeat,
    resolveSession,
    resolveManagedMcpSession,
    refreshCredential,
    reportMissingScopes,
    getSessionSkills,
    getSessionProxyCaFingerprints,
    getSessionServices,
    revokeSessionByToken
  };
};
