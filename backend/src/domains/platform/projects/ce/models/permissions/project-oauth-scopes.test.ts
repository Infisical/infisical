import { createMongoAbility, subject } from "@casl/ability";

import { RuleSet, TRuleLike } from "@app/domains/platform/access-control/ce/module";
import { OauthScope } from "@app/lib/auth/oauth-scopes";

import { narrowToProjectOauthScopes } from "./project-oauth-scopes";
import {
  ProjectPermissionActions,
  ProjectPermissionAppConnectionActions,
  ProjectPermissionAuditLogsActions,
  ProjectPermissionCertificateActions,
  ProjectPermissionCertificateAuthorityActions,
  ProjectPermissionCertificatePolicyActions,
  ProjectPermissionCertificateProfileActions,
  ProjectPermissionCommitsActions,
  ProjectPermissionDynamicSecretActions,
  ProjectPermissionInsightsActions,
  ProjectPermissionPkiSyncActions,
  ProjectPermissionSecretActions,
  ProjectPermissionSub
} from "./project-permission-set";

const narrow = <T extends TRuleLike>(rules: T[], scopes: OauthScope[]) =>
  narrowToProjectOauthScopes(RuleSet.of(rules), scopes).rules;

describe("narrowToProjectOauthScopes", () => {
  test("should drop rules whose subject is out of scope", () => {
    // Setup
    const rules = [
      { action: ["read"], subject: ProjectPermissionSub.Secrets },
      { action: ["read"], subject: ProjectPermissionSub.Member }
    ];

    // Action
    const scoped = narrow(rules, [OauthScope.SecretsRead]);

    // Assert
    expect(scoped).toHaveLength(1);
    expect(scoped[0].subject).toBe(ProjectPermissionSub.Secrets);
  });

  test("should narrow actions to the scope-permitted subset, never expanding them", () => {
    // Setup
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

    // Action
    const scoped = narrow(rules, [OauthScope.SecretsRead]);

    // Assert
    expect(scoped).toHaveLength(1);
    expect(scoped[0].action).toEqual([ProjectPermissionSecretActions.DescribeAndReadValue]);
  });

  test("should expand a manage rule to exactly the scope-permitted actions", () => {
    // Setup
    const rules = [{ action: "manage", subject: ProjectPermissionSub.Secrets }];

    // Action
    const scoped = narrow(rules, [OauthScope.SecretsRead]);

    // Assert
    expect(scoped).toHaveLength(1);
    expect(scoped[0].action).toEqual(
      expect.arrayContaining([
        ProjectPermissionSecretActions.DescribeAndReadValue,
        ProjectPermissionSecretActions.DescribeSecret,
        ProjectPermissionSecretActions.ReadValue
      ])
    );
    expect(scoped[0].action).not.toContain(ProjectPermissionSecretActions.Create);
  });

  test("should fan an all-subjects admin rule out across the in-scope subjects only", () => {
    // Setup
    const rules = [{ action: "manage", subject: "all" }];

    // Action
    const scoped = narrow(rules, [OauthScope.SecretsRead]);

    // Assert
    const subjects = scoped.map((rule) => rule.subject);
    expect(subjects).toEqual(
      expect.arrayContaining([
        ProjectPermissionSub.Secrets,
        ProjectPermissionSub.SecretFolders,
        ProjectPermissionSub.SecretImports
      ])
    );
    expect(subjects).not.toContain(ProjectPermissionSub.Member);
  });

  test("should keep a rule's conditions while narrowing its actions", () => {
    // Setup
    const conditions = { environment: { $eq: "prod" } };
    const rules = [{ action: "manage", subject: ProjectPermissionSub.Secrets, conditions }];

    // Action
    const scoped = narrow(rules, [OauthScope.SecretsRead]);

    // Assert
    expect(scoped[0]).toMatchObject({ conditions });
  });

  test("should leave inverted rules untouched", () => {
    // Setup
    const rules = [
      { action: ["read"], subject: ProjectPermissionSub.Secrets },
      { action: ["read"], subject: ProjectPermissionSub.Secrets, inverted: true, conditions: { secretPath: "/x" } }
    ];

    // Action
    const scoped = narrow(rules, [OauthScope.SecretsRead]);

    // Assert
    expect(scoped.find((rule) => rule.inverted)).toMatchObject({ inverted: true, conditions: { secretPath: "/x" } });
  });

  test("should let secrets:describe list secret names without their values", () => {
    // Setup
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

    // Action
    const scoped = narrow(rules, [OauthScope.SecretsDescribe]);

    // Assert
    expect(scoped).toHaveLength(1);
    expect(scoped[0].action).toEqual([ProjectPermissionSecretActions.DescribeSecret]);
  });

  test("should keep the describe half of a legacy read rule for secrets:describe", () => {
    // Setup
    const rules = [
      { action: [ProjectPermissionSecretActions.DescribeAndReadValue], subject: ProjectPermissionSub.Secrets }
    ];

    // Action
    const scoped = narrow(rules, [OauthScope.SecretsDescribe]);

    // Assert
    expect(scoped).toHaveLength(1);
    expect(scoped[0].action).toEqual([ProjectPermissionSecretActions.DescribeSecret]);
  });

  test("should keep a legacy read deny in force for secrets:describe", () => {
    // Setup
    const rules = [
      { action: [ProjectPermissionSecretActions.DescribeAndReadValue], subject: ProjectPermissionSub.Secrets },
      {
        action: [ProjectPermissionSecretActions.DescribeAndReadValue],
        subject: ProjectPermissionSub.Secrets,
        inverted: true,
        conditions: { environment: "prod" }
      }
    ];

    // Action
    const ability = createMongoAbility(narrow(rules, [OauthScope.SecretsDescribe]));
    const canDescribe = (environment: string) =>
      ability.can(
        ProjectPermissionSecretActions.DescribeSecret,
        subject(ProjectPermissionSub.Secrets, { environment })
      );

    // Assert
    expect(canDescribe("dev")).toBe(true);
    expect(canDescribe("prod")).toBe(false);
  });

  test.each([OauthScope.SecretsDescribe, OauthScope.SecretsRead])(
    "should let %s read secret version history without rolling it back",
    (scope) => {
      // Setup
      const rules = [
        {
          action: [ProjectPermissionCommitsActions.Read, ProjectPermissionCommitsActions.PerformRollback],
          subject: ProjectPermissionSub.Commits
        }
      ];

      // Action
      const scoped = narrow(rules, [scope]);

      // Assert
      expect(scoped).toHaveLength(1);
      expect(scoped[0].action).toEqual([ProjectPermissionCommitsActions.Read]);
    }
  );

  test("should grant writes without reads for secrets:write", () => {
    // Setup
    const rules = [{ action: "manage", subject: ProjectPermissionSub.Secrets }];

    // Action
    const scoped = narrow(rules, [OauthScope.SecretsWrite]);

    // Assert
    expect(scoped[0].action).toEqual([
      ProjectPermissionSecretActions.Create,
      ProjectPermissionSecretActions.Edit,
      ProjectPermissionSecretActions.Delete
    ]);
  });

  test.each([ProjectPermissionSub.Environments, ProjectPermissionSub.SecretImports])(
    "should let secrets:write create, edit and delete %s",
    (permissionSubject) => {
      // Setup
      const rules = [{ action: "manage", subject: permissionSubject }];

      // Action
      const scoped = narrow(rules, [OauthScope.SecretsWrite]);

      // Assert
      expect(scoped[0].action).toEqual([
        ProjectPermissionActions.Create,
        ProjectPermissionActions.Edit,
        ProjectPermissionActions.Delete
      ]);
    }
  );

  test("should let secrets:describe read environments without changing them", () => {
    // Setup
    const rules = [{ action: "manage", subject: ProjectPermissionSub.Environments }];

    // Action
    const scoped = narrow(rules, [OauthScope.SecretsDescribe]);

    // Assert
    expect(scoped[0].action).toEqual([ProjectPermissionActions.Read]);
  });

  // OAuth applications on the REST API are granted secrets:read, so it must not grow with the MCP tools.
  test("should grant nothing on environments for secrets:read", () => {
    // Setup
    const rules = [{ action: "manage", subject: ProjectPermissionSub.Environments }];

    // Action
    const scoped = narrow(rules, [OauthScope.SecretsRead]);

    // Assert
    expect(scoped).toEqual([]);
  });

  test.each([OauthScope.SecretsDescribe, OauthScope.SecretsRead])(
    "should let %s read insights without generating reports",
    (scope) => {
      // Setup
      const rules = [{ action: "manage", subject: "all" }];

      // Action
      const ability = createMongoAbility(narrow(rules, [scope]));

      // Assert
      expect(ability.can(ProjectPermissionInsightsActions.Read, ProjectPermissionSub.Insights)).toBe(true);
      expect(ability.can(ProjectPermissionInsightsActions.GenerateReport, ProjectPermissionSub.Insights)).toBe(false);
    }
  );

  test.each([OauthScope.SecretsDescribe, OauthScope.SecretsRead])(
    "should let %s read audit logs without changing their settings",
    (scope) => {
      // Setup
      const rules = [{ action: "manage", subject: "all" }];

      // Action
      const ability = createMongoAbility(narrow(rules, [scope]));

      // Assert
      expect(ability.can(ProjectPermissionAuditLogsActions.Read, ProjectPermissionSub.AuditLogs)).toBe(true);
      expect(ability.can(ProjectPermissionAuditLogsActions.Edit, ProjectPermissionSub.AuditLogs)).toBe(false);
    }
  );

  test.each([OauthScope.SecretsDescribe, OauthScope.SecretsRead])(
    "should let %s list dynamic secrets without changing them or creating leases",
    (scope) => {
      // Action
      const ability = createMongoAbility(narrow([{ action: "manage", subject: "all" }], [scope]));

      // Assert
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

  test("should let secrets:write create, change and delete dynamic secrets and manage their leases", () => {
    // Action
    const scoped = narrow(
      [{ action: "manage", subject: ProjectPermissionSub.DynamicSecrets }],
      [OauthScope.SecretsWrite]
    );

    // Assert
    expect(scoped[0].action).toEqual([
      ProjectPermissionDynamicSecretActions.CreateRootCredential,
      ProjectPermissionDynamicSecretActions.EditRootCredential,
      ProjectPermissionDynamicSecretActions.DeleteRootCredential,
      ProjectPermissionDynamicSecretActions.Lease
    ]);
  });

  test("should let certificate-manager:read read certificates without private keys or changing any", () => {
    // Action
    const ability = createMongoAbility(
      narrow([{ action: "manage", subject: "all" }], [OauthScope.CertificateManagerRead])
    );

    // Assert
    expect(ability.can(ProjectPermissionCertificateActions.Read, ProjectPermissionSub.Certificates)).toBe(true);
    expect(ability.can(ProjectPermissionCertificateActions.ReadPrivateKey, ProjectPermissionSub.Certificates)).toBe(
      false
    );
    expect(ability.can(ProjectPermissionCertificateActions.Edit, ProjectPermissionSub.Certificates)).toBe(false);
    expect(ability.can(ProjectPermissionCertificateActions.Delete, ProjectPermissionSub.Certificates)).toBe(false);
    expect(
      ability.can(ProjectPermissionCertificateProfileActions.IssueCert, ProjectPermissionSub.CertificateProfiles)
    ).toBe(false);
    expect(
      ability.can(ProjectPermissionCertificateAuthorityActions.Create, ProjectPermissionSub.CertificateAuthorities)
    ).toBe(false);
  });

  test("should let certificate-manager:write read private keys, issue, change, revoke, delete and set up", () => {
    // Action
    const ability = createMongoAbility(
      narrow([{ action: "manage", subject: "all" }], [OauthScope.CertificateManagerWrite])
    );

    // Assert
    expect(
      ability.can(ProjectPermissionCertificateProfileActions.IssueCert, ProjectPermissionSub.CertificateProfiles)
    ).toBe(true);
    expect(ability.can(ProjectPermissionCertificateActions.Delete, ProjectPermissionSub.Certificates)).toBe(true);
    expect(
      ability.can(ProjectPermissionCertificateAuthorityActions.Create, ProjectPermissionSub.CertificateAuthorities)
    ).toBe(true);
    expect(ability.can(ProjectPermissionAppConnectionActions.Connect, ProjectPermissionSub.AppConnections)).toBe(true);
    expect(
      ability.can(ProjectPermissionCertificateAuthorityActions.Delete, ProjectPermissionSub.CertificateAuthorities)
    ).toBe(true);
    expect(ability.can(ProjectPermissionCertificateActions.ReadPrivateKey, ProjectPermissionSub.Certificates)).toBe(
      true
    );
    expect(
      ability.can(ProjectPermissionCertificateProfileActions.Delete, ProjectPermissionSub.CertificateProfiles)
    ).toBe(true);
    expect(
      ability.can(ProjectPermissionCertificatePolicyActions.Delete, ProjectPermissionSub.CertificatePolicies)
    ).toBe(true);
    expect(ability.can(ProjectPermissionPkiSyncActions.Delete, ProjectPermissionSub.PkiSyncs)).toBe(true);
  });

  test("should deny everything for an empty scope list", () => {
    // Setup
    const rules = [{ action: "manage", subject: "all" }];

    // Action
    const scoped = narrow(rules, []);

    // Assert
    expect(scoped).toEqual([]);
  });
});
