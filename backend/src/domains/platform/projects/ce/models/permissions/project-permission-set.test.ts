import { createMongoAbility, MongoAbility } from "@casl/ability";

import {
  ProjectPermissionActions,
  ProjectPermissionCmekActions,
  ProjectPermissionSecretFolderActions,
  ProjectPermissionSub,
  ProjectPermissionV2Schema
} from "./project-permission-set";
import { genericProjectRoles } from "./project-roles";

describe("ProjectPermissionV2Schema secret-folders actions", () => {
  test("should refuse manage-access, which only the folder access flow grants", () => {
    // Action
    const result = ProjectPermissionV2Schema.safeParse({
      subject: ProjectPermissionSub.SecretFolders,
      action: [ProjectPermissionSecretFolderActions.ManageAccess]
    });

    // Assert
    expect(result.success).toBe(false);
  });

  test("should accept the generic create, edit and delete actions", () => {
    // Action
    const result = ProjectPermissionV2Schema.safeParse({
      subject: ProjectPermissionSub.SecretFolders,
      action: [ProjectPermissionActions.Create, ProjectPermissionActions.Edit, ProjectPermissionActions.Delete]
    });

    // Assert
    expect(result.success).toBe(true);
  });
});

describe("ProjectPermissionV2Schema and the generic project roles", () => {
  // The role API refuses these since another flow grants them, so duplicating a built-in role strips them.
  const NON_GRANTABLE_ACTIONS_BY_SUBJECT: Record<string, string[]> = {
    [ProjectPermissionSub.SecretFolders]: [ProjectPermissionSecretFolderActions.ManageAccess]
  };

  test("should accept every certificate application action the generic roles grant", () => {
    // Setup
    const granted = Object.values(genericProjectRoles)
      .flat()
      .filter((rule) => rule.subject === ProjectPermissionSub.Application);

    // Action
    const results = granted.map((rule) => ProjectPermissionV2Schema.safeParse(rule).success);

    // Assert
    expect(granted).not.toHaveLength(0);
    expect(results.every(Boolean)).toBe(true);
  });

  test.each(Object.entries(genericProjectRoles))(
    "should accept every rule of the generic %s role, so duplicating it round-trips",
    (_slug, rules) => {
      // Setup
      const writable = rules.flatMap((rule) => {
        const nonGrantable = NON_GRANTABLE_ACTIONS_BY_SUBJECT[String(rule.subject)] ?? [];
        const action = [rule.action].flat().filter((each) => !nonGrantable.includes(String(each)));
        return action.length ? [{ ...rule, action }] : [];
      });

      // Action
      const rejected = writable.filter((rule) => !ProjectPermissionV2Schema.safeParse(rule).success);

      // Assert
      expect(
        rejected,
        "A generic role grants a subject or action ProjectPermissionV2Schema rejects, so duplicating the role fails. Add it to the schema in project-permission-set.ts, or to NON_GRANTABLE_ACTIONS_BY_SUBJECT here and strip it in the duplicate flow."
      ).toEqual([]);
    }
  );
});

describe("ProjectPermissionV2Schema secret paths", () => {
  test("should store secret path conditions canonically and leave glob patterns alone", () => {
    // Action
    const result = ProjectPermissionV2Schema.parse({
      subject: ProjectPermissionSub.Secrets,
      action: [ProjectPermissionActions.Read],
      conditions: {
        environment: "dev",
        secretPath: { $eq: "//prod/", $in: ["/a//b", "/c"], $glob: "/app//**" }
      }
    });

    // Assert
    expect(result).toMatchObject({
      conditions: { secretPath: { $eq: "/prod", $in: ["/a/b", "/c"], $glob: "/app//**" } }
    });
  });
});

describe("ProjectPermissionCmekActions.PublishPublicKey", () => {
  test("should be granted to the generic admin and written by the role API", () => {
    // Setup
    const rule = { subject: ProjectPermissionSub.Cmek, action: [ProjectPermissionCmekActions.PublishPublicKey] };
    const admin = createMongoAbility<MongoAbility>(genericProjectRoles.admin);
    const member = createMongoAbility<MongoAbility>(genericProjectRoles.member);

    // Action
    const granted = [admin, member].map((ability) =>
      ability.can(ProjectPermissionCmekActions.PublishPublicKey, ProjectPermissionSub.Cmek)
    );

    // Assert
    expect(granted).toEqual([true, false]);
    expect(ProjectPermissionV2Schema.safeParse(rule).success).toBe(true);
  });
});

describe("ProjectPermissionV2Schema Agent Vault id conditions", () => {
  const SERVICE_ID = "8A6F2C1E-3B4D-4E5F-8A9B-0C1D2E3F4A5B";
  const useServices = (conditions: unknown) => ({
    subject: ProjectPermissionSub.AgentVaultServices,
    action: ["use"],
    conditions
  });

  test.each([
    ["a bare id", SERVICE_ID],
    ["$eq", { $eq: SERVICE_ID }],
    ["$in", { $in: [SERVICE_ID] }]
  ])("takes %s and stores the id in lowercase", (_name, condition) => {
    const stored = JSON.stringify(ProjectPermissionV2Schema.parse(useServices({ serviceId: condition })));
    expect(stored).toContain(SERVICE_ID.toLowerCase());
    expect(stored).not.toContain(SERVICE_ID);
  });

  test.each([
    ["conditions that name no id, which would match every id", {}],
    ["$eq and $in together", { serviceId: { $eq: SERVICE_ID, $in: [SERVICE_ID] } }],
    ["an operator object that names nothing", { serviceId: {} }],
    ["an empty $in", { serviceId: { $in: [] } }],
    ["a pattern", { serviceId: { $glob: "*" } }],
    ["a value that isn't an id", { serviceId: "prod-db" }],
    ["a field other than the id", { serviceId: SERVICE_ID, name: "prod-db" }]
  ])("refuses %s", (_name, conditions) => {
    expect(ProjectPermissionV2Schema.safeParse(useServices(conditions)).success).toBe(false);
  });

  test("a rule with no conditions covers every service", () => {
    expect(
      ProjectPermissionV2Schema.safeParse({ subject: ProjectPermissionSub.AgentVaultServices, action: ["use"] }).success
    ).toBe(true);
  });
});
