import { AccessScope, OrgMembershipRole } from "@app/db/schemas";
import { Actor, TActorContext } from "@app/domains/lib/actor-context";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import {
  TMembershipService,
  TMembershipsTransaction,
  TRetainRole,
  TRoleInput
} from "@app/domains/platform/access-control/ce/module";
import { TAlertLifecycleService } from "@app/domains/platform/alerting/ce/module";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { Meter, TUsageMeteringService } from "@app/domains/platform/license/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";

import { Identity } from "../../models/identity";
import { IDENTITY_AUTHENTICATION_RESOURCE_TYPE } from "../../models/identity-events";
import {
  TAccessTokenService,
  TAccessTokenTransaction,
  TIdentityMetadata,
  TIdentityMetadataInput,
  TMachineIdentitiesStores
} from "../dependencies";

// What a delete needs of the access token service; TAccessTokenService satisfies it.
export type TIdentityRevoker = Pick<TAccessTokenService, "bumpRevocationVersion"> & {
  within(tx: TTransaction): Pick<TAccessTokenTransaction, "insertIdentityRevocation">;
};

export type TIdentityLifecycleDeps = {
  transactionRunner: TTransactionRunner<TMachineIdentitiesStores>;
  membershipService: Pick<TMembershipService, "within">;
  accessTokenService: TIdentityRevoker;
  alertLifecycleService: Pick<TAlertLifecycleService, "within">;
  usageMeteringService: Pick<TUsageMeteringService, "syncSeats" | "emit">;
  instanceConfigService: Pick<TInstanceConfigService, "isInstanceAdminIdentity">;
};

export type TRoleAssignment = { roles: TRoleInput[]; customRoleIds: ReadonlyMap<string, string> };

const INSTANCE_ADMIN_REFUSAL =
  "You are attempting to modify an instance admin identity. This requires elevated instance admin privileges";

const isInstanceAdminActor = ({ principal }: TActorContext) =>
  (principal.type === ActorType.USER && principal.isSuperAdmin) ||
  (principal.type === ActorType.IDENTITY && principal.isInstanceAdmin);

// Shared by the org and project identity services: the write steps every identity create, update and delete takes, so
// the two scopes cannot drift on the transaction they run.
export class IdentityLifecycle {
  constructor(private readonly deps: TIdentityLifecycleDeps) {}

  // Only an instance admin may change or delete an instance admin identity.
  async assertMayModify(actor: TActorContext, identityId: string): Promise<void> {
    if (isInstanceAdminActor(actor)) return;
    if (await this.deps.instanceConfigService.isInstanceAdminIdentity(identityId)) {
      throw new PermissionDeniedError({ message: INSTANCE_ADMIN_REFUSAL });
    }
  }

  // The identity, its org membership and, for a project-owned identity, its project membership. Runs the caller's
  // check first under the same transaction, so a limit it counts cannot be passed by a concurrent create.
  async create({
    identity,
    orgRoles,
    project,
    metadata,
    beforeCreate
  }: {
    identity: Identity;
    orgRoles: TRoleAssignment;
    project?: { projectId: string } & TRoleAssignment;
    metadata?: TIdentityMetadataInput;
    beforeCreate?: (tx: TTransaction) => Promise<void>;
  }): Promise<TIdentityMetadata[]> {
    return this.deps.transactionRunner.run(async ({ stores, tx }) => {
      if (beforeCreate) await beforeCreate(tx);
      await stores.identityStore.insert(identity);
      const memberships = this.deps.membershipService.within(tx);
      await memberships.addMembers({
        scope: { scope: AccessScope.Organization, orgId: identity.orgId },
        actors: [Actor.identity(identity.id)],
        ...orgRoles
      });
      if (project) {
        await memberships.addMembers({
          scope: { scope: AccessScope.Project, orgId: identity.orgId, projectId: project.projectId },
          actors: [Actor.identity(identity.id)],
          roles: project.roles,
          customRoleIds: project.customRoleIds
        });
      }
      return metadata?.length ? IdentityLifecycle.replaceMetadata(memberships, identity, metadata) : [];
    });
  }

  // Saves the name and delete protection when `changed` says they moved, then replaces the metadata when given. The
  // caller's extra writes (a role change) run in the same transaction. Returns the saved identity and the new metadata.
  async update({
    identity,
    changed,
    metadata,
    alsoWrite
  }: {
    identity: Identity;
    changed: boolean;
    metadata?: TIdentityMetadataInput;
    alsoWrite?: (memberships: TMembershipsTransaction) => Promise<void>;
  }): Promise<{ identity: Identity; metadata: TIdentityMetadata[] }> {
    return this.deps.transactionRunner.run(async ({ stores, tx }) => {
      const memberships = this.deps.membershipService.within(tx);
      let saved = identity;
      if (changed) {
        await stores.identityStore.update(identity);
        // The table's trigger moves updatedAt, so read back what was stored.
        saved = (await stores.identityStore.findById(identity.id)) ?? identity;
      }
      if (alsoWrite) await alsoWrite(memberships);
      const written = metadata ? await IdentityLifecycle.replaceMetadata(memberships, saved, metadata) : [];
      return { identity: saved, metadata: written };
    });
  }

  // Refuses every token the identity holds and drops its alerts in the delete's transaction, so a rollback keeps all
  // three. `retainAdmin` is checked by removing the identity's project membership first, under the last-admin lock.
  async delete({
    identity,
    meterOrgId,
    retainAdmin
  }: {
    identity: Identity;
    meterOrgId: string;
    retainAdmin?: { projectId: string; rule: TRetainRole };
  }): Promise<void> {
    await this.deps.transactionRunner.run(async ({ stores, tx }) => {
      if (retainAdmin) {
        await this.deps.membershipService.within(tx).removeMembers({
          scope: { scope: AccessScope.Project, orgId: identity.orgId, projectId: retainAdmin.projectId },
          actors: [Actor.identity(identity.id)],
          mustRetainRole: retainAdmin.rule,
          emitRemovalEvent: false
        });
      }
      await this.deps.accessTokenService.within(tx).insertIdentityRevocation(identity.id);
      await this.deps.alertLifecycleService.within(tx).deleteAlertsForDeletedResource({
        resourceType: IDENTITY_AUTHENTICATION_RESOURCE_TYPE,
        resourceId: identity.id
      });
      await stores.identityStore.deleteById(identity.id);
    });
    await this.deps.accessTokenService.bumpRevocationVersion(identity.id);
    await this.deps.usageMeteringService.syncSeats(meterOrgId);
    // The delete cascades the identity's org, project and group memberships, so every identity meter moves.
    this.emitAllIdentityMeters(meterOrgId);
  }

  async afterCreate({ orgId, inProject }: { orgId: string; inProject: boolean }): Promise<void> {
    await this.deps.usageMeteringService.syncSeats(orgId);
    this.deps.usageMeteringService.emit(orgId, Meter.Identities);
    if (inProject) {
      this.deps.usageMeteringService.emit(orgId, Meter.SecretIdentities);
      this.deps.usageMeteringService.emit(orgId, Meter.PamIdentities);
    }
  }

  emitAllIdentityMeters(orgId: string): void {
    this.deps.usageMeteringService.emit(orgId, Meter.Identities);
    this.deps.usageMeteringService.emit(orgId, Meter.SecretIdentities);
    this.deps.usageMeteringService.emit(orgId, Meter.PamIdentities);
  }

  static noAccessOrgRole(): TRoleAssignment {
    return { roles: [{ role: OrgMembershipRole.NoAccess, isTemporary: false }], customRoleIds: new Map() };
  }

  private static async replaceMetadata(
    memberships: TMembershipsTransaction,
    identity: Identity,
    metadata: TIdentityMetadataInput
  ): Promise<TIdentityMetadata[]> {
    return memberships.replaceAttributes({
      orgId: identity.orgId,
      actor: Actor.identity(identity.id),
      attributes: metadata
    });
  }
}
