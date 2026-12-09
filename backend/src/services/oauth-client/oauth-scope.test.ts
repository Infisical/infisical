import { createMongoAbility, subject } from "@casl/ability";

import {
  OrgPermissionActions,
  OrgPermissionGatewayActions,
  OrgPermissionGatewayPoolActions,
  OrgPermissionProjectActions,
  OrgPermissionSubjects
} from "@app/domains/platform/organizations/ce/module";
import {
  ProjectPermissionActions,
  ProjectPermissionAuditLogsActions,
  ProjectPermissionDynamicSecretActions,
  ProjectPermissionInsightsActions,
  ProjectPermissionSecretActions,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";

import {
  applyOauthScopeToOrgRules,
  applyOauthScopeToProjectRules,
  isValidOauthScope,
  OauthScope,
  parseOauthScopeString
} from "./oauth-scope";

describe("parseOauthScopeString", () => {
  test("splits, trims, and de-duplicates recognized scopes", () => {
    const { granted, invalid } = parseOauthScopeString("  secrets:read   secrets:read ");
    expect(granted).toEqual([OauthScope.SecretsRead]);
    expect(invalid).toEqual([]);
  });

  test("separates unknown scopes as invalid", () => {
    const { granted, invalid } = parseOauthScopeString("secrets:read admin:everything");
    expect(granted).toEqual([OauthScope.SecretsRead]);
    expect(invalid).toEqual(["admin:everything"]);
  });

  test("empty / undefined input yields no scopes", () => {
    expect(parseOauthScopeString(undefined)).toEqual({ granted: [], invalid: [] });
    expect(parseOauthScopeString("")).toEqual({ granted: [], invalid: [] });
  });
});

describe("isValidOauthScope", () => {
  test("recognizes catalog scopes and rejects others", () => {
    expect(isValidOauthScope("secrets:read")).toBe(true);
    expect(isValidOauthScope("toString")).toBe(false);
    expect(isValidOauthScope("nope")).toBe(false);
  });
});

describe("applyOauthScopeToProjectRules", () => {
  test("drops rules whose subject is out of scope", () => {
    const rules = [
      { action: ["read"], subject: ProjectPermissionSub.Secrets },
      { action: ["read"], subject: ProjectPermissionSub.Member }
    ];
    const scoped = applyOauthScopeToProjectRules(rules, [OauthScope.SecretsRead]);
    expect(scoped).toHaveLength(1);
    expect(scoped[0].subject).toBe(ProjectPermissionSub.Secrets);
  });

  test("narrows actions to the scope-permitted subset (intersection, never expansion)", () => {
    // User can read+write secrets, but the token was only granted secrets:read.
    const rules = [
      {
        action: [
          ProjectPermissionSecretActions.DescribeAndReadValue,
          ProjectPermissionSecretActions.Create,
          ProjectPermissionSecretActions.Edit
        ],
        subject: ProjectPermissionSub.Secrets
      }
    ];
    const scoped = applyOauthScopeToProjectRules(rules, [OauthScope.SecretsRead]);
    expect(scoped).toHaveLength(1);
    expect(scoped[0].action).toEqual([ProjectPermissionSecretActions.DescribeAndReadValue]);
  });

  test("expands a CASL manage rule to exactly the scope-permitted actions", () => {
    const rules = [{ action: "manage", subject: ProjectPermissionSub.Secrets }];
    const scoped = applyOauthScopeToProjectRules(rules, [OauthScope.SecretsRead]);
    expect(scoped).toHaveLength(1);
    expect(scoped[0].action).toEqual(
      expect.arrayContaining([
        ProjectPermissionSecretActions.DescribeAndReadValue,
        ProjectPermissionSecretActions.DescribeSecret,
        ProjectPermissionSecretActions.ReadValue
      ])
    );
    // manage must NOT leak write actions the scope does not grant
    expect(scoped[0].action).not.toContain(ProjectPermissionSecretActions.Create);
  });

  test("fans out an 'all' subject admin rule across in-scope subjects only", () => {
    const rules = [{ action: "manage", subject: "all" }];
    const scoped = applyOauthScopeToProjectRules(rules, [OauthScope.SecretsRead]);
    const subjects = scoped.map((r) => r.subject);
    expect(subjects).toEqual(
      expect.arrayContaining([
        ProjectPermissionSub.Secrets,
        ProjectPermissionSub.SecretFolders,
        ProjectPermissionSub.SecretImports
      ])
    );
    // nothing outside the granted scope
    expect(subjects).not.toContain(ProjectPermissionSub.Member);
  });

  test("preserves rule conditions while narrowing actions", () => {
    const conditions = { environment: { $eq: "prod" } };
    const rules = [{ action: "manage", subject: ProjectPermissionSub.Secrets, conditions }];
    const scoped = applyOauthScopeToProjectRules(rules, [OauthScope.SecretsRead]);
    expect(scoped[0]).toMatchObject({ conditions });
  });

  test("keeps inverted (cannot) rules untouched", () => {
    const rules = [
      { action: ["read"], subject: ProjectPermissionSub.Secrets },
      { action: ["read"], subject: ProjectPermissionSub.Secrets, inverted: true, conditions: { secretPath: "/x" } }
    ];
    const scoped = applyOauthScopeToProjectRules(rules, [OauthScope.SecretsRead]);
    const inverted = scoped.find((r) => r.inverted);
    expect(inverted).toBeDefined();
    expect(inverted).toMatchObject({ inverted: true, conditions: { secretPath: "/x" } });
  });

  test("secrets:describe lists secret names without granting their values", () => {
    const rules = [
      {
        action: [
          ProjectPermissionSecretActions.DescribeAndReadValue,
          ProjectPermissionSecretActions.DescribeSecret,
          ProjectPermissionSecretActions.ReadValue
        ],
        subject: ProjectPermissionSub.Secrets
      }
    ];
    const scoped = applyOauthScopeToProjectRules(rules, [OauthScope.SecretsDescribe]);
    expect(scoped).toHaveLength(1);
    expect(scoped[0].action).toEqual([ProjectPermissionSecretActions.DescribeSecret]);
  });

  test("secrets:describe keeps the describe half of a legacy read rule", () => {
    const rules = [
      { action: [ProjectPermissionSecretActions.DescribeAndReadValue], subject: ProjectPermissionSub.Secrets }
    ];
    const scoped = applyOauthScopeToProjectRules(rules, [OauthScope.SecretsDescribe]);
    expect(scoped).toHaveLength(1);
    expect(scoped[0].action).toEqual([ProjectPermissionSecretActions.DescribeSecret]);
  });

  test("secrets:describe keeps a legacy read deny in force", () => {
    const rules = [
      { action: [ProjectPermissionSecretActions.DescribeAndReadValue], subject: ProjectPermissionSub.Secrets },
      {
        action: [ProjectPermissionSecretActions.DescribeAndReadValue],
        subject: ProjectPermissionSub.Secrets,
        inverted: true,
        conditions: { environment: "prod" }
      }
    ];
    const ability = createMongoAbility(applyOauthScopeToProjectRules(rules, [OauthScope.SecretsDescribe]));
    const describe = (environment: string) =>
      ability.can(
        ProjectPermissionSecretActions.DescribeSecret,
        subject(ProjectPermissionSub.Secrets, { environment })
      );

    expect(describe("dev")).toBe(true);
    expect(describe("prod")).toBe(false);
  });

  test("secrets:write grants writes without reads", () => {
    const rules = [{ action: "manage", subject: ProjectPermissionSub.Secrets }];
    const scoped = applyOauthScopeToProjectRules(rules, [OauthScope.SecretsWrite]);
    expect(scoped[0].action).toEqual([
      ProjectPermissionSecretActions.Create,
      ProjectPermissionSecretActions.Edit,
      ProjectPermissionSecretActions.Delete
    ]);
  });

  test.each([ProjectPermissionSub.Environments, ProjectPermissionSub.SecretImports])(
    "secrets:write lets the user create, edit and delete %s",
    (permissionSubject) => {
      const scoped = applyOauthScopeToProjectRules(
        [{ action: "manage", subject: permissionSubject }],
        [OauthScope.SecretsWrite]
      );
      expect(scoped[0].action).toEqual([
        ProjectPermissionActions.Create,
        ProjectPermissionActions.Edit,
        ProjectPermissionActions.Delete
      ]);
    }
  );

  test("secrets:describe reads environments without changing them", () => {
    const scoped = applyOauthScopeToProjectRules(
      [{ action: "manage", subject: ProjectPermissionSub.Environments }],
      [OauthScope.SecretsDescribe]
    );
    expect(scoped[0].action).toEqual([ProjectPermissionActions.Read]);
  });

  // OAuth applications on the REST API are granted secrets:read, so it must not grow with the MCP tools.
  test("secrets:read grants nothing on environments", () => {
    const rules = [{ action: "manage", subject: ProjectPermissionSub.Environments }];
    expect(applyOauthScopeToProjectRules(rules, [OauthScope.SecretsRead])).toEqual([]);
  });

  test.each([OauthScope.SecretsDescribe, OauthScope.SecretsRead])(
    "%s lets the user read insights without generating reports",
    (scope) => {
      const ability = createMongoAbility(
        applyOauthScopeToProjectRules([{ action: "manage", subject: "all" }], [scope])
      );

      expect(ability.can(ProjectPermissionInsightsActions.Read, ProjectPermissionSub.Insights)).toBe(true);
      expect(ability.can(ProjectPermissionInsightsActions.GenerateReport, ProjectPermissionSub.Insights)).toBe(false);
    }
  );

  test.each([OauthScope.SecretsDescribe, OauthScope.SecretsRead])(
    "%s lets the user read audit logs without changing their settings",
    (scope) => {
      const ability = createMongoAbility(
        applyOauthScopeToProjectRules([{ action: "manage", subject: "all" }], [scope])
      );

      expect(ability.can(ProjectPermissionAuditLogsActions.Read, ProjectPermissionSub.AuditLogs)).toBe(true);
      expect(ability.can(ProjectPermissionAuditLogsActions.Edit, ProjectPermissionSub.AuditLogs)).toBe(false);
    }
  );

  test.each([OauthScope.SecretsDescribe, OauthScope.SecretsRead])(
    "%s lists dynamic secrets without changing them or creating leases",
    (scope) => {
      const ability = createMongoAbility(
        applyOauthScopeToProjectRules([{ action: "manage", subject: "all" }], [scope])
      );

      expect(
        ability.can(ProjectPermissionDynamicSecretActions.ReadRootCredential, ProjectPermissionSub.DynamicSecrets)
      ).toBe(true);
      [
        ProjectPermissionDynamicSecretActions.CreateRootCredential,
        ProjectPermissionDynamicSecretActions.EditRootCredential,
        ProjectPermissionDynamicSecretActions.DeleteRootCredential,
        ProjectPermissionDynamicSecretActions.Lease
      ].forEach((action) => expect(ability.can(action, ProjectPermissionSub.DynamicSecrets)).toBe(false));
    }
  );

  test("secrets:write creates, changes and deletes dynamic secrets and manages their leases", () => {
    const scoped = applyOauthScopeToProjectRules(
      [{ action: "manage", subject: ProjectPermissionSub.DynamicSecrets }],
      [OauthScope.SecretsWrite]
    );

    expect(scoped[0].action).toEqual([
      ProjectPermissionDynamicSecretActions.CreateRootCredential,
      ProjectPermissionDynamicSecretActions.EditRootCredential,
      ProjectPermissionDynamicSecretActions.DeleteRootCredential,
      ProjectPermissionDynamicSecretActions.Lease
    ]);
  });

  test("empty scopes deny all (no allow-rules survive)", () => {
    const rules = [{ action: "manage", subject: "all" }];
    const scoped = applyOauthScopeToProjectRules(rules, []);
    expect(scoped).toEqual([]);
  });
});

describe("applyOauthScopeToOrgRules", () => {
  const orgRules = [
    { action: [OrgPermissionActions.Create], subject: OrgPermissionSubjects.Workspace },
    { action: [OrgPermissionProjectActions.Create], subject: OrgPermissionSubjects.Project },
    { action: [OrgPermissionActions.Create], subject: OrgPermissionSubjects.Member }
  ];

  test("secrets:write lets the user create projects but not take other org actions, such as inviting members", () => {
    const scoped = applyOauthScopeToOrgRules(orgRules, [OauthScope.SecretsWrite]);
    expect(scoped.map((rule) => rule.subject)).toEqual([
      OrgPermissionSubjects.Workspace,
      OrgPermissionSubjects.Project
    ]);
  });

  test("secrets:write keeps the user's own gateway attach permissions and nothing else on gateways", () => {
    const ability = createMongoAbility(
      applyOauthScopeToOrgRules([{ action: "manage", subject: "all" }], [OauthScope.SecretsWrite])
    );

    expect(ability.can(OrgPermissionGatewayActions.AttachGateways, OrgPermissionSubjects.Gateway)).toBe(true);
    expect(ability.can(OrgPermissionGatewayPoolActions.AttachGatewayPools, OrgPermissionSubjects.GatewayPool)).toBe(
      true
    );
    expect(ability.can(OrgPermissionGatewayActions.CreateGateways, OrgPermissionSubjects.Gateway)).toBe(false);
    expect(
      createMongoAbility(applyOauthScopeToOrgRules([], [OauthScope.SecretsWrite])).can(
        OrgPermissionGatewayActions.AttachGateways,
        OrgPermissionSubjects.Gateway
      )
    ).toBe(false);
  });

  test("the read scopes grant nothing in the org", () => {
    expect(applyOauthScopeToOrgRules(orgRules, [OauthScope.SecretsRead, OauthScope.SecretsDescribe])).toEqual([]);
  });
});
