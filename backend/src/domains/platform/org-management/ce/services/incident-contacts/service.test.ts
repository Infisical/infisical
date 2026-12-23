import { AccessScope, OrgMembershipRole } from "@app/db/schemas";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { buildOrganizations } from "@app/domains/platform/organizations/ce/testing/build-organizations";

import { IncidentContact } from "../../models/incident-contact";
import { InMemoryIncidentContactStore } from "../../testing/in-memory-incident-contact-store";
import { IncidentContactsService } from "./service";

const arrange = async (role: string = OrgMembershipRole.Admin) => {
  const accessControl = buildAccessControl();
  const { organizationStore, orgPermissionService } = buildOrganizations(accessControl);
  const incidentContactStore = new InMemoryIncidentContactStore();
  const licenseService = new FakeLicenseService();
  const incidentContactsService = new IncidentContactsService(
    orgPermissionService,
    incidentContactStore,
    licenseService
  );
  const root = actorOrg();
  const subOrg = actorOrg({ rootOrgId: root.id, parentOrgId: root.id });
  incidentContactStore.rootOrgIds.set(subOrg.id, root.id);
  organizationStore.add(root);
  organizationStore.add(subOrg);
  const principal = userPrincipal();
  await accessControl.seed.membership({
    scope: AccessScope.Organization,
    orgId: root.id,
    actor: { userId: principal.id },
    roles: [{ role }]
  });
  await accessControl.seed.membership({
    scope: AccessScope.Organization,
    orgId: subOrg.id,
    actor: { userId: principal.id },
    roles: [{ role }]
  });
  return {
    service: incidentContactsService,
    incidentContactStore,
    licenseService,
    root,
    subOrg,
    inRoot: () => actorContext({ principal, org: root }),
    inSubOrg: () => actorContext({ principal, org: subOrg })
  };
};

describe("IncidentContactsService", () => {
  test("should add a contact and list it for the org", async () => {
    // Setup
    const { service, root, inRoot } = await arrange();

    // Action
    const created = await service.create({ actor: inRoot(), orgId: root.id, email: "security@acme.com" });

    // Assert
    expect(created).toMatchObject({ orgId: root.id, email: "security@acme.com" });
    const listed = await service.list({ actor: inRoot(), orgId: root.id });
    expect(listed.map((contact) => contact.id)).toEqual([created.id]);
  });

  test("should refuse an address the org already has", async () => {
    // Setup
    const { service, root, inRoot } = await arrange();
    await service.create({ actor: inRoot(), orgId: root.id, email: "security@acme.com" });

    // Action
    const result = service.create({ actor: inRoot(), orgId: root.id, email: "security@acme.com" });

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toMatchObject({
      message: "Incident contact already exists",
      name: "Incident contact exist"
    });
  });

  test("should refuse a member without the incident contact permission", async () => {
    // Setup
    const { service, root, inRoot } = await arrange(OrgMembershipRole.NoAccess);

    // Action
    const result = service.create({ actor: inRoot(), orgId: root.id, email: "security@acme.com" });

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  test("should refuse changes from a sub-org", async () => {
    // Setup
    const { service, subOrg, inSubOrg } = await arrange();

    // Action
    const result = service.create({ actor: inSubOrg(), orgId: subOrg.id, email: "security@acme.com" });

    // Assert
    await expect(result).rejects.toThrow(
      new PermissionDeniedError({ message: "Child organization cannot do this operation" })
    );
  });

  test("should delete a contact and answer it as not found the second time", async () => {
    // Setup
    const { service, root, inRoot } = await arrange();
    const created = await service.create({ actor: inRoot(), orgId: root.id, email: "security@acme.com" });
    await service.delete({ actor: inRoot(), orgId: root.id, incidentContactId: created.id });

    // Action
    const result = service.delete({ actor: inRoot(), orgId: root.id, incidentContactId: created.id });

    // Assert
    await expect(result).rejects.toThrow(
      new EntityNotFoundError({ message: `Incident contact with ID '${created.id}' not found` })
    );
    expect(await service.list({ actor: inRoot(), orgId: root.id })).toEqual([]);
  });

  test("should not delete another org's contact", async () => {
    // Setup
    const { service, root, inRoot } = await arrange();
    const other = await arrange();
    const elsewhere = await other.service.create({
      actor: other.inRoot(),
      orgId: other.root.id,
      email: "security@other.com"
    });

    // Action
    const result = service.delete({ actor: inRoot(), orgId: root.id, incidentContactId: elsewhere.id });

    // Assert
    await expect(result).rejects.toBeInstanceOf(EntityNotFoundError);
    expect(await other.service.list({ actor: other.inRoot(), orgId: other.root.id })).toHaveLength(1);
  });
});

describe("IncidentContactsService.create incident contact cap", () => {
  test("should refuse a contact past the cap, counting the root org and its sub-orgs together", async () => {
    // Setup
    const { service, root, subOrg, inRoot, incidentContactStore, licenseService } = await arrange();
    licenseService.setPlan(root.id, { platformIncidentContactsPerOrgLimit: 2 });
    await service.create({ actor: inRoot(), orgId: root.id, email: "a@acme.com" });
    await incidentContactStore.insert(IncidentContact.create({ orgId: subOrg.id, email: "b@acme.com" }));

    // Action
    const result = service.create({ actor: inRoot(), orgId: root.id, email: "c@acme.com" });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "ResourceLimitExceeded",
      message:
        "Your organization and its sub-organizations already have the maximum of 2 incident contacts. Delete contacts you no longer need before adding another.",
      details: { max: 2, used: 2 }
    });
  });

  test("should allow a contact up to the cap", async () => {
    // Setup
    const { service, root, inRoot, licenseService } = await arrange();
    licenseService.setPlan(root.id, { platformIncidentContactsPerOrgLimit: 2 });
    await service.create({ actor: inRoot(), orgId: root.id, email: "a@acme.com" });

    // Action
    const created = await service.create({ actor: inRoot(), orgId: root.id, email: "b@acme.com" });

    // Assert
    expect(created.email).toBe("b@acme.com");
  });

  test("should not count contacts when the plan has no cap", async () => {
    // Setup
    const { service, root, inRoot, incidentContactStore } = await arrange();
    const count = vi.spyOn(incidentContactStore, "countInOrgTree");

    // Action
    await service.create({ actor: inRoot(), orgId: root.id, email: "a@acme.com" });

    // Assert
    expect(count).not.toHaveBeenCalled();
  });
});
