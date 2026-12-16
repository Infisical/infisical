import { RuleViolationError } from "@app/domains/lib/errors";

import { testFeatures } from "../testing/test-features";
import { Plan } from "./plan";
import { ResourceLimit, ResourceLimits } from "./resource-limits";

const limitsWithGroupCap = (cap: number | null | undefined) =>
  ResourceLimits.fromPlan(Plan.restore({ ...testFeatures(), platformGroupsPerOrgLimit: cap }));

describe("ResourceLimits", () => {
  test("reads the cap from the plan", () => {
    expect(limitsWithGroupCap(10).max(ResourceLimit.GroupsPerOrg)).toBe(10);
  });

  test("a null or missing cap leaves the org uncapped", () => {
    expect(limitsWithGroupCap(null).max(ResourceLimit.GroupsPerOrg)).toBeNull();
    expect(limitsWithGroupCap(undefined).max(ResourceLimit.GroupsPerOrg)).toBeNull();
    expect(() =>
      limitsWithGroupCap(null).assertWithin({ limit: ResourceLimit.GroupsPerOrg, used: 1_000_000, describe: () => "x" })
    ).not.toThrow();
  });

  test("none() caps nothing", () => {
    expect(ResourceLimits.none().max(ResourceLimit.GroupsPerOrg)).toBeNull();
  });

  test("allows reaching the cap and refuses going past it with a ResourceLimitExceeded rule violation", () => {
    const limits = limitsWithGroupCap(10);
    const check = (used: number, adding?: number) => () =>
      limits.assertWithin({ limit: ResourceLimit.GroupsPerOrg, used, adding, describe: (max) => `at most ${max}` });

    expect(check(9)).not.toThrow();
    expect(check(8, 2)).not.toThrow();
    expect(check(10)).toThrow(RuleViolationError);
    expect(check(10)).toThrow("at most 10");
    expect(check(9, 2)).toThrow(RuleViolationError);

    try {
      check(10)();
    } catch (error) {
      expect((error as RuleViolationError).name).toBe("ResourceLimitExceeded");
      expect((error as RuleViolationError).details).toEqual({
        limit: ResourceLimit.GroupsPerOrg,
        max: 10,
        used: 10,
        adding: 1
      });
    }
  });

  test("every platform cap reads its own plan field", () => {
    const caps: [ResourceLimit, keyof ReturnType<typeof testFeatures>][] = [
      [ResourceLimit.SubOrgsPerOrg, "platformSubOrgsPerOrgLimit"],
      [ResourceLimit.UniversalAuthClientSecretsPerIdentity, "platformUniversalAuthClientSecretsPerIdentityLimit"],
      [ResourceLimit.TokenAuthTokensPerIdentity, "platformTokenAuthTokensPerIdentityLimit"],
      [ResourceLimit.GroupsPerOrg, "platformGroupsPerOrgLimit"],
      [ResourceLimit.OrgRolesPerOrg, "platformOrgRolesPerOrgLimit"],
      [ResourceLimit.ProjectRolesPerProject, "platformProjectRolesPerProjectLimit"],
      [ResourceLimit.PrivilegesPerMembership, "platformPrivilegesPerMembershipLimit"],
      [ResourceLimit.GroupMembershipsPerProject, "platformGroupMembershipsPerProjectLimit"],
      [ResourceLimit.ScimTokensPerOrg, "platformScimTokensPerOrgLimit"],
      [ResourceLimit.LdapGroupMapsPerConfig, "platformLdapGroupMapsPerConfigLimit"],
      [ResourceLimit.EmailDomainsPerOrg, "platformEmailDomainsPerOrgLimit"],
      [ResourceLimit.OauthClientsPerOrg, "platformOauthClientsPerOrgLimit"],
      [ResourceLimit.WorkflowIntegrationsPerOrg, "platformWorkflowIntegrationsPerOrgLimit"],
      [ResourceLimit.IncidentContactsPerOrg, "platformIncidentContactsPerOrgLimit"],
      [ResourceLimit.IdentityAuthTemplatesPerOrg, "platformIdentityAuthTemplatesPerOrgLimit"],
      [ResourceLimit.ExternalKmsPerOrg, "platformExternalKmsPerOrgLimit"],
      [ResourceLimit.AppConnectionsPerOrg, "platformAppConnectionsPerOrgLimit"],
      [ResourceLimit.GatewaysPerOrg, "platformGatewaysPerOrgLimit"],
      [ResourceLimit.GatewayPoolsPerOrg, "platformGatewayPoolsPerOrgLimit"],
      [ResourceLimit.RelaysPerOrg, "platformRelaysPerOrgLimit"],
      [ResourceLimit.TrustedIpsPerProject, "platformTrustedIpsPerProjectLimit"],
      [ResourceLimit.SharedSecretsPerActor, "platformSharedSecretsPerActorLimit"],
      [ResourceLimit.AlertsPerScope, "platformAlertsPerScopeLimit"]
    ];
    const features = { ...testFeatures() };
    caps.forEach(([, field], index) => {
      (features as Record<string, unknown>)[field] = index + 1;
    });
    const limits = ResourceLimits.fromPlan(Plan.restore(features));
    caps.forEach(([limit], index) => expect(limits.max(limit)).toBe(index + 1));
  });
});
