import { AccessScope, OrgMembershipStatus, ProjectMembershipRole, TemporaryPermissionMode } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";

import { Membership } from "./membership";

const projectScope = {
  scope: AccessScope.Project as const,
  orgId: "11111111-1111-4111-8111-111111111111",
  projectId: "project-1"
};

const create = (overrides: Partial<Parameters<typeof Membership.create>[0]> = {}) =>
  Membership.create({
    scope: projectScope,
    actor: Actor.user("22222222-2222-4222-8222-222222222222"),
    roles: [{ role: "member", isTemporary: false }],
    customRoleIds: new Map(),
    ...overrides
  });

describe("Membership.create", () => {
  test.each([
    [Actor.user("22222222-2222-4222-8222-222222222222"), "User must have at least one permanent role"],
    [Actor.identity("33333333-3333-4333-8333-333333333333"), "Identity must have at least one permanent role"],
    [Actor.group("44444444-4444-4444-8444-444444444444"), "Group must have at least one permanent role"]
  ])("should refuse a membership with only temporary roles for %s", (actor, message) => {
    // Setup
    const roles = [{ role: "member", isTemporary: true, temporaryRange: "1h", temporaryAccessStartTime: new Date() }];

    // Action
    const build = () => create({ actor, roles });

    // Assert
    expect(build).toThrow(message);
  });

  test("should refuse a temporary role without a start time or range", () => {
    // Setup
    const roles = [
      { role: "member", isTemporary: false },
      { role: "admin", isTemporary: true, temporaryRange: "1h" }
    ];

    // Action
    const build = () => create({ roles });

    // Assert
    expect(build).toThrow("Temporary role must have access start time and range");
  });

  test("should end a temporary role its range after its start", () => {
    // Setup
    const start = new Date("2026-01-01T00:00:00.000Z");
    const roles = [
      { role: "member", isTemporary: false },
      { role: "admin", isTemporary: true, temporaryRange: "2h", temporaryAccessStartTime: start }
    ];

    // Action
    const membership = create({ roles });

    // Assert
    const temporary = membership.roles.find((role) => role.isTemporary);
    expect(temporary?.temporaryAccessEndTime?.toISOString()).toBe("2026-01-01T02:00:00.000Z");
    expect(temporary?.temporaryMode).toBe(TemporaryPermissionMode.Relative);
  });

  test("should store a custom role as 'custom' with its id", () => {
    // Setup
    const customRoleIds = new Map([["auditor", "55555555-5555-4555-8555-555555555555"]]);

    // Action
    const membership = create({ roles: [{ role: "auditor", isTemporary: false }], customRoleIds });

    // Assert
    expect(membership.roles.map((role) => [role.role, role.customRoleId, role.effectiveSlug])).toEqual([
      [ProjectMembershipRole.Custom, "55555555-5555-4555-8555-555555555555", "auditor"]
    ]);
  });

  test("should refuse an invite status outside an organization", () => {
    // Setup
    const status = OrgMembershipStatus.Invited;

    // Action
    const build = () => create({ status });

    // Assert
    expect(build).toThrow("Only an organization membership can be invited or accepted");
  });
});

describe("Membership.changeRoles", () => {
  test("should refuse new roles that are all temporary and keep the old ones", () => {
    // Setup
    const membership = create();

    // Action
    const change = () =>
      membership.changeRoles(
        [{ role: "admin", isTemporary: true, temporaryRange: "1h", temporaryAccessStartTime: new Date() }],
        new Map()
      );

    // Assert
    expect(change).toThrow("User must have at least one permanent role");
    expect(membership.roles.map((role) => role.role)).toEqual(["member"]);
  });
});

describe("Membership.holdsPermanently", () => {
  test("should hold a built-in role only while active and only permanently", () => {
    // Setup
    const membership = create({
      roles: [
        { role: "member", isTemporary: false },
        { role: "admin", isTemporary: true, temporaryRange: "1h", temporaryAccessStartTime: new Date() }
      ]
    });

    // Action
    const holds = membership.holdsPermanently("admin");

    // Assert
    expect(holds).toBe(false);
  });

  test("should not count a custom role whose slug matches the built-in one", () => {
    // Setup
    const membership = create({
      roles: [{ role: "admin", isTemporary: false }],
      customRoleIds: new Map([["admin", "55555555-5555-4555-8555-555555555555"]])
    });

    // Action
    const holds = membership.holdsPermanently("admin");

    // Assert
    expect(holds).toBe(false);
  });
});

describe("Membership.assignsRole", () => {
  test("should count a temporary assignment of the slug", () => {
    // Setup
    const membership = create({
      roles: [
        { role: "member", isTemporary: false },
        { role: "admin", isTemporary: true, temporaryRange: "1h", temporaryAccessStartTime: new Date() }
      ]
    });

    // Action
    const assigns = membership.assignsRole("admin");

    // Assert
    expect(assigns).toBe(true);
  });

  test("should not count a slug the membership was not assigned", () => {
    // Setup
    const membership = create({ roles: [{ role: "member", isTemporary: false }] });

    // Action
    const assigns = membership.assignsRole("admin");

    // Assert
    expect(assigns).toBe(false);
  });
});

describe("Membership.accept", () => {
  test("should refuse to accept a project membership", () => {
    // Setup
    const membership = create();

    // Action
    const accept = () => membership.accept();

    // Assert
    expect(accept).toThrow("Only an organization membership can be accepted");
  });
});

describe("Membership.activeOrgIds", () => {
  test("should let the actor's own row decide, and a group row only where it has none", () => {
    // Setup
    const userId = "22222222-2222-4222-8222-222222222222";
    const groupId = "44444444-4444-4444-8444-444444444444";
    const inOrg = (orgId: string, actor: Actor, isActive = true) => {
      const membership = create({ scope: { scope: AccessScope.Organization, orgId }, actor });
      if (!isActive) membership.deactivate();
      return membership;
    };
    const memberships = [
      inOrg("org-active", Actor.user(userId)),
      inOrg("org-deactivated", Actor.user(userId), false),
      inOrg("org-deactivated", Actor.group(groupId)),
      inOrg("org-via-group", Actor.group(groupId)),
      inOrg("org-idle-group", Actor.group(groupId), false)
    ];

    // Action
    const active = Membership.activeOrgIds(memberships, Actor.user(userId));

    // Assert
    expect([...active].sort()).toEqual(["org-active", "org-via-group"]);
  });
});

describe("Membership.boundedSlugsOf", () => {
  test("prefers the custom role slug over the built-in role column", () => {
    expect(Membership.boundedSlugsOf([{ role: "custom", customRoleSlug: "release-manager" }])).toEqual([
      "release-manager"
    ]);
  });

  test("falls back to the role column when there is no custom slug", () => {
    expect(Membership.boundedSlugsOf([{ role: "admin" }, { role: "member", customRoleSlug: null }])).toEqual([
      "admin",
      "member"
    ]);
  });

  test("drops no-access, which confers nothing", () => {
    expect(Membership.boundedSlugsOf([{ role: "no-access" }, { role: "admin" }])).toEqual(["admin"]);
  });

  test("drops expired temporary roles so a boundary check cannot over-block", () => {
    const expired = { role: "admin", isTemporary: true, temporaryAccessEndTime: new Date(Date.now() - 60_000) };
    const live = { role: "member", isTemporary: true, temporaryAccessEndTime: new Date(Date.now() + 60_000) };

    expect(Membership.boundedSlugsOf([expired, live])).toEqual(["member"]);
  });

  test("keeps permanent roles regardless of temporaryAccessEndTime", () => {
    expect(
      Membership.boundedSlugsOf([{ role: "admin", isTemporary: false, temporaryAccessEndTime: new Date(0) }])
    ).toEqual(["admin"]);
  });

  test("deduplicates a slug repeated within one membership", () => {
    // The uniqueness key on membership roles spans isTemporary, so one membership can hold the same
    // custom role permanently and temporarily. Passing the slug twice makes getOrgPermissionByRoles
    // report it as missing, because it compares the requested count against the rows it finds.
    expect(
      Membership.boundedSlugsOf([
        { role: "custom", customRoleSlug: "release-manager" },
        {
          role: "custom",
          customRoleSlug: "release-manager",
          isTemporary: true,
          temporaryAccessEndTime: new Date(Date.now() + 60_000)
        }
      ])
    ).toEqual(["release-manager"]);
  });

  test("deduplicates slugs shared across memberships in a bulk removal", () => {
    expect(
      Membership.boundedSlugsOf([
        { role: "member" },
        { role: "member" },
        { role: "custom", customRoleSlug: "auditor" },
        { role: "custom", customRoleSlug: "auditor" }
      ])
    ).toEqual(["member", "auditor"]);
  });

  test("returns an empty list when every role filters out", () => {
    expect(
      Membership.boundedSlugsOf([
        { role: "no-access" },
        { role: "admin", isTemporary: true, temporaryAccessEndTime: new Date(Date.now() - 1) }
      ])
    ).toEqual([]);
  });
});

describe("Membership.hasRoleChanges", () => {
  test("should be set by changeRoles and not by status changes", () => {
    // Setup
    const membership = create();
    membership.deactivate();
    const afterDeactivate = membership.hasRoleChanges;

    // Action
    membership.changeRoles([{ role: ProjectMembershipRole.Viewer, isTemporary: false }], new Map());

    // Assert
    expect([afterDeactivate, membership.hasRoleChanges]).toEqual([false, true]);
  });
});
