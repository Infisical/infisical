import { IdentityAuthMethod } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, PermissionDeniedError } from "@app/domains/lib/errors";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import { TEventEmitterService } from "@app/domains/platform/events/ce/module";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";
import { OrgPermissionIdentityActions, OrgPermissionSubjects } from "@app/domains/platform/organizations/ce/module";
import {
  ProjectPermissionIdentityActions,
  ProjectPermissionSub,
  TProjectPermissionService
} from "@app/domains/platform/projects/ce/module";

import { AccessTokenPolicy, MissingTtlFallback, TrustedIpsSubject, TTrustedIp } from "../../models/access-token-policy";
import { Identity } from "../../models/identity";
import { IdentityAuthMethodChange } from "../../models/identity-events";
import {
  TAccessTokenService,
  TAuthMethodAction,
  TAuthMethodAdminService,
  TAuthMethodChange,
  TAuthMethodCredential,
  TMachineIdentitiesStores,
  TManagedIdentity
} from "../dependencies";
import { buildIdentityAuthMethodChangedEvent } from "../helpers/identity-auth-method-event";
import { assertIdentityAuthAccessAllowed, TIdentityAuthPermissionDeps } from "../helpers/identity-auth-permission";
import { IdentityDirectory } from "../helpers/identity-directory";
import { assertMayModifyInstanceAdminIdentity } from "../helpers/instance-admin-guard";

export type TAuthMethodAdminServiceDeps = Omit<TIdentityAuthPermissionDeps, "projectPermissionService"> & {
  transactionRunner: TTransactionRunner<TMachineIdentitiesStores>;
  identityDirectory: Pick<IdentityDirectory, "findOrgMemberIdentity">;
  projectPermissionService: Pick<TProjectPermissionService, "getGrantPermissions" | "getProjectPermission">;
  instanceConfigService: Pick<TInstanceConfigService, "isInstanceAdminIdentity">;
  licenseService: Pick<TLicenseService, "getPlan">;
  eventEmitterService: Pick<TEventEmitterService, "within">;
  accessTokenService: Pick<TAccessTokenService, "revokeAllForAuthMethod" | "invalidateTrustedIps">;
};

const PROJECT_READ_ACTION = {
  [OrgPermissionIdentityActions.Read]: ProjectPermissionIdentityActions.Read,
  [OrgPermissionIdentityActions.Edit]: ProjectPermissionIdentityActions.Edit
} as const;

const createPolicy = (
  policy: Partial<Omit<ReturnType<AccessTokenPolicy["toJSON"]>, "accessTokenTrustedIps">>,
  accessTokenTrustedIps: TTrustedIp[]
): AccessTokenPolicy =>
  AccessTokenPolicy.create({
    accessTokenTTL: policy.accessTokenTTL ?? 0,
    accessTokenMaxTTL: policy.accessTokenMaxTTL ?? 0,
    accessTokenNumUsesLimit: policy.accessTokenNumUsesLimit ?? 0,
    accessTokenPeriod: policy.accessTokenPeriod ?? 0,
    accessTokenTrustedIps
  });

// What every auth method's attach, update, revoke and credential routes share: finding the identity through the actor's
// org, the permission checks, the token policy rules, and the change event.
export class AuthMethodAdminService implements TAuthMethodAdminService {
  constructor(private readonly deps: TAuthMethodAdminServiceDeps) {}

  async assertCanManage({
    actor,
    identityId,
    action,
    baseMessage,
    guardInstanceAdmin = true,
    notFoundMessage
  }: {
    actor: TActorContext;
    identityId: string;
    action: TAuthMethodAction;
    baseMessage: string;
    guardInstanceAdmin?: boolean;
    notFoundMessage?: string;
  }): Promise<TManagedIdentity> {
    const managed = await this.$findManaged(actor, identityId, notFoundMessage);
    const { identity } = managed;
    await assertIdentityAuthAccessAllowed(this.deps, {
      identityId,
      identityName: identity.name,
      orgId: managed.orgId,
      projectId: identity.projectId,
      action,
      baseMessage,
      actor
    });
    if (guardInstanceAdmin)
      await assertMayModifyInstanceAdminIdentity(this.deps.instanceConfigService, actor, identityId);
    return managed;
  }

  async assertCanAccess({
    actor,
    identityId,
    action,
    guardInstanceAdmin = false
  }: {
    actor: TActorContext;
    identityId: string;
    action: OrgPermissionIdentityActions.Read | OrgPermissionIdentityActions.Edit;
    guardInstanceAdmin?: boolean;
  }): Promise<TManagedIdentity> {
    const managed = await this.$findManaged(actor, identityId);
    const { projectId } = managed.identity;
    if (projectId) {
      const permission = await this.deps.projectPermissionService.getProjectPermission({ actor, projectId });
      permission.assert({
        action: PROJECT_READ_ACTION[action],
        subject: ProjectPermissionSub.Identity,
        fields: { identityId }
      });
    } else {
      const permission = await this.deps.orgPermissionService.getOrgPermission({ actor, orgId: managed.orgId });
      permission.assert({ action, subject: OrgPermissionSubjects.Identity });
    }
    if (guardInstanceAdmin)
      await assertMayModifyInstanceAdminIdentity(this.deps.instanceConfigService, actor, identityId);
    return managed;
  }

  async parseTrustedIps({
    orgId,
    trustedIps,
    subject
  }: {
    orgId: string;
    trustedIps: { ipAddress: string }[];
    subject: TrustedIpsSubject;
  }): Promise<TTrustedIp[]> {
    const plan = await this.deps.licenseService.getPlan(orgId);
    return AccessTokenPolicy.parseTrustedIps(trustedIps, {
      isIpAllowlistingAllowed: plan.has(PlanFeature.IpAllowlisting),
      subject
    });
  }

  async validatePolicy({
    orgId,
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
    // The TTL rule runs before the plan check, as in legacy, so the update applies twice: once without the IPs.
    if (existing) existing.policy.update(policy, existing.missingTtlFallback);
    else createPolicy(policy, []);

    const parsedIps = trustedIps
      ? await this.parseTrustedIps({ orgId, trustedIps, subject: trustedIpsSubject })
      : undefined;
    if (existing) {
      return existing.policy.update({ ...policy, accessTokenTrustedIps: parsedIps }, existing.missingTtlFallback);
    }
    return createPolicy(policy, parsedIps ?? []);
  }

  async runChange<T>(
    change: Omit<TAuthMethodChange, "credential"> & {
      actor: TActorContext;
      credential?: TAuthMethodCredential | ((written: T) => TAuthMethodCredential);
    },
    write: (ctx: { stores: TMachineIdentitiesStores; tx: TTransaction }) => Promise<T>
  ): Promise<T> {
    const { identity, authMethod } = change;
    const result = await this.deps.transactionRunner.run(async (ctx) => {
      const written = await write(ctx);
      if (change.change === IdentityAuthMethodChange.Removed) {
        await ctx.stores.accessTokenStore.deleteForAuthMethod({ identityId: identity.id, authMethod });
      }
      await this.deps.eventEmitterService.within(ctx.tx).emit([
        buildIdentityAuthMethodChangedEvent({
          identity,
          orgId: change.orgId,
          authMethod,
          change: change.change,
          actorType: change.actor.principal.type,
          actorId: change.actor.principal.id,
          credential: typeof change.credential === "function" ? change.credential(written) : change.credential
        })
      ]);
      return written;
    });

    if (change.change === IdentityAuthMethodChange.Removed) {
      await this.afterRevoke({ identityId: identity.id, authMethod });
    } else if (change.change === IdentityAuthMethodChange.Added || change.change === IdentityAuthMethodChange.Updated) {
      await this.deps.accessTokenService.invalidateTrustedIps({ identityId: identity.id, authMethod });
    }
    return result;
  }

  async afterRevoke(input: { identityId: string; authMethod: IdentityAuthMethod }): Promise<void> {
    // Without this a token issued through the method keeps authenticating until it expires.
    await this.deps.accessTokenService.revokeAllForAuthMethod(input);
    await this.deps.accessTokenService.invalidateTrustedIps(input);
  }

  // Through the identity's org membership, so a parent org's identity invited in is found, then refused: only the org
  // that owns an identity manages its auth.
  private async $findManaged(
    actor: TActorContext,
    identityId: string,
    notFoundMessage = `Failed to find identity with ID ${identityId}`
  ): Promise<TManagedIdentity> {
    const found = await this.deps.identityDirectory.findOrgMemberIdentity({ identityId, orgId: actor.org.id });
    if (!found) throw new EntityNotFoundError({ message: notFoundMessage });
    if (found.identity.orgId !== actor.org.id) {
      throw new PermissionDeniedError({ message: "Sub organization not authorized to access this identity" });
    }
    return { identity: Identity.restore(found.identity), orgId: actor.org.id, authMethods: found.authMethods };
  }
}
