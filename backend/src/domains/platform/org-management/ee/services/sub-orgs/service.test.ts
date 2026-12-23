import { randomUUID } from "node:crypto";

import { AccessScope, OrgMembershipRole, OrgMembershipStatus } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";
import { PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { Organization } from "@app/domains/platform/organizations/ce/module";
import {
  actorContext,
  actorOrg,
  identityPrincipal,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { buildOrganizations } from "@app/domains/platform/organizations/ce/testing/build-organizations";

import { SubOrgService } from "./service";

const arrange = async ({
  rootRole = OrgMembershipRole.Admin,
  subOrgs = true
}: { rootRole?: string; subOrgs?: boolean } = {}) => {
  const accessControl = buildAccessControl();
  const licenseService = new FakeLicenseService();
  const { organizationStore, organizationsService, orgPermissionService, actorContextService } = buildOrganizations({
    ...accessControl,
    licenseService
  });
  const root = actorOrg();
  organizationStore.add(root);
  licenseService.setPlan(root.id, { subOrganization: subOrgs });
  const service = new SubOrgService(
    orgPermissionService,
    actorContextService,
    licenseService,
    accessControl.membershipService,
    organizationsService!
  );
  const userId = randomUUID();
  await accessControl.seed.membership({
    scope: AccessScope.Organization,
    orgId: root.id,
    actor: { userId },
    roles: [{ role: rootRole }]
  });
  const principal = userPrincipal({ id: userId });
  const inRoot = () => actorContext({ principal, org: root });
  // A sub-org of the root, registered so an actor can act inside it.
  const subOrg = async (name: string, slug = name) => {
    const created = await organizationStore.insert(
      Organization.createSubOrganization({
        id: randomUUID(),
        name,
        slug,
        rootOrgId: root.id,
        parentOrgId: root.id
      })
    );
    return { ...created.toJSON(), rootOrgId: root.id, parentOrgId: root.id };
  };
  return {
    ...accessControl,
    service,
    organizationStore,
    organizationsService: organizationsService!,
    licenseService,
    root,
    userId,
    principal,
    inRoot,
    subOrg
  };
};

describe("SubOrgService.authorizeCreate and within(tx).createSubOrg", () => {
  test("should store the sub-org under the actor's org with a slug from its name and make the actor its admin", async () => {
    // Setup
    const { service, inRoot, root, transactionRunner, membershipService, userId } = await arrange();

    // Action
    const planned = await service.authorizeCreate({ actor: inRoot(), name: "Team Alpha" });
    const created = await transactionRunner.run(({ tx }) =>
      service.within(tx).createSubOrg({ subOrg: planned, actor: inRoot() })
    );

    // Assert
    expect(created).toMatchObject({ name: "Team Alpha", slug: "team-alpha", rootOrgId: root.id, parentOrgId: root.id });
    const membership = await membershipService.getMember(
      { scope: AccessScope.Organization, orgId: created.id },
      Actor.user(userId)
    );
    expect(membership?.status).toBe(OrgMembershipStatus.Accepted);
    expect(membership?.roles.map((role) => role.role)).toEqual([OrgMembershipRole.Admin]);
  });

  test("should refuse a slug the parent's other sub-org uses", async () => {
    // Setup
    const { service, inRoot, subOrg } = await arrange();
    await subOrg("Team Alpha", "team-alpha");

    // Action
    const result = service.authorizeCreate({ actor: inRoot(), name: "Team Alpha" });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({ message: 'Sub-organization with slug "team-alpha" already exists' })
    );
  });

  test("should refuse without sub-orgs on the plan, after checking the actor may create one", async () => {
    // Setup
    const noPlan = await arrange({ subOrgs: false });
    const noRole = await arrange({ subOrgs: false, rootRole: OrgMembershipRole.NoAccess });

    // Action
    const planRefusal = noPlan.service.authorizeCreate({ actor: noPlan.inRoot(), name: "Team" });
    const roleRefusal = noRole.service.authorizeCreate({ actor: noRole.inRoot(), name: "Team" });

    // Assert
    await expect(planRefusal).rejects.toThrow(
      new RuleViolationError({
        message: "Sub-organization creation failed. Please upgrade your instance to Infisical's Enterprise plan."
      })
    );
    await expect(roleRefusal).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  test("should make an identity creating a sub-org its admin", async () => {
    // Setup
    const { service, root, seed, transactionRunner, membershipService } = await arrange();
    const identity = identityPrincipal();
    await seed.membership({
      scope: AccessScope.Organization,
      orgId: root.id,
      actor: { identityId: identity.id },
      roles: [{ role: OrgMembershipRole.Admin }]
    });
    const actor = () => actorContext({ principal: identity, org: root });

    // Action
    const planned = await service.authorizeCreate({ actor: actor(), name: "Bots" });
    const created = await transactionRunner.run(({ tx }) =>
      service.within(tx).createSubOrg({ subOrg: planned, actor: actor() })
    );

    // Assert
    const membership = await membershipService.getMember(
      { scope: AccessScope.Organization, orgId: created.id },
      Actor.identity(identity.id)
    );
    expect(membership).not.toBeNull();
  });
});

describe("SubOrgService.authorizeCreate sub-org cap", () => {
  test("should refuse a sub-org past the plan's cap, counting the root's sub-orgs", async () => {
    // Setup
    const { service, inRoot, subOrg, licenseService, root } = await arrange();
    licenseService.setPlan(root.id, { subOrganization: true, platformSubOrgsPerOrgLimit: 2 });
    await subOrg("Alpha");
    await subOrg("Beta");

    // Action
    const result = service.authorizeCreate({ actor: inRoot(), name: "Gamma" });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "ResourceLimitExceeded",
      message:
        "Your organization already has the maximum of 2 sub-organizations. Delete sub-organizations you no longer use before creating another.",
      details: { max: 2, used: 2 }
    });
  });

  test("should allow a sub-org up to the cap", async () => {
    // Setup
    const { service, inRoot, subOrg, licenseService, root } = await arrange();
    licenseService.setPlan(root.id, { subOrganization: true, platformSubOrgsPerOrgLimit: 2 });
    await subOrg("Alpha");

    // Action
    const planned = await service.authorizeCreate({ actor: inRoot(), name: "Beta" });

    // Assert
    expect(planned.toJSON().name).toBe("Beta");
  });

  test("should not count sub-orgs when the plan has no cap", async () => {
    // Setup
    const { service, inRoot, organizationsService } = await arrange();
    const count = vi.spyOn(organizationsService, "countSubOrganizations");

    // Action
    await service.authorizeCreate({ actor: inRoot(), name: "Alpha" });

    // Assert
    expect(count).not.toHaveBeenCalled();
  });
});

describe("SubOrgService.updateSubOrg", () => {
  test("should rename the slug with the name when only a name is given, and each on its own when both are", async () => {
    // Setup
    const { service, inRoot, subOrg } = await arrange();
    const team = await subOrg("Team", "team");

    // Action
    const renamed = await service.updateSubOrg({ actor: inRoot(), subOrgId: team.id, name: "Squad" });
    const both = await service.updateSubOrg({ actor: inRoot(), subOrgId: team.id, name: "Crew", slug: "keep-me" });

    // Assert
    expect(renamed).toMatchObject({ name: "Squad", slug: "squad" });
    expect(both).toMatchObject({ name: "Crew", slug: "keep-me" });
  });

  test("should refuse a slug a sibling uses but allow keeping its own", async () => {
    // Setup
    const { service, inRoot, subOrg } = await arrange();
    const team = await subOrg("Team", "team");
    await subOrg("Other", "other");

    // Action
    const taken = service.updateSubOrg({ actor: inRoot(), subOrgId: team.id, slug: "other" });
    const own = await service.updateSubOrg({ actor: inRoot(), subOrgId: team.id, slug: "team" });

    // Assert
    await expect(taken).rejects.toThrow(
      new RuleViolationError({ message: 'Sub-organization with slug "other" already exists' })
    );
    expect(own.slug).toBe("team");
  });

  test("should answer a sub-org outside the actor's root as not found, before checking the actor", async () => {
    // Setup
    const stranger = await arrange({ rootRole: OrgMembershipRole.NoAccess });
    const elsewhere = await stranger.organizationStore.insert(
      Organization.createSubOrganization({
        id: randomUUID(),
        name: "X",
        slug: "x",
        rootOrgId: randomUUID(),
        parentOrgId: randomUUID()
      })
    );

    // Action
    const result = stranger.service.updateSubOrg({ actor: stranger.inRoot(), subOrgId: elsewhere.id, name: "Y" });

    // Assert
    await expect(result).rejects.toThrow(new RuleViolationError({ message: "Sub-organization not found" }));
  });
});

describe("SubOrgService.joinSubOrg", () => {
  test("should make the actor a member of the sub-org once, checked against the root org's permission", async () => {
    // Setup
    const { service, inRoot, subOrg, membershipService, userId } = await arrange();
    const team = await subOrg("Team");

    // Action
    const joined = await service.joinSubOrg({ actor: inRoot(), subOrgId: team.id });
    const again = service.joinSubOrg({ actor: inRoot(), subOrgId: team.id });

    // Assert
    expect(joined.id).toBe(team.id);
    const membership = await membershipService.getMember(
      { scope: AccessScope.Organization, orgId: team.id },
      Actor.user(userId)
    );
    expect(membership?.roles.map((role) => role.role)).toEqual([OrgMembershipRole.Member]);
    await expect(again).rejects.toThrow(
      new RuleViolationError({ message: "You are already a member of this sub-organization" })
    );
  });

  test("should refuse an actor whose root org role gives no direct access", async () => {
    // Setup
    const { service, inRoot, subOrg } = await arrange({ rootRole: OrgMembershipRole.NoAccess });
    const team = await subOrg("Team");

    // Action
    const result = service.joinSubOrg({ actor: inRoot(), subOrgId: team.id });

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
  });
});

describe("SubOrgService.listSubOrgs", () => {
  test("should list the root's sub-orgs by name with a total", async () => {
    // Setup
    const { service, inRoot, subOrg } = await arrange();
    await subOrg("Beta");
    await subOrg("Alpha");

    // Action
    const { organizations, totalCount } = await service.listSubOrgs({ actor: inRoot(), filter: { limit: 1 } });

    // Assert
    expect(totalCount).toBe(2);
    expect(organizations.map((org) => org.name)).toEqual(["Alpha"]);
  });
});
