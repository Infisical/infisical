import * as x509 from "@peculiar/x509";
import { z } from "zod";

import { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { AuthenticationRefusedError, EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import {
  OrgPermissionGatewayActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import {
  ResourceAuthMethodType,
  ResourceType,
  TAuthMethodView,
  TAwsConfigInput,
  TBindAuthMethodInput,
  TGcpConfigInput,
  TKubernetesConfigInput,
  TResourceAuthMethodService
} from "@app/domains/platform/resource-auth/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { keyAlgorithmToAlgCfg } from "@app/lib/certificates/x509-fns";
import { getReportedCliVersion } from "@app/lib/cli-version/cli-version-fns";
import { crypto } from "@app/lib/crypto";
import { logger } from "@app/lib/logger";
import { CertKeyAlgorithm } from "@app/services/certificate/certificate-types";

import { GatewayTransport, GatewayTransports } from "../../../ce/models/gateway-transport";
import {
  GatewayUsageKind,
  TGatewayAttachService,
  TGatewayConnectedResources,
  TGatewayConnectionService,
  TGatewayRecord,
  TGatewayWithOrgName
} from "../../../ce/services/dependencies";
import { Gateway } from "../../models/gateway";
import {
  buildProbeFailure,
  describeProbeFailures,
  GatewayProbeStatusSchema,
  GatewayReportedStatusSchema,
  TGatewayProbeResult,
  TGatewayProbeStatus,
  TGatewayReportedStatus
} from "../../models/gateway-health";
import { Relay } from "../../models/relay";
import {
  TGatewayListItem,
  TGatewayProbeClient,
  TGatewayStore,
  TGatewayStores,
  TGatewayUsageReader,
  TGatewayLoadCache,
  THostValidationClient,
  TKubernetesGatewayReview,
  TRelayCredentialIssuer,
  TRelayStore
} from "../dependencies";
import { issueGatewayServerCertificate } from "../helpers/gateway-certificate";
import { constructPemChain } from "../helpers/pem-chain";
import { TOrgGatewayCas, TOrgGatewayCaService } from "../org-gateway-ca/service";

// Temporary limit until gateway limiting is implemented at the relay level.
export const MAX_GATEWAYS_PER_ORG = 50;

const TOKEN_REVOKED_MESSAGE = "Gateway token has been revoked";

export type TCreateGatewayAuthMethod =
  | { method: ResourceAuthMethodType.Aws; config: TAwsConfigInput }
  | { method: ResourceAuthMethodType.Gcp; config: TGcpConfigInput }
  | { method: ResourceAuthMethodType.Kubernetes; config: TKubernetesConfigInput }
  | { method: ResourceAuthMethodType.Token };

export type TGatewayCapabilities = {
  pkcs11?: boolean;
  pkcs11MlDsa?: boolean;
  pkcs11MlDsaContext?: boolean;
  sessionLogMaskingBuiltInDetection?: boolean;
  clickhouseNativeProtocol?: boolean;
  azureBlobRecording?: boolean;
  outputMasking?: boolean;
  certificateScan?: boolean;
  windowsCertificateScan?: boolean;
  adcsKerberos?: boolean;
  kubernetesCertificateScan?: boolean;
  supported_account_types?: string[];
};

// What a gateway agent receives on connect: its server certificate, the chain its clients present, and SSH credentials
// for its relay when it has one.
export type TGatewayAgentCredentials = {
  gatewayId: string;
  // For the audit log; not in either response schema.
  gatewayName: string;
  directAddress?: string;
  relayHost?: string;
  pki: { serverCertificate: string; serverPrivateKey: string; clientCertificateChain: string };
  ssh?: { clientCertificate: string; clientPrivateKey: string; serverCAPublicKey: string };
};

export type TAgentConnectInput = {
  relayName?: string;
  directAddress?: string;
  // The gateway access token's version the request authenticated with.
  tokenVersion?: number;
  userAgent?: string;
};

export type TGatewayService = {
  createGateway(input: {
    actor: TActorContext;
    name: string;
    authMethod: TCreateGatewayAuthMethod;
  }): Promise<{ gateway: TGatewayRecord; authMethod: TAuthMethodView; canRevoke: boolean }>;
  renameGateway(input: {
    actor: TActorContext;
    gatewayId: string;
    name: string;
  }): Promise<{ gateway: TGatewayRecord | null; previousName: string }>;
  assertGatewayNameAvailable(input: { actor: TActorContext; gatewayId: string; name: string }): Promise<void>;
  deleteGatewayById(input: { actor: TActorContext; id: string }): Promise<TGatewayRecord>;
  listGateways(input: { actor: TActorContext }): Promise<(TGatewayListItem & { connectedResourcesCount: number })[]>;
  getConnectedResources(input: { actor: TActorContext; gatewayId: string }): Promise<TGatewayConnectedResources>;
  // The v3 detail view.
  getGatewayById(input: { actor: TActorContext; gatewayId: string }): Promise<TGatewayDetail>;
  // Legacy v2 connect: a gateway agent, or a machine identity that upserts its gateway.
  registerGateway(
    input: TAgentConnectInput & { actor: TActorContext; name?: string }
  ): Promise<TGatewayAgentCredentials>;
  // v3 connect, for gateway access tokens only.
  connectGateway(
    input: TAgentConnectInput & { orgId: string; actorId: string; actorType: ActorType }
  ): Promise<TGatewayAgentCredentials>;
  heartbeat(input: {
    actor: TActorContext;
    userAgent?: string;
    capabilities?: TGatewayCapabilities;
    status?: unknown;
  }): Promise<void>;
  triggerHeartbeat(input: { actor: TActorContext; id: string }): Promise<void>;
  reportMetrics(input: {
    actor: TActorContext;
    activeChannels: number;
  }): Promise<{ gatewayId: string; activeChannels: number }>;
  getPamSessionKey(input: { actor: TActorContext }): Promise<Buffer>;
};

// Written on every connect, register and heartbeat, nulls included, so a downgrade or a non-CLI caller clears a stale
// version instead of leaving it on display. cliVersionReportedAt is its own column because the heartbeats are written
// only when Infisical's probe reaches the gateway.
const cliVersionFields = (userAgent?: string) => {
  const { cliVersion, fromCli } = getReportedCliVersion(userAgent);
  return { cliVersion, cliVersionReportedAt: fromCli ? new Date() : null };
};

export type TGatewayDetail = TGatewayWithOrgName & {
  canRevoke: boolean;
  authMethod: TAuthMethodView;
  reportedStatus: TGatewayReportedStatus | null;
  reportedStatusAt: Date | null;
  probeStatus: TGatewayProbeStatus | null;
  probeStatusAt: Date | null;
};

// A row written by a later release can hold fields this one doesn't know, so it is read leniently.
const readStoredStatus = <T>(schema: z.ZodType<T>, value: unknown): T | null => {
  if (value === null || value === undefined) return null;
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : null;
};

// A status this version can't read is dropped rather than refused: the heartbeat is the liveness signal.
const parseReportedStatus = (principalId: string, status: unknown): TGatewayReportedStatus | undefined => {
  if (status === undefined || status === null) return undefined;
  const parsed = GatewayReportedStatusSchema.safeParse(status);
  if (!parsed.success) {
    logger?.warn(
      { principalId, issues: parsed.error.issues.slice(0, 5) },
      `Ignoring an unreadable gateway status report [principalId=${principalId}]`
    );
    return undefined;
  }
  return parsed.data;
};

const probeRecordErrors = new WeakSet<Error>();

// New gateways answer the probe with {"status":"ok","heartbeatTTL":N}, old ones with PONG.
const parseHeartbeatTtl = (gatewayId: string, reply: string) => {
  if (!reply.startsWith("{")) return GatewayTransports.DEFAULT_HEARTBEAT_TTL;
  try {
    const parsed = JSON.parse(reply) as { status?: string; heartbeatTTL?: number };
    if (parsed.status === "ok" && typeof parsed.heartbeatTTL === "number" && parsed.heartbeatTTL > 0) {
      return parsed.heartbeatTTL;
    }
  } catch {
    // The gateway was reachable, so fall back to the default TTL.
    logger?.warn(
      { gatewayId, probeResponse: reply },
      "Gateway health probe returned unparseable JSON, using default TTL"
    );
  }
  return GatewayTransports.DEFAULT_HEARTBEAT_TTL;
};

export class GatewayService implements TGatewayService {
  constructor(
    private readonly transactionRunner: TTransactionRunner<TGatewayStores>,
    private readonly gatewayStore: TGatewayStore,
    private readonly relayStore: TRelayStore,
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly resourceAuthMethodService: TResourceAuthMethodService,
    private readonly orgGatewayCaService: TOrgGatewayCaService,
    private readonly gatewayConnectionService: TGatewayConnectionService,
    private readonly relayCredentialIssuer: TRelayCredentialIssuer,
    private readonly gatewayUsageReader: TGatewayUsageReader,
    private readonly gatewayAttachService: TGatewayAttachService,
    private readonly kubernetesGatewayReview: TKubernetesGatewayReview,
    private readonly kmsDataKeyService: TKmsDataKeyService,
    private readonly loadCache: TGatewayLoadCache,
    private readonly gatewayProbeClient: TGatewayProbeClient,
    private readonly hostValidationClient: THostValidationClient,
    private readonly isCloud: boolean
  ) {}

  async createGateway({
    actor,
    name,
    authMethod
  }: {
    actor: TActorContext;
    name: string;
    authMethod: TCreateGatewayAuthMethod;
  }): Promise<{ gateway: TGatewayRecord; authMethod: TAuthMethodView; canRevoke: boolean }> {
    const orgId = actor.org.id;
    await this.assertOrgPermission(actor, OrgPermissionGatewayActions.CreateGateways);

    // The preflight (DNS, the cluster itself) and the secret encryption (possibly an external KMS) reach the network,
    // so they run before the transaction rather than inside it.
    const binding = await this.prepareBinding(actor, authMethod);

    const gateway = await this.transactionRunner.run(async ({ stores, tx }) => {
      await stores.gatewayLocks.createGateway(orgId);
      const existingGatewayCount = await stores.gatewayStore.countByOrg(orgId);
      if (existingGatewayCount >= MAX_GATEWAYS_PER_ORG) {
        throw new RuleViolationError({
          message: `Organization has reached the maximum limit of ${MAX_GATEWAYS_PER_ORG} gateways`
        });
      }

      const created = Gateway.create({ orgId, name });
      await stores.gatewayStore.insert(created);
      await this.resourceAuthMethodService
        .within(tx)
        .bind({ resource: { type: ResourceType.Gateway, id: created.id }, authMethod: binding });
      return created;
    });

    // The bind just committed, so a lagging replica could still miss it.
    const resource = { type: ResourceType.Gateway, id: gateway.id };
    const view = await this.resourceAuthMethodService.getView({
      resource,
      orgId,
      legacyIdentityId: null,
      readFrom: ReadFrom.Primary
    });
    // The legacy router answered this with a 401; kept.
    if (!view) throw new AuthenticationRefusedError({ message: "Auth method missing after create" });
    const canRevoke = await this.resourceAuthMethodService.canRevoke({
      resource,
      tokenVersion: gateway.tokenVersion,
      legacyIdentityId: null
    });
    return { gateway: gateway.toJSON(), authMethod: view, canRevoke };
  }

  // Setting an auth method dials the customer's cluster, so the two halves of an update cannot share a transaction.
  // Checking the name first means the ordinary refusal lands before the auth method is committed; the store's unique
  // check in renameGateway still covers the race.
  async assertGatewayNameAvailable({
    actor,
    gatewayId,
    name
  }: {
    actor: TActorContext;
    gatewayId: string;
    name: string;
  }): Promise<void> {
    const gateway = await this.assertCanEditGateway(actor, gatewayId);
    if (gateway.name === name) return;

    const existing = await this.gatewayStore.findByName({ orgId: actor.org.id, name });
    if (existing && existing.id !== gatewayId) {
      throw new RuleViolationError({ message: `A gateway named "${name}" already exists` });
    }
  }

  async renameGateway({
    actor,
    gatewayId,
    name
  }: {
    actor: TActorContext;
    gatewayId: string;
    name: string;
  }): Promise<{ gateway: TGatewayRecord | null; previousName: string }> {
    const gateway = await this.assertCanEditGateway(actor, gatewayId);
    if (gateway.name === name) return { gateway: gateway.toJSON(), previousName: name };

    const renamed = await this.gatewayStore.rename(gateway.id, name);
    return { gateway: renamed ? renamed.toJSON() : null, previousName: gateway.name };
  }

  async deleteGatewayById({ actor, id }: { actor: TActorContext; id: string }): Promise<TGatewayRecord> {
    const gateway = await this.gatewayStore.findInOrg({ id, orgId: actor.org.id });
    if (!gateway) throw new EntityNotFoundError({ message: `Gateway ${id} not found` });

    await this.assertOrgPermission(actor, OrgPermissionGatewayActions.DeleteGateways, gateway.orgId);

    const proxyDependents = await this.kubernetesGatewayReview.listReviewDependentNames(gateway.id);
    if (proxyDependents.length) {
      throw new RuleViolationError({
        message: `Gateway '${gateway.name}' reviews Kubernetes tokens for ${proxyDependents.map((dependent) => `'${dependent}'`).join(", ")}. Point those gateways at a different reviewer before deleting this one.`
      });
    }

    // app_connections.gatewayId has no foreign key, so nothing in the database stops a delete that would leave a
    // connection routing through a gateway that no longer exists.
    const appConnections = await this.gatewayUsageReader.listKindForGateway(
      GatewayUsageKind.AppConnections,
      gateway.id
    );
    if (appConnections.length) {
      throw new RuleViolationError({
        message: `Gateway '${gateway.name}' is used by app connection(s) ${appConnections.map((connection) => `'${connection.name}'`).join(", ")}. Remove the gateway from those connections, or select a different gateway on them, before deleting it.`
      });
    }

    const deleted = await this.gatewayStore.delete(gateway.id);
    if (!deleted) throw new EntityNotFoundError({ message: `Gateway ${id} not found` });
    return deleted.toJSON();
  }

  async listGateways({
    actor
  }: {
    actor: TActorContext;
  }): Promise<(TGatewayListItem & { connectedResourcesCount: number })[]> {
    await this.assertOrgPermission(actor, OrgPermissionGatewayActions.ListGateways);

    const gateways = await this.gatewayStore.listByOrg(actor.org.id);
    if (gateways.length === 0) return [];

    const counts = await this.gatewayUsageReader.countForGateways(gateways.map((gateway) => gateway.id));
    return gateways.map((gateway) => ({
      ...gateway,
      connectedResourcesCount: counts.get(gateway.id) ?? 0
    }));
  }

  async getConnectedResources({
    actor,
    gatewayId
  }: {
    actor: TActorContext;
    gatewayId: string;
  }): Promise<TGatewayConnectedResources> {
    const gateway = await this.gatewayStore.findInOrg({ id: gatewayId, orgId: actor.org.id });
    if (!gateway) throw new EntityNotFoundError({ message: `Gateway ${gatewayId} not found` });

    await this.assertOrgPermission(actor, OrgPermissionGatewayActions.ListGateways, gateway.orgId);

    return this.gatewayUsageReader.listForGateway(gatewayId);
  }

  async getGatewayById({ actor, gatewayId }: { actor: TActorContext; gatewayId: string }): Promise<TGatewayDetail> {
    const gateway = await this.gatewayStore.findWithOrgName(gatewayId);
    if (!gateway) throw new EntityNotFoundError({ message: `Gateway ${gatewayId} not found` });

    await this.assertOrgPermission(actor, OrgPermissionGatewayActions.ListGateways);
    if (gateway.orgId !== actor.org.id) {
      throw new EntityNotFoundError({ message: `Gateway ${gatewayId} not found` });
    }

    const resource = { type: ResourceType.Gateway, id: gateway.id };
    const legacyIdentityId = gateway.identityId ?? null;
    const authMethod = await this.resourceAuthMethodService.getView({
      resource,
      orgId: gateway.orgId,
      legacyIdentityId
    });
    if (!authMethod) throw new EntityNotFoundError({ message: "Gateway has no auth method configured" });

    const canRevoke = await this.resourceAuthMethodService.canRevoke({
      resource,
      tokenVersion: gateway.tokenVersion,
      legacyIdentityId
    });
    return {
      ...gateway,
      canRevoke,
      authMethod,
      reportedStatus: readStoredStatus(GatewayReportedStatusSchema, gateway.reportedStatus),
      reportedStatusAt: gateway.reportedStatusAt ?? null,
      probeStatus: readStoredStatus(GatewayProbeStatusSchema, gateway.probeStatus),
      probeStatusAt: gateway.probeStatusAt ?? null
    };
  }

  async registerGateway({
    actor,
    relayName,
    directAddress,
    name,
    tokenVersion,
    userAgent
  }: TAgentConnectInput & {
    actor: TActorContext;
    name?: string;
  }): Promise<TGatewayAgentCredentials> {
    await this.assertDirectAddressAllowed(directAddress);
    const orgId = actor.org.id;
    const actorId = actor.principal.id;
    const orgCas = await this.orgGatewayCaService.getOrgCas(orgId);

    // Enrollment-flow gateways authenticate with a gateway access token: the row already exists.
    if (actor.principal.type === ActorType.GATEWAY) {
      return this.connectAgent({
        orgId,
        gatewayId: actorId,
        orgCas,
        relayName,
        directAddress,
        tokenVersion,
        userAgent
      });
    }

    await this.assertOrgPermission(actor, OrgPermissionGatewayActions.CreateGateways);

    if (!name) throw new RuleViolationError({ message: "Gateway name is required" });
    if (!relayName && !directAddress) {
      throw new RuleViolationError({ message: "A relay name or direct address is required" });
    }

    const relay = relayName ? await this.findRelayByName(orgId, relayName) : null;
    if (relayName && !relay) throw new EntityNotFoundError({ message: `Relay ${relayName} not found` });

    const gateway = await this.transactionRunner.run(({ stores }) =>
      stores.gatewayStore.upsertForIdentity(
        Gateway.create({
          orgId,
          name,
          identityId: actorId,
          relayId: relay?.id ?? null,
          directAddress: directAddress ?? null,
          ...cliVersionFields(userAgent)
        })
      )
    );

    return this.issueAgentCredentials({
      orgId,
      orgCas,
      relayName: relay?.name,
      gateway: { id: gateway.id, name: gateway.name, directAddress: gateway.directAddress }
    });
  }

  async connectGateway({
    orgId,
    actorId,
    actorType,
    relayName,
    directAddress,
    tokenVersion,
    userAgent
  }: TAgentConnectInput & {
    orgId: string;
    actorId: string;
    actorType: ActorType;
  }): Promise<TGatewayAgentCredentials> {
    await this.assertDirectAddressAllowed(directAddress);
    const orgCas = await this.orgGatewayCaService.getOrgCas(orgId);

    if (actorType !== ActorType.GATEWAY) {
      throw new RuleViolationError({ message: "Invalid actor type for gateway connect" });
    }
    return this.connectAgent({
      orgId,
      gatewayId: actorId,
      orgCas,
      relayName,
      directAddress,
      tokenVersion,
      userAgent
    });
  }

  async heartbeat({
    actor,
    capabilities,
    userAgent,
    status
  }: {
    actor: TActorContext;
    userAgent?: string;
    capabilities?: TGatewayCapabilities;
    status?: unknown;
  }): Promise<void> {
    const report = {
      capabilities: capabilities ?? {},
      ...cliVersionFields(userAgent),
      reportedStatus: parseReportedStatus(actor.principal.id, status)
    };

    if (actor.principal.type === ActorType.GATEWAY) {
      const gateway = await this.gatewayStore.findById(actor.principal.id);
      if (!gateway || gateway.orgId !== actor.org.id) {
        throw new EntityNotFoundError({ message: `Gateway ${actor.principal.id} not found.` });
      }
      await this.gatewayStore.saveAgentReport(gateway.id, report);
      await this.probeAllTransports(gateway.id);
      return;
    }

    await this.assertOrgPermission(actor, OrgPermissionGatewayActions.CreateGateways);

    const gateway = await this.gatewayStore.findByIdentity({
      identityId: actor.principal.id,
      orgId: actor.org.id
    });
    if (!gateway) {
      throw new EntityNotFoundError({
        message: `Gateway for identity ${actor.principal.id} not found.`
      });
    }

    await this.gatewayStore.saveAgentReport(gateway.id, report);
    await this.probeAllTransports(gateway.id);
  }

  async triggerHeartbeat({ actor, id }: { actor: TActorContext; id: string }): Promise<void> {
    const gateway = await this.gatewayStore.findInOrg({ id, orgId: actor.org.id });
    if (!gateway) throw new EntityNotFoundError({ message: `Gateway ${id} not found` });

    await this.assertOrgPermission(actor, OrgPermissionGatewayActions.ListGateways, gateway.orgId);

    let probeResults: TGatewayProbeResult[] | undefined;
    try {
      await this.probeAllTransports(gateway.id, (results) => {
        probeResults = results;
      });
    } catch (error) {
      if (!probeResults) throw error;
      throw new RuleViolationError({
        message: describeProbeFailures({ transports: probeResults })
      });
    }
  }

  async reportMetrics({
    actor,
    activeChannels
  }: {
    actor: TActorContext;
    activeChannels: number;
  }): Promise<{ gatewayId: string; activeChannels: number }> {
    let gateway: Gateway | null;
    if (actor.principal.type === ActorType.GATEWAY) {
      gateway = await this.gatewayStore.findById(actor.principal.id);
    } else {
      // An identity whose gateway permission was revoked must not keep steering pool routing.
      await this.assertOrgPermission(actor, OrgPermissionGatewayActions.CreateGateways);
      gateway = await this.gatewayStore.findByIdentity({
        identityId: actor.principal.id,
        orgId: actor.org.id
      });
    }

    if (!gateway || gateway.orgId !== actor.org.id) {
      throw new EntityNotFoundError({
        message: `Gateway with ID '${actor.principal.id}' not found`
      });
    }

    // Not a liveness signal: a load report only proves the gateway can reach us, while the heartbeat proves we can
    // reach it back over one of its transports.
    await this.loadCache.recordReportedLoad(gateway.id, activeChannels);

    return { gatewayId: gateway.id, activeChannels };
  }

  async getPamSessionKey({ actor }: { actor: TActorContext }): Promise<Buffer> {
    // Gateway actors are already authenticated by their access token.
    const isGatewayActor = actor.principal.type === ActorType.GATEWAY;
    if (!isGatewayActor) {
      await this.assertOrgPermission(actor, OrgPermissionGatewayActions.CreateGateways);
    }

    // Fetched before the transaction: KMS must not hold a second pool connection while this one is open.
    const { encryptor, decryptor } = await this.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId: actor.org.id
    });

    return this.transactionRunner.run(async ({ stores }) => {
      // The identity lookup has no org filter, as it never had.
      const gateway = isGatewayActor
        ? await stores.gatewayStore.findById(actor.principal.id)
        : await stores.gatewayStore.findByIdentity({ identityId: actor.principal.id });
      if (!gateway) throw new EntityNotFoundError({ message: "Gateway not found" });

      if (gateway.encryptedPamSessionKey) {
        return decryptor({ cipherTextBlob: gateway.encryptedPamSessionKey });
      }

      await stores.gatewayLocks.pamSessionKey(gateway.id);
      // Re-read under the lock: a request that waited on it must return the key the first one stored.
      const locked = await stores.gatewayStore.findById(gateway.id, { readFrom: ReadFrom.Primary });
      if (locked?.encryptedPamSessionKey) {
        return decryptor({ cipherTextBlob: locked.encryptedPamSessionKey });
      }

      const pamSessionKey = crypto.randomBytes(32);
      await stores.gatewayStore.saveEncryptedPamSessionKey(
        gateway.id,
        encryptor({ plainText: pamSessionKey }).cipherTextBlob
      );
      return pamSessionKey;
    });
  }

  private async assertOrgPermission(actor: TActorContext, action: OrgPermissionGatewayActions, orgId?: string) {
    const permission = await this.orgPermissionService.getOrgPermission({ actor, orgId });
    permission.assert({ action, subject: OrgPermissionSubjects.Gateway });
  }

  private async assertCanEditGateway(actor: TActorContext, gatewayId: string): Promise<Gateway> {
    const gateway = await this.gatewayStore.findInOrg({ id: gatewayId, orgId: actor.org.id });
    if (!gateway) throw new EntityNotFoundError({ message: `Gateway ${gatewayId} not found` });

    await this.assertOrgPermission(actor, OrgPermissionGatewayActions.EditGateways, gateway.orgId);
    return gateway;
  }

  private async prepareBinding(
    actor: TActorContext,
    authMethod: TCreateGatewayAuthMethod
  ): Promise<TBindAuthMethodInput> {
    if (authMethod.method !== ResourceAuthMethodType.Kubernetes) return authMethod;

    const orgId = actor.org.id;
    const { config } = authMethod;
    // A gateway being created cannot be its own reviewer or sit in a review chain yet, so only the attach check runs.
    if (config.gatewayV2Id || config.gatewayPoolId) {
      await this.gatewayAttachService.assertKubernetesProxyAttachable({ actor, proxy: config });
    }
    await this.resourceAuthMethodService.preflightKubernetes({
      orgId,
      config,
      proxyResolver: this.kubernetesGatewayReview.buildProxyResolver()
    });
    const secrets = await this.resourceAuthMethodService.encryptKubernetesSecrets(orgId, {
      caCertificate: config.caCertificate,
      tokenReviewerJwt: config.tokenReviewerJwt
    });
    return { method: ResourceAuthMethodType.Kubernetes, config: { ...config, ...secrets } };
  }

  private async assertDirectAddressAllowed(directAddress: string | undefined) {
    if (!directAddress) return;
    if (this.isCloud) {
      throw new RuleViolationError({
        message: "Direct gateway connections are not available on Infisical Cloud"
      });
    }
    // Once per address change rather than once per dial, since this resolves DNS.
    await this.hostValidationClient.assertDirectAddressDialable(directAddress);
  }

  private async findRelayByName(orgId: string, name: string): Promise<Relay | null> {
    return (
      (await this.relayStore.findByName({ name, orgId })) ?? (await this.relayStore.findByName({ name, orgId: null }))
    );
  }

  // A gateway agent declares its full transport set on every connect, so a transport it omits is removed.
  private async connectAgent({
    orgId,
    gatewayId,
    orgCas,
    relayName,
    directAddress,
    tokenVersion,
    userAgent
  }: TAgentConnectInput & {
    orgId: string;
    gatewayId: string;
    orgCas: TOrgGatewayCas;
  }): Promise<TGatewayAgentCredentials> {
    const gateway = await this.gatewayStore.findById(gatewayId);
    if (!gateway || gateway.orgId !== orgId) {
      throw new EntityNotFoundError({ message: `Gateway ${gatewayId} not found` });
    }

    let relay: Relay | null = null;
    if (relayName) {
      relay = await this.findRelayByName(orgId, relayName);
      if (!relay) throw new EntityNotFoundError({ message: `Relay ${relayName} not found` });
    } else if (!directAddress && gateway.relayId) {
      relay = await this.relayStore.findById(gateway.relayId);
      if (!relay) throw new EntityNotFoundError({ message: "No relay associated with this gateway" });
    } else if (!directAddress) {
      throw new EntityNotFoundError({
        message: "No connection transport associated with this gateway"
      });
    }

    // Revoking clears a gateway's transports and bumps its token version, so the write lands only while the version
    // this request authenticated with is still current; otherwise a connect racing a revoke would undo it.
    if (tokenVersion === undefined) throw new AuthenticationRefusedError({ message: TOKEN_REVOKED_MESSAGE });
    const transports = {
      // In relay mode the CLI only starts heartbeating once it reaches the relay, so a gateway that cannot reach its
      // relay reports its version here and nowhere else.
      ...cliVersionFields(userAgent),
      directAddress: directAddress ?? null,
      directHeartbeat: directAddress === gateway.directAddress ? gateway.directHeartbeat : null,
      heartbeat: relay?.id === gateway.relayId ? gateway.heartbeat : null,
      relayId: relay?.id ?? null
    };
    const written = await this.gatewayStore.writeTransports({
      id: gateway.id,
      tokenVersion,
      transports: gateway.rearmsOfflineAlert(transports) ? { ...transports, healthAlertedAt: null } : transports
    });
    if (!written) throw new AuthenticationRefusedError({ message: TOKEN_REVOKED_MESSAGE });

    return this.issueAgentCredentials({
      orgId,
      orgCas,
      relayName: relay?.name,
      gateway: { id: gateway.id, name: gateway.name, directAddress: transports.directAddress }
    });
  }

  private async issueAgentCredentials({
    orgId,
    orgCas,
    relayName,
    gateway
  }: {
    orgId: string;
    orgCas: TOrgGatewayCas;
    relayName?: string;
    gateway: { id: string; name: string; directAddress: string | null };
  }): Promise<TGatewayAgentCredentials> {
    const alg = keyAlgorithmToAlgCfg(CertKeyAlgorithm.RSA_2048);
    const serverCaCert = new x509.X509Certificate(new Uint8Array(orgCas.gatewayServerCaCertificate));
    const rootCaCert = new x509.X509Certificate(new Uint8Array(orgCas.rootGatewayCaCertificate));
    const clientCaCert = new x509.X509Certificate(new Uint8Array(orgCas.gatewayClientCaCertificate));
    const serverCaKey = await crypto.nativeCrypto.subtle.importKey(
      "pkcs8",
      crypto.nativeCrypto
        .createPrivateKey({ key: orgCas.gatewayServerCaPrivateKey, format: "der", type: "pkcs8" })
        .export({ format: "der", type: "pkcs8" }),
      alg,
      true,
      ["sign"]
    );

    const { certificate, privateKey } = await issueGatewayServerCertificate({
      orgId,
      gateway,
      caCertificate: serverCaCert,
      caPrivateKey: serverCaKey
    });

    const relayCredentials = relayName
      ? await this.relayCredentialIssuer.getCredentialsForGateway({
          relayName,
          orgId,
          gatewayId: gateway.id,
          gatewayName: gateway.name
        })
      : undefined;

    return {
      gatewayId: gateway.id,
      gatewayName: gateway.name,
      directAddress: gateway.directAddress ?? undefined,
      relayHost: relayCredentials?.relayHost,
      pki: {
        serverCertificate: certificate.toString("pem"),
        serverPrivateKey: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
        clientCertificateChain: constructPemChain([clientCaCert, rootCaCert])
      },
      ssh: relayCredentials
        ? {
            clientCertificate: relayCredentials.clientSshCert,
            clientPrivateKey: relayCredentials.clientSshPrivateKey,
            serverCAPublicKey: relayCredentials.serverCAPublicKey
          }
        : undefined
    };
  }

  private async probeTransport(gatewayId: string, transport: GatewayTransport) {
    const connectionDetails = await this.gatewayConnectionService.getPlatformConnectionDetailsByGatewayId({
      gatewayId,
      targetHost: "health-check",
      targetPort: 443,
      transport
    });
    if (!connectionDetails) {
      throw new EntityNotFoundError({
        message: `Gateway connection details for gateway ${gatewayId} not found.`
      });
    }

    const reply = await this.gatewayProbeClient.probe(connectionDetails);
    if (!reply) throw new RuleViolationError({ message: `Gateway ${gatewayId} is not reachable` });

    const at = new Date();
    try {
      await this.gatewayStore.recordProbe(gatewayId, {
        transport: transport === GatewayTransport.Direct ? "direct" : "relay",
        at,
        heartbeatTTL: parseHeartbeatTtl(gatewayId, reply)
      });
    } catch (err) {
      const recordErr = err instanceof Error ? err : new Error(String(err));
      probeRecordErrors.add(recordErr);
      throw recordErr;
    }
    return at;
  }

  private async probeAllTransports(gatewayId: string, onResults?: (results: TGatewayProbeResult[]) => void) {
    const gateway = await this.gatewayStore.findById(gatewayId);
    if (!gateway) throw new EntityNotFoundError({ message: `Gateway ${gatewayId} not found` });

    const transports = gateway.transports();
    if (transports.length === 0) {
      throw new RuleViolationError({
        message: `Gateway ${gatewayId} has no configured connection transport`
      });
    }

    const results = await Promise.allSettled(transports.map((transport) => this.probeTransport(gatewayId, transport)));

    // One transport failing raises nothing, so log it and store it, or a broken direct path stays invisible.
    const probedAt = new Date();
    const probeResults: TGatewayProbeResult[] = [];
    results.forEach((result, index) => {
      const transport = transports[index] === GatewayTransport.Direct ? "direct" : "relay";
      if (result.status === "fulfilled") {
        probeResults.push({ transport, ok: true, at: result.value.toISOString() });
        return;
      }
      const err = result.reason instanceof Error ? result.reason : new Error(String(result.reason));
      logger?.warn(
        { gatewayId, transport: transports[index], err },
        `Gateway ${gatewayId} health probe failed on its ${transports[index]} transport`
      );
      // The gateway answered; only storing that failed, which says nothing about the network.
      if (probeRecordErrors.has(err)) return;
      probeResults.push(buildProbeFailure(transport, probedAt, err));
    });
    onResults?.(probeResults);
    try {
      await this.gatewayStore.saveProbeStatus(gatewayId, { transports: probeResults }, probedAt);
    } catch (err) {
      logger?.warn({ gatewayId, err }, `Unable to store the health probe result [gatewayId=${gatewayId}]`);
    }

    if (results.every((result) => result.status === "rejected")) {
      await this.gatewayStore.recordProbe(gatewayId, {
        transport: "none",
        at: new Date(),
        heartbeatTTL: 0
      });
      const failure = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
      if (failure?.reason instanceof Error) throw failure.reason;
      throw new RuleViolationError({
        message: `Gateway ${gatewayId} is not reachable on any configured transport`
      });
    }
  }
}
