import { IdentityAuthMethod } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, PermissionDeniedError } from "@app/domains/lib/errors";
import { TTransaction } from "@app/domains/lib/transactions";
import { OrgPermissionIdentityActions } from "@app/domains/platform/organizations/ce/module";

import { AccessTokenPolicy, TrustedIpsSubject, TTrustedIp } from "../models/access-token-policy";
import { IdentityAuthMethodChange } from "../models/identity-events";
import {
  TAuthMethodAction,
  TAuthMethodAdminService,
  TAuthMethodChange,
  TAuthMethodCredential,
  TMachineIdentitiesStores,
  TManagedIdentity
} from "../services/dependencies";
import { buildIdentityAuthMethodChangedEvent } from "../services/helpers/identity-auth-method-event";
import { buildMachineIdentitiesStores } from "./build-machine-identities-stores";
import { FakeAccessTokenService } from "./fake-access-token-service";

// Manages identities a test seeded with seedManaged; any other is not found. validatePolicy applies the real model
// rules; IP allowlisting is allowed unless a test turns it off, and every action unless a test refuses it. runChange runs the write on in-memory stores and keeps
// the event it would emit.
export class FakeAuthMethodAdminService implements TAuthMethodAdminService {
  private readonly managed = new Map<string, TManagedIdentity>();

  readonly checks: {
    identityId: string;
    action: TAuthMethodAction | OrgPermissionIdentityActions.Read | OrgPermissionIdentityActions.Edit;
  }[] = [];

  readonly emitted: ReturnType<typeof buildIdentityAuthMethodChangedEvent>[] = [];

  readonly revoked: { identityId: string; authMethod: IdentityAuthMethod }[] = [];

  isIpAllowlistingAllowed = true;

  // Actions the actor lacks: their checks refuse with a PermissionDeniedError, as assertCanManage does.
  readonly refusedActions = new Set<
    TAuthMethodAction | OrgPermissionIdentityActions.Read | OrgPermissionIdentityActions.Edit
  >();

  constructor(
    readonly stores = buildMachineIdentitiesStores(),
    readonly accessTokenService: FakeAccessTokenService = new FakeAccessTokenService()
  ) {}

  seedManaged(managed: TManagedIdentity): this {
    this.managed.set(managed.identity.id, managed);
    return this;
  }

  async assertCanManage({
    identityId,
    action
  }: {
    actor: TActorContext;
    identityId: string;
    action: TAuthMethodAction;
    baseMessage: string;
    guardInstanceAdmin?: boolean;
    notFoundMessage?: string;
  }): Promise<TManagedIdentity> {
    return this.check(identityId, action);
  }

  async assertCanAccess({
    identityId,
    action
  }: {
    actor: TActorContext;
    identityId: string;
    action: OrgPermissionIdentityActions.Read | OrgPermissionIdentityActions.Edit;
    guardInstanceAdmin?: boolean;
  }): Promise<TManagedIdentity> {
    return this.check(identityId, action);
  }

  async parseTrustedIps({
    trustedIps,
    subject
  }: {
    orgId: string;
    trustedIps: { ipAddress: string }[];
    subject: TrustedIpsSubject;
  }): Promise<TTrustedIp[]> {
    return AccessTokenPolicy.parseTrustedIps(trustedIps, {
      isIpAllowlistingAllowed: this.isIpAllowlistingAllowed,
      subject
    });
  }

  async validatePolicy({
    trustedIps,
    trustedIpsSubject,
    policy,
    existing
  }: {
    orgId: string;
    trustedIps?: { ipAddress: string }[];
    trustedIpsSubject: TrustedIpsSubject;
    policy: Partial<Omit<ReturnType<AccessTokenPolicy["toJSON"]>, "accessTokenTrustedIps">>;
    existing?: AccessTokenPolicy;
  }): Promise<AccessTokenPolicy> {
    const parsedIps = trustedIps
      ? AccessTokenPolicy.parseTrustedIps(trustedIps, {
          isIpAllowlistingAllowed: this.isIpAllowlistingAllowed,
          subject: trustedIpsSubject
        })
      : undefined;
    if (existing) {
      return existing.update({ ...policy, accessTokenTrustedIps: parsedIps });
    }
    return AccessTokenPolicy.create({
      accessTokenTTL: policy.accessTokenTTL ?? 0,
      accessTokenMaxTTL: policy.accessTokenMaxTTL ?? 0,
      accessTokenNumUsesLimit: policy.accessTokenNumUsesLimit ?? 0,
      accessTokenPeriod: policy.accessTokenPeriod ?? 0,
      accessTokenTrustedIps: parsedIps ?? []
    });
  }

  async runChange<T>(
    change: Omit<TAuthMethodChange, "credential"> & {
      actor: TActorContext;
      credential?: TAuthMethodCredential | ((written: T) => TAuthMethodCredential);
    },
    write: (ctx: { stores: TMachineIdentitiesStores; tx: TTransaction }) => Promise<T>
  ): Promise<T> {
    const written = await this.stores.transactionRunner.run(async (ctx) => {
      const result = await write(ctx);
      if (change.change === IdentityAuthMethodChange.Removed) {
        this.revoked.push({ identityId: change.identity.id, authMethod: change.authMethod });
        await this.accessTokenService
          .within(ctx.tx)
          .insertAuthMethodRevocation({ identityId: change.identity.id, authMethod: change.authMethod });
      }
      this.emitted.push(
        buildIdentityAuthMethodChangedEvent({
          identity: change.identity,
          orgId: change.orgId,
          authMethod: change.authMethod,
          change: change.change,
          actorType: change.actor.principal.type,
          actorId: change.actor.principal.id,
          credential: typeof change.credential === "function" ? change.credential(result) : change.credential
        })
      );
      return result;
    });
    if (change.change === IdentityAuthMethodChange.Removed) {
      await this.accessTokenService.bumpRevocationVersion(change.identity.id);
    }
    return written;
  }

  private check(
    identityId: string,
    action: TAuthMethodAction | OrgPermissionIdentityActions.Read | OrgPermissionIdentityActions.Edit
  ): TManagedIdentity {
    const managed = this.managed.get(identityId);
    if (!managed) throw new EntityNotFoundError({ message: `Failed to find identity with ID ${identityId}` });
    this.checks.push({ identityId, action });
    if (this.refusedActions.has(action)) throw new PermissionDeniedError({ message: "You are not allowed to do this" });
    return managed;
  }
}
