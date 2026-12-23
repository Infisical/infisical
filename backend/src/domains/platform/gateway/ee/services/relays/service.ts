import { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import {
  AuthenticationRefusedError,
  EntityNotFoundError,
  PermissionDeniedError,
  RuleViolationError
} from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { ResourceLimit, TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  OrgPermissionRelayActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import {
  ResourceAuthMethodType,
  ResourceType,
  TAuthMethodView,
  TAwsConfigInput,
  TResourceAuthMethodService
} from "@app/domains/platform/resource-auth/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";

import { TRelayRecord } from "../../../ce/services/dependencies";
import { Relay } from "../../models/relay";
import { TGatewayStore, TGatewayStores, THostValidationClient, TRelayProbeClient, TRelayStore } from "../dependencies";
import { TRelayCaService, TRelayServerCredentials } from "../relay-ca/service";

// The heartbeat presents a throwaway client certificate: these stand in for a connecting gateway and, for an instance
// relay, an org.
const HEARTBEAT_PLACEHOLDER_ID = "00000000-0000-0000-0000-000000000000";
const HEARTBEAT_NAME = "heartbeat";
const HEARTBEAT_CERT_TTL_MS = 60 * 1000;
const HEARTBEAT_TIMEOUT_MS = 15000;

export type TCreateRelayAuthMethod =
  | { method: ResourceAuthMethodType.Aws; config: TAwsConfigInput }
  | { method: ResourceAuthMethodType.Token };

export type TRelayConnectedGateway = { id: string; name: string; createdAt: Date; heartbeat: Date | null };

export type TRelayService = {
  // Legacy v1 registration. With an actor (the org relay's machine identity) it registers an org relay; without one an
  // instance relay, whose caller the router has already checked against the relay auth secret.
  registerRelay(input: { host: string; name: string; actor?: TActorContext }): Promise<TRelayServerCredentials>;
  createRelay(input: {
    name: string;
    host: string;
    authMethod: TCreateRelayAuthMethod;
    actor: TActorContext;
  }): Promise<{ relay: TRelayRecord; authMethod: TAuthMethodView; canRevoke: boolean }>;
  updateRelay(input: { relayId: string; host: string; actor: TActorContext }): Promise<TRelayRecord>;
  deleteRelay(input: { id: string; actor: TActorContext }): Promise<TRelayRecord>;
  // Instance relays first, then the actor's org relays. A gateway lists them without a permission check.
  getRelays(input: { actor: TActorContext }): Promise<TRelayRecord[]>;
  // No permission check.
  getOrgRelay(input: { relayId: string; orgId: string }): Promise<TRelayRecord>;
  // GET /v2/relays/:relayId: the relay, its auth method (ListRelays) and whether its access can be revoked.
  getRelayDetails(input: {
    relayId: string;
    actor: TActorContext;
  }): Promise<{ relay: TRelayRecord; authMethod: TAuthMethodView; canRevoke: boolean }>;
  getConnectedGateways(input: { relayId: string; actor: TActorContext }): Promise<TRelayConnectedGateway[]>;
  // From the relay's own access token. Org relays only.
  connectRelay(input: { relayId: string }): Promise<TRelayServerCredentials>;
  heartbeatRelay(input: { relayId: string }): Promise<void>;
  // Legacy v1 heartbeat, by name. With an actor for an org relay, without one for an instance relay.
  heartbeat(input: { name: string; actor?: TActorContext }): Promise<void>;
};

export class RelayService implements TRelayService {
  constructor(
    private readonly transactionRunner: TTransactionRunner<TGatewayStores>,
    private readonly relayStore: TRelayStore,
    private readonly gatewayStore: TGatewayStore,
    private readonly relayCaService: TRelayCaService,
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly resourceAuthMethodService: TResourceAuthMethodService,
    private readonly relayProbeClient: TRelayProbeClient,
    private readonly hostValidationClient: THostValidationClient,
    private readonly licenseService: TLicenseService
  ) {}

  async registerRelay({
    host,
    name,
    actor
  }: {
    host: string;
    name: string;
    actor?: TActorContext;
  }): Promise<TRelayServerCredentials> {
    const identityId = actor?.principal.id;
    const orgId = actor?.org.id;

    await this.hostValidationClient.assertRelayHostValid(host);

    let relay: Relay;
    if (actor && identityId && orgId) {
      const permission = await this.orgPermissionService.getOrgPermission({ actor });
      permission.assert({ action: OrgPermissionRelayActions.CreateRelays, subject: OrgPermissionSubjects.Relay });

      relay = await this.transactionRunner.run(async ({ stores }) => {
        const existing = await stores.relayStore.findByIdentity({ identityId, orgId });
        if (existing && (existing.host !== host || existing.name !== name)) {
          throw new RuleViolationError({
            message: `Machine identity already has an existing relay with the name "${existing.name}" and host "${existing.host}". Delete the existing relay or use a different machine identity.`
          });
        }
        if (existing) return existing;

        const created = Relay.create({ host, name, identityId, orgId });
        await stores.relayStore.insert(created);
        return created;
      });
    } else {
      relay = await this.transactionRunner.run(async ({ stores }) => {
        const existing = await stores.relayStore.findByName({ name, orgId: null });
        if (existing && existing.host !== host) {
          return (await stores.relayStore.updateHost(existing.id, host)) ?? existing;
        }
        if (existing) return existing;

        const created = Relay.create({ host, name, orgId: null });
        await stores.relayStore.insert(created);
        return created;
      });
    }

    return this.relayCaService.issueRelayServerCredentials({ host, orgId: relay.orgId });
  }

  async createRelay({
    name,
    host,
    authMethod,
    actor
  }: {
    name: string;
    host: string;
    authMethod: TCreateRelayAuthMethod;
    actor: TActorContext;
  }): Promise<{ relay: TRelayRecord; authMethod: TAuthMethodView; canRevoke: boolean }> {
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: OrgPermissionRelayActions.CreateRelays, subject: OrgPermissionSubjects.Relay });

    await this.hostValidationClient.assertRelayHostValid(host);

    const limits = await this.licenseService.getResourceLimits(actor.org.id);
    const relay = Relay.create({ name, host, orgId: actor.org.id });
    const resource = { type: ResourceType.Relay, id: relay.id };
    await this.transactionRunner.run(async ({ stores, tx }) => {
      if (limits.max(ResourceLimit.RelaysPerOrg) !== null) {
        limits.assertWithin({
          limit: ResourceLimit.RelaysPerOrg,
          used: await stores.relayStore.countInOrgTree(actor.org.rootOrgId),
          describe: (max) =>
            `Your organization and its sub-organizations already have the maximum of ${max} relays. Delete relays you no longer use before creating another.`
        });
      }
      await stores.relayStore.insert(relay);
      await this.resourceAuthMethodService.within(tx).bind({ resource, authMethod });
    });

    // The bind just committed, so a lagging replica could still miss it.
    const view = await this.resourceAuthMethodService.getView({
      resource,
      orgId: actor.org.id,
      legacyIdentityId: null,
      readFrom: ReadFrom.Primary
    });
    // The legacy router answered this with a 401; kept.
    if (!view) {
      throw new AuthenticationRefusedError({ message: "Auth method missing after create" });
    }
    const canRevoke = await this.resourceAuthMethodService.canRevoke({
      resource,
      tokenVersion: relay.tokenVersion,
      legacyIdentityId: null
    });
    return { relay: relay.toJSON(), authMethod: view, canRevoke };
  }

  async updateRelay({
    relayId,
    host,
    actor
  }: {
    relayId: string;
    host: string;
    actor: TActorContext;
  }): Promise<TRelayRecord> {
    const relay = await this.relayStore.findInOrg({ id: relayId, orgId: actor.org.id });
    if (!relay) {
      throw new EntityNotFoundError({ message: `Relay ${relayId} not found` });
    }

    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: OrgPermissionRelayActions.EditRelays, subject: OrgPermissionSubjects.Relay });

    await this.hostValidationClient.assertRelayHostValid(host);

    const updated = await this.relayStore.updateHost(relayId, host);
    if (!updated) {
      throw new EntityNotFoundError({ message: `Relay ${relayId} not found` });
    }
    return updated.toJSON();
  }

  async deleteRelay({ id, actor }: { id: string; actor: TActorContext }): Promise<TRelayRecord> {
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: OrgPermissionRelayActions.DeleteRelays, subject: OrgPermissionSubjects.Relay });

    const relay = await this.relayStore.findById(id);
    if (!relay || relay.isInstanceRelay() || relay.orgId !== actor.org.id) {
      throw new EntityNotFoundError({ message: "Relay not found" });
    }

    const deleted = await this.relayStore.delete(id);
    if (!deleted) {
      throw new EntityNotFoundError({ message: "Relay not found" });
    }
    return deleted.toJSON();
  }

  async getRelays({ actor }: { actor: TActorContext }): Promise<TRelayRecord[]> {
    if (actor.principal.type !== ActorType.GATEWAY) {
      const permission = await this.orgPermissionService.getOrgPermission({ actor });
      permission.assert({ action: OrgPermissionRelayActions.ListRelays, subject: OrgPermissionSubjects.Relay });
    }

    const instanceRelays = await this.relayStore.list({ orgId: null });
    const orgRelays = await this.relayStore.list({ orgId: actor.org.id });
    return [...instanceRelays, ...orgRelays].map((relay) => relay.toJSON());
  }

  async getOrgRelay({ relayId, orgId }: { relayId: string; orgId: string }): Promise<TRelayRecord> {
    return (await this.findOrgRelay(relayId, orgId)).toJSON();
  }

  async getRelayDetails({
    relayId,
    actor
  }: {
    relayId: string;
    actor: TActorContext;
  }): Promise<{ relay: TRelayRecord; authMethod: TAuthMethodView; canRevoke: boolean }> {
    const relay = await this.findOrgRelay(relayId, actor.org.id);

    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: OrgPermissionRelayActions.ListRelays, subject: OrgPermissionSubjects.Relay });

    const resource = { type: ResourceType.Relay, id: relay.id };
    const view = await this.resourceAuthMethodService.getView({
      resource,
      orgId: actor.org.id,
      legacyIdentityId: relay.identityId
    });
    if (!view) {
      throw new EntityNotFoundError({ message: "Relay has no auth method configured" });
    }
    const canRevoke = await this.resourceAuthMethodService.canRevoke({
      resource,
      tokenVersion: relay.tokenVersion,
      legacyIdentityId: relay.identityId
    });
    return { relay: relay.toJSON(), authMethod: view, canRevoke };
  }

  async getConnectedGateways({
    relayId,
    actor
  }: {
    relayId: string;
    actor: TActorContext;
  }): Promise<TRelayConnectedGateway[]> {
    await this.findOrgRelay(relayId, actor.org.id);

    const permission = await this.orgPermissionService.getOrgPermission({ actor, orgId: actor.org.id });
    permission.assert({ action: OrgPermissionRelayActions.ListRelays, subject: OrgPermissionSubjects.Relay });

    const gateways = await this.gatewayStore.listByRelay(relayId);
    return gateways.map((gateway) => ({
      id: gateway.id,
      name: gateway.name,
      createdAt: gateway.createdAt,
      heartbeat: gateway.heartbeat
    }));
  }

  async connectRelay({ relayId }: { relayId: string }): Promise<TRelayServerCredentials> {
    const relay = await this.relayStore.findById(relayId);
    if (!relay || !relay.orgId) {
      throw new EntityNotFoundError({ message: `Relay ${relayId} not found` });
    }
    return this.relayCaService.issueRelayServerCredentials({ host: relay.host, orgId: relay.orgId });
  }

  async heartbeatRelay({ relayId }: { relayId: string }): Promise<void> {
    const relay = await this.relayStore.findById(relayId);
    if (!relay || !relay.orgId) {
      throw new EntityNotFoundError({ message: `Relay ${relayId} not found` });
    }

    await this.probe(relay, { orgId: relay.orgId, orgName: relay.orgId }, relay.name);
  }

  async heartbeat({ name, actor }: { name: string; actor?: TActorContext }): Promise<void> {
    const identityId = actor?.principal.id;
    const orgId = actor?.org.id;
    const relay = await this.relayStore.findByName({ name, orgId: orgId ?? null });
    if (!relay) {
      throw new EntityNotFoundError({ message: `Relay with name ${name} not found.` });
    }

    let client: { orgId: string; orgName: string };
    if (relay.orgId) {
      if (!actor || !identityId || !orgId || relay.orgId !== orgId) {
        throw new PermissionDeniedError({
          message: "You do not have permission to perform this action on this relay."
        });
      }
      const permission = await this.orgPermissionService.getOrgPermission({ actor });
      permission.assert({ action: OrgPermissionRelayActions.CreateRelays, subject: OrgPermissionSubjects.Relay });
      client = { orgId, orgName: orgId };
    } else {
      client = { orgId: HEARTBEAT_PLACEHOLDER_ID, orgName: HEARTBEAT_NAME };
    }

    await this.probe(relay, client, name);
  }

  private async findOrgRelay(relayId: string, orgId: string): Promise<Relay> {
    const relay = await this.relayStore.findInOrg({ id: relayId, orgId });
    if (!relay) {
      throw new EntityNotFoundError({ message: `Relay ${relayId} not found` });
    }
    return relay;
  }

  // A failed write of the heartbeat also reports the relay unreachable, as legacy did.
  private async probe(relay: Relay, client: { orgId: string; orgName: string }, displayName: string): Promise<void> {
    const credentials = await this.relayCaService.getCredentialsForClient({
      relayId: relay.id,
      orgId: client.orgId,
      orgName: client.orgName,
      gatewayId: HEARTBEAT_PLACEHOLDER_ID,
      gatewayName: HEARTBEAT_NAME,
      duration: HEARTBEAT_CERT_TTL_MS
    });

    try {
      await this.relayProbeClient.probe({
        relayHost: credentials.relayHost,
        clientCertificate: credentials.clientCertificate,
        clientPrivateKey: credentials.clientPrivateKey,
        serverCertificateChain: credentials.serverCertificateChain,
        timeoutMs: HEARTBEAT_TIMEOUT_MS
      });
      await this.relayStore.recordHeartbeat(relay.id, new Date());
    } catch (error) {
      throw new RuleViolationError({
        message: `Relay ${displayName} is not reachable: ${(error as Error).message}`,
        cause: error
      });
    }
  }
}
