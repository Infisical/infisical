import { randomUUID } from "node:crypto";

import { AccessScope, OrgMembershipRole, OrgMembershipStatus } from "@app/db/schemas";
import { EntityNotFoundError, StateConflictError } from "@app/domains/lib/errors";
import { ActorRef } from "@app/domains/platform/access-control/ce/module";
import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import { EventModificationType } from "@app/domains/platform/events/ce/module";
import { FakeEventEmitterService } from "@app/domains/platform/events/ce/testing/fake-event-emitter-service";

import { actorOrg } from "../../testing/actor-context-fixture";
import { buildOrganizations } from "../../testing/build-organizations";
import { OrganizationModifiedEventV1 } from "../helpers/organization-events";
import { TCreateOrganizationInput } from "./organizations-transaction";

const arrange = () => {
  const accessControl = buildAccessControl();
  const eventEmitterService = new FakeEventEmitterService();
  const organizations = buildOrganizations({ ...accessControl, eventEmitterService });
  const organizationsService = organizations.organizationsService!;
  const inTransaction = <T>(work: (tx: Parameters<typeof organizationsService.within>[0]) => Promise<T>) =>
    accessControl.transactionRunner.run(({ tx }) => work(tx));
  const create = (input: TCreateOrganizationInput) =>
    inTransaction((tx) => organizationsService.within(tx).createOrganization(input));
  const deleteOrg = (orgId: string) => inTransaction((tx) => organizationsService.within(tx).deleteOrganization(orgId));
  return { ...accessControl, ...organizations, eventEmitterService, create, deleteOrg };
};

describe("OrganizationsTransaction.createOrganization", () => {
  test("should make the creator an accepted admin of the new root org", async () => {
    // Setup
    const { create, membershipService } = arrange();
    const creatorUserId = randomUUID();

    // Action
    const org = await create({ name: "Acme Corp", creatorUserId });

    // Assert
    expect(org).toMatchObject({ name: "Acme Corp", createdByUserId: creatorUserId, rootOrgId: null });
    expect(org.slug).toMatch(/^acme-corp-[a-z0-9-]+$/);
    const membership = await membershipService.getMember(
      { scope: AccessScope.Organization, orgId: org.id },
      ActorRef.user(creatorUserId)
    );
    expect(membership?.status).toBe(OrgMembershipStatus.Accepted);
    expect(membership?.roles.map((role) => [role.role, role.isPermanent])).toEqual([[OrgMembershipRole.Admin, true]]);
  });

  test("should create an org with no member when it has no creator", async () => {
    // Setup
    const { create, membershipService } = arrange();

    // Action
    const org = await create({ name: "Console Org" });

    // Assert
    expect(org.createdByUserId).toBeNull();
    expect(await membershipService.listMembers({ scope: AccessScope.Organization, orgId: org.id })).toEqual([]);
  });

  test("should refuse at once while another transaction is creating an org for the same user", async () => {
    // Setup
    const { create, organizationLocks, organizationStore } = arrange();
    const creatorUserId = randomUUID();
    organizationLocks.holdOrganizationCreation(creatorUserId);

    // Action
    const result = create({ name: "Second", creatorUserId, limitToOneOrgPerCreator: true });

    // Assert
    await expect(result).rejects.toThrow(
      new StateConflictError({
        message: "Another organization is already being created for your account. Try again in a moment."
      })
    );
    expect(await organizationStore.listAllOrgNames()).toEqual([]);
  });

  test("should refuse a second root org to a creator who still belongs to their first", async () => {
    // Setup
    const { create, organizationStore } = arrange();
    const creatorUserId = randomUUID();
    const first = await create({ name: "First", creatorUserId, limitToOneOrgPerCreator: true });
    organizationStore.addUserMembership({
      orgId: first.id,
      userId: creatorUserId,
      role: OrgMembershipRole.Admin,
      status: OrgMembershipStatus.Accepted,
      joinedAt: new Date()
    });

    // Action
    const result = create({ name: "Second", creatorUserId, limitToOneOrgPerCreator: true });

    // Assert
    await expect(result).rejects.toThrow(
      new StateConflictError({
        message:
          "You have already created an organization. Ask an administrator of an existing organization to invite you."
      })
    );
  });

  test("should let a creator removed from their first org create another", async () => {
    // Setup
    const { create, organizationStore } = arrange();
    const creatorUserId = randomUUID();
    const first = await create({ name: "First", creatorUserId, limitToOneOrgPerCreator: true });
    organizationStore.addUserMembership({
      orgId: first.id,
      userId: creatorUserId,
      role: OrgMembershipRole.Admin,
      status: OrgMembershipStatus.Accepted,
      isActive: false,
      joinedAt: new Date()
    });

    // Action
    const second = await create({ name: "Second", creatorUserId, limitToOneOrgPerCreator: true });

    // Assert
    expect(second.id).not.toBe(first.id);
  });

  test("should not limit a creator when the limit is off", async () => {
    // Setup
    const { create, organizationLocks } = arrange();
    const creatorUserId = randomUUID();
    organizationLocks.holdOrganizationCreation(creatorUserId);

    // Action
    const org = await create({ name: "Self-hosted", creatorUserId });

    // Assert
    expect(org.createdByUserId).toBe(creatorUserId);
  });
});

describe("OrganizationsTransaction.deleteOrganization", () => {
  test("should delete a sub-org and emit the deletion with its root in the same transaction", async () => {
    // Setup
    const { deleteOrg, organizationStore, eventEmitterService } = arrange();
    const root = actorOrg();
    const subOrg = actorOrg({ rootOrgId: root.id, parentOrgId: root.id });
    organizationStore.add(root);
    organizationStore.add(subOrg);

    // Action
    const deleted = await deleteOrg(subOrg.id);

    // Assert
    expect(deleted.id).toBe(subOrg.id);
    expect(await organizationStore.findById(subOrg.id)).toBeNull();
    expect(await organizationStore.findById(root.id)).not.toBeNull();
    expect(eventEmitterService.emittedInTransaction).toHaveLength(1);
    expect(eventEmitterService.emitted).toEqual([
      expect.objectContaining({
        type: OrganizationModifiedEventV1.type,
        data: { organizationId: subOrg.id, rootOrgId: root.id, modificationType: EventModificationType.Deleted }
      })
    ]);
  });

  test("should answer a missing org as not found and emit nothing", async () => {
    // Setup
    const { deleteOrg, eventEmitterService } = arrange();
    const orgId = randomUUID();

    // Action
    const result = deleteOrg(orgId);

    // Assert
    await expect(result).rejects.toThrow(
      new EntityNotFoundError({ message: `Organization with ID '${orgId}' not found` })
    );
    expect(eventEmitterService.emitted).toEqual([]);
  });
});
