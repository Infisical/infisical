import { AccessScope, OrgMembershipRole } from "@app/db/schemas";
import { Actor, TActorContext } from "@app/domains/lib/actor-context";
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

import { Identity } from "../../models/identity";
import { IDENTITY_AUTHENTICATION_RESOURCE_TYPE } from "../../models/identity-events";
import { goneSaveError } from "../../models/row-version";
import {
  TAccessTokenService,
  TIdentityMetadata,
  TIdentityMetadataInput,
  TMachineIdentitiesStores
} from "../dependencies";
import { assertMayModifyInstanceAdminIdentity } from "./instance-admin-guard";

export type TIdentityLifecycleDeps = {
  transactionRunner: TTransactionRunner<TMachineIdentitiesStores>;
  membershipService: Pick<TMembershipService, "within">;
  accessTokenService: Pick<TAccessTokenService, "within" | "bumpRevocationVersion">;
  alertLifecycleService: Pick<TAlertLifecycleService, "within">;
  usageMeteringService: Pick<TUsageMeteringService, "syncSeats" | "emit" | "emitAll">;
  instanceConfigService: Pick<TInstanceConfigService, "isInstanceAdminIdentity">;
};

export type TRoleAssignment = { roles: TRoleInput[]; customRoleIds: ReadonlyMap<string, string> };

// Shared by the org and project identity services: the write steps every identity create, update and delete takes, so
// the two scopes cannot drift on the transaction they run.
export class IdentityLifecycle {
  constructor(private readonly deps: TIdentityLifecycleDeps) {}

  // Only an instance admin may change or delete an instance admin identity.
  async assertMayModify(actor: TActorContext, identityId: string): Promise<void> {
    await assertMayModifyInstanceAdminIdentity(this.deps.instanceConfigService, actor, identityId);
  }

  // The identity, its org membership and, for a project-owned identity, its project membership. Runs the caller's
  // check first under the same transaction, so a limit it counts cannot be passed by a concurrent create. Joins
  // callerTx when given.
  async create(
    {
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
    },
    callerTx?: TTransaction
  ): Promise<TIdentityMetadata[]> {
    const runner = callerTx ? this.deps.transactionRunner.within(callerTx) : this.deps.transactionRunner;
    return runner.run(async ({ stores, tx }) => {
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

  // The v2 edit: renames, sets delete protection and replaces the metadata. Compared against undefined, so
  // `hasDeleteProtection: false` is a real change.
  async edit({
    actor,
    identity,
    name,
    hasDeleteProtection,
    metadata
  }: {
    actor: TActorContext;
    identity: Identity;
    name?: string;
    hasDeleteProtection?: boolean;
    metadata?: TIdentityMetadataInput;
  }): Promise<{ identity: Identity; metadata: TIdentityMetadata[] }> {
    await this.assertMayModify(actor, identity.id);
    if (name !== undefined) identity.assertCanBeRenamedTo(name);
    const changed = name !== undefined || hasDeleteProtection !== undefined;
    identity.applyEdits({ name, hasDeleteProtection });
    return this.update({ identity, changed, metadata });
  }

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
        // The table's trigger moves updatedAt, so read back what was stored. The save just landed in this transaction,
        // so the row can only be missing if the store is broken.
        const stored = await stores.identityStore.findById(identity.id);
        if (!stored) throw goneSaveError("The identity");
        saved = stored;
      }
      if (alsoWrite) await alsoWrite(memberships);
      const written = metadata ? await IdentityLifecycle.replaceMetadata(memberships, saved, metadata) : [];
      return { identity: saved, metadata: written };
    });
  }

  // The flag and the marker that refuses the identity's tokens commit together, so the token check never has to read
  // the identity. The version bump after the commit makes every cached verdict recheck.
  async setDisabled({ identity, isDisabled }: { identity: Identity; isDisabled: boolean }): Promise<Identity> {
    if (identity.isDisabled === isDisabled) return identity;
    if (isDisabled) identity.disable();
    else identity.enable();
    const saved = await this.deps.transactionRunner.run(async ({ stores, tx }) => {
      await stores.identityStore.update(identity);
      const tokens = this.deps.accessTokenService.within(tx);
      if (isDisabled) await tokens.insertIdentityDisabledRevocation(identity.id);
      else await tokens.removeIdentityDisabledRevocations(identity.id);
      const stored = await stores.identityStore.findById(identity.id);
      if (!stored) throw goneSaveError("The identity");
      return stored;
    });
    await this.deps.accessTokenService.bumpRevocationVersion(identity.id);
    return saved;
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
    // The delete cascades the identity's org, project and group memberships, which the products' meters count.
    this.deps.usageMeteringService.emitAll(meterOrgId);
  }

  async afterCreate({ orgId, inProject }: { orgId: string; inProject: boolean }): Promise<void> {
    await this.deps.usageMeteringService.syncSeats(orgId);
    // A project identity is created with its project membership, which the products' meters count.
    if (inProject) this.deps.usageMeteringService.emitAll(orgId);
    else this.deps.usageMeteringService.emit(orgId, Meter.Identities);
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
