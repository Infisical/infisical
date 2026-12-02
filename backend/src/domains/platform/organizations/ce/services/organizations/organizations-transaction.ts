import { AccessScope, OrgMembershipStatus } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, StateConflictError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { TMembershipsTransaction } from "@app/domains/platform/access-control/ce/module";
import { EventModificationType, TEventEmitterTransaction } from "@app/domains/platform/events/ce/module";

import { OrgRoles } from "../../models/org-roles";
import { Organization } from "../../models/organization";
import { TNewSubOrganizationRow, TOrganizationRow, TOrganizationsStores } from "../dependencies";
import { OrganizationModifiedEventV1 } from "../helpers/organization-events";

export type TCreateOrganizationInput = {
  name: string;
  // Becomes the org's admin. Orgs created from the admin console have none; their admins are invited afterwards.
  creatorUserId?: string;
  // A user may create one root org they still belong to (cloud signup spam). Needs creatorUserId.
  limitToOneOrgPerCreator?: boolean;
};

// Writes on the caller's transaction (primary), so concurrent writers on the same limit queue up and see each other's
// rows. No network, no cache: what has to wait for commit (seat sync, usage events, new sessions) is the caller's.
export type TOrganizationsTransaction = {
  // Counts the root org's tree for any org in it; null orgId = whole instance. Null when the org doesn't exist.
  lockAndCountBillableOrgActors(orgId: string | null): Promise<{ users: number; identities: number } | null>;
  // The org and its creator's admin membership, committed together with whatever else the caller writes.
  createOrganization(input: TCreateOrganizationInput): Promise<TOrganizationRow>;
  // A sub-org and its creator's admin membership; the caller has checked the slug is free under the parent.
  createSubOrganization(input: { subOrg: TNewSubOrganizationRow; creator: Actor }): Promise<TOrganizationRow>;
  // Cascades the org's rows and emits OrganizationModifiedEventV1 in the same transaction, so License hears about it
  // even if the pod dies right after commit.
  deleteOrganization(orgId: string): Promise<TOrganizationRow>;
};

const CountLocks = {
  billableActors: (rootOrgId: string | null) => `org-billable-actor-count:${rootOrgId ?? "instance"}`
};

export class OrganizationsTransaction implements TOrganizationsTransaction {
  constructor(
    private readonly transactionRunner: TTransactionRunner<TOrganizationsStores>,
    private readonly memberships: TMembershipsTransaction,
    private readonly events: TEventEmitterTransaction
  ) {}

  lockAndCountBillableOrgActors(orgId: string | null) {
    return this.transactionRunner.run(async ({ stores }) => {
      const rootOrgId = orgId === null ? null : await stores.organizationStore.findRootOrgId(orgId);
      if (orgId !== null && rootOrgId === null) return null;
      await stores.locks.acquire(CountLocks.billableActors(rootOrgId));
      return stores.billableActorStore.countBillableOrgActors(rootOrgId);
    });
  }

  createOrganization({ name, creatorUserId, limitToOneOrgPerCreator }: TCreateOrganizationInput) {
    return this.transactionRunner.run(async ({ stores }) => {
      if (limitToOneOrgPerCreator && creatorUserId) {
        // Tried rather than waited on, so the loser answers at once instead of holding a pool connection until the
        // winner commits.
        if (!(await stores.organizationLocks.tryLockOrganizationCreation(creatorUserId))) {
          throw new StateConflictError({
            message: "Another organization is already being created for your account. Try again in a moment."
          });
        }
        if ((await stores.organizationStore.countJoinedRootOrgsCreatedBy(creatorUserId)) > 0) {
          throw new StateConflictError({
            message:
              "You have already created an organization. Ask an administrator of an existing organization to invite you."
          });
        }
      }

      const organization = await stores.organizationStore.insert(
        Organization.create({ name, createdByUserId: creatorUserId ?? null })
      );
      if (creatorUserId) {
        await this.memberships.addMembers({
          scope: { scope: AccessScope.Organization, orgId: organization.id },
          actors: [Actor.user(creatorUserId)],
          roles: [{ role: OrgRoles.creatorRole, isTemporary: false }],
          customRoleIds: new Map(),
          status: OrgMembershipStatus.Accepted
        });
      }
      return organization;
    });
  }

  createSubOrganization({ subOrg, creator }: { subOrg: TNewSubOrganizationRow; creator: Actor }) {
    return this.transactionRunner.run(async ({ stores }) => {
      const organization = await stores.organizationStore.insertSubOrganization(subOrg);
      await this.memberships.addMembers({
        scope: { scope: AccessScope.Organization, orgId: organization.id },
        actors: [creator],
        roles: [{ role: OrgRoles.creatorRole, isTemporary: false }],
        customRoleIds: new Map(),
        status: OrgMembershipStatus.Accepted
      });
      return organization;
    });
  }

  deleteOrganization(orgId: string) {
    return this.transactionRunner.run(async ({ stores }) => {
      const deleted = await stores.organizationStore.deleteById(orgId);
      if (!deleted) throw new EntityNotFoundError({ message: `Organization with ID '${orgId}' not found` });
      await this.events.emit([
        OrganizationModifiedEventV1.build({
          organizationId: deleted.id,
          rootOrgId: deleted.rootOrgId ?? null,
          modificationType: EventModificationType.Deleted
        })
      ]);
      return deleted;
    });
  }
}
