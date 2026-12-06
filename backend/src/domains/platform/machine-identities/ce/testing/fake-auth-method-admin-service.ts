import { IdentityAuthMethod } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError } from "@app/domains/lib/errors";
import { TTransaction } from "@app/domains/lib/transactions";

import { AccessTokenPolicy, MissingTtlFallback, TrustedIpsSubject } from "../models/access-token-policy";
import {
  TAuthMethodAction,
  TAuthMethodAdminService,
  TAuthMethodChange,
  TMachineIdentitiesStores,
  TManagedIdentity
} from "../services/dependencies";
import { buildIdentityAuthMethodChangedEvent } from "../services/helpers/identity-auth-method-event";
import { buildMachineIdentitiesStores } from "./build-machine-identities-stores";
import { FakeAccessTokenService } from "./fake-access-token-service";

// Manages identities a test seeded with seedManaged; any other is not found. validatePolicy applies the real model
// rules; IP allowlisting is allowed unless a test turns it off. runChange runs the write on in-memory stores and keeps
// the event it would emit.
export class FakeAuthMethodAdminService implements TAuthMethodAdminService {
  private readonly managed = new Map<string, TManagedIdentity>();

  readonly checks: { identityId: string; action: TAuthMethodAction }[] = [];

  readonly emitted: ReturnType<typeof buildIdentityAuthMethodChangedEvent>[] = [];

  readonly revoked: { identityId: string; authMethod: IdentityAuthMethod }[] = [];

  isIpAllowlistingAllowed = true;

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
    isActorSuperAdmin?: boolean;
  }): Promise<TManagedIdentity> {
    const managed = this.managed.get(identityId);
    if (!managed) throw new EntityNotFoundError({ message: `Failed to find identity with ID ${identityId}` });
    this.checks.push({ identityId, action });
    return managed;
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
    existing?: { policy: AccessTokenPolicy; missingTtlFallback: MissingTtlFallback };
  }): Promise<AccessTokenPolicy> {
    const parsedIps = trustedIps
      ? AccessTokenPolicy.parseTrustedIps(trustedIps, {
          isIpAllowlistingAllowed: this.isIpAllowlistingAllowed,
          subject: trustedIpsSubject
        })
      : undefined;
    if (existing) {
      return existing.policy.update({ ...policy, accessTokenTrustedIps: parsedIps }, existing.missingTtlFallback);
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
    change: TAuthMethodChange & { actor: TActorContext },
    write: (ctx: { stores: TMachineIdentitiesStores; tx: TTransaction }) => Promise<T>
  ): Promise<T> {
    return this.stores.transactionRunner.run(async (ctx) => {
      const result = await write(ctx);
      this.emitted.push(
        buildIdentityAuthMethodChangedEvent({
          identity: change.identity,
          orgId: change.orgId,
          authMethod: change.authMethod,
          change: change.change,
          actorType: change.actor.principal.type,
          actorId: change.actor.principal.id,
          credential: change.credential
        })
      );
      return result;
    });
  }

  async afterRevoke(input: { identityId: string; authMethod: IdentityAuthMethod }): Promise<void> {
    this.revoked.push(input);
    await this.accessTokenService.revokeAllForAuthMethod(input);
    await this.accessTokenService.invalidateTrustedIps(input);
  }
}
