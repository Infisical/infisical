import { AccessScope, OrgMembershipStatus } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, StateConflictError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { TMembershipsTransaction } from "@app/domains/platform/access-control/ce/module";
import { EventModificationType, TEventEmitterTransaction } from "@app/domains/platform/events/ce/module";

import { OrgRoles } from "../../models/org-roles";
import { Organization } from "../../models/organization";
import { TOrganizationsStores, TOrganizationView } from "../dependencies";
import { OrganizationModifiedEventV1 } from "../helpers/organization-events";

export type TCreateOrganizationInput = {
  name: string;
  // Becomes the org's admin. Unset for admin console orgs, whose admins are invited afterwards.
  creatorUserId?: string;
  // One root org per creator, counting only orgs they still belong to (cloud signup spam). Needs creatorUserId.
  limitToOneOrgPerCreator?: boolean;
};

export type TNewSubOrganization = { id: string; name: string; slug: string; rootOrgId: string; parentOrgId: string };

// Runs on the caller's transaction (primary), so writers on the same limit queue up and see each other's rows. No
// network or cache here: anything that waits for commit (seat sync, usage events, new sessions) is the caller's.
export type TOrganizationsTransaction = {
  // Counts the root org's tree for any org in it; null orgId = whole instance. Null when the org doesn't exist.
  lockAndCountBillableOrgActors(orgId: string | null): Promise<{ users: number; identities: number } | null>;
  // Also adds the creator's admin membership. Returns the new row as the API returns it.
  createOrganization(input: TCreateOrganizationInput): Promise<TOrganizationView>;
  // Also adds the creator's admin membership. The caller has checked the slug is free under the parent.
  createSubOrganization(input: { subOrg: TNewSubOrganization; creator: Actor }): Promise<Organization>;
  // Emits OrganizationModifiedEventV1 in the same transaction, so License hears even if the pod dies after commit.
  // Returns the deleted row as the API returns it.
  deleteOrganization(orgId: string): Promise<TOrganizationView>;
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
        // Try, don't wait: the loser answers at once instead of holding a pool connection until the winner commits.
        if (!(await stores.organizationLocks.tryLockOrganizationCreation(creatorUserId))) {
          throw new StateConflictError({
            message: "Another organization is already being created for your account. Try again in a moment."
          });
        }
        const createdOrgIds = await stores.organizationStore.listRootOrgIdsCreatedBy(creatorUserId);
        // Orgs the creator was removed from, deactivated in or only invited to don't count.
        const joinedCount = await this.memberships.countAcceptedUserOrgs({
          userId: creatorUserId,
          orgIds: createdOrgIds
        });
        if (joinedCount > 0) {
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
      const view = await stores.organizationStore.findView(organization.id);
      if (!view) throw new EntityNotFoundError({ message: `Organization with ID '${organization.id}' not found` });
      return view;
    });
  }

  createSubOrganization({ subOrg, creator }: { subOrg: TNewSubOrganization; creator: Actor }) {
    return this.transactionRunner.run(async ({ stores }) => {
      const organization = await stores.organizationStore.insert(Organization.createSubOrganization(subOrg));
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
