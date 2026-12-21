import { describe, expect, test } from "vitest";

import { RuleViolationError } from "@app/domains/lib/errors";
import { Permission } from "@app/domains/platform/access-control/ce/module";
import { InstanceType } from "@app/domains/platform/license/ce/module";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import {
  OrgPermissionAppConnectionActions,
  OrgPermissionSubjects
} from "@app/domains/platform/organizations/ce/module";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { buildAppConnections } from "../../testing/build-app-connections";

const ROOT_ORG_ID = "8f1d2c3b-4a5e-4f60-9a7b-1c2d3e4f5a6b";
const SUB_ORG_ID = "2a3b4c5d-6e7f-4a8b-9c0d-1e2f3a4b5c6d";

const actor = actorContext({
  principal: userPrincipal(),
  org: actorOrg({ id: SUB_ORG_ID, rootOrgId: ROOT_ORG_ID, parentOrgId: ROOT_ORG_ID })
});

const canCreateOrgConnections = Permission.fromRules({
  rules: [{ action: OrgPermissionAppConnectionActions.Create, subject: OrgPermissionSubjects.AppConnections }]
});

// Validation runs right after the cap check, so reaching it means the cap let the create through.
class ValidationReached extends Error {}

const setup = ({ cap, used, isCloud = true }: { cap: number | null; used: number; isCloud?: boolean }) => {
  const licenseService = new FakeLicenseService().setPlan(SUB_ORG_ID, { platformAppConnectionsPerOrgLimit: cap });
  if (!isCloud) licenseService.instance = { ...licenseService.instance, instanceType: InstanceType.OnPrem };

  const built = buildAppConnections({
    orgPermission: canCreateOrgConnections,
    licenseService,
    providers: {
      validateCredentials: async () => {
        throw new ValidationReached();
      }
    }
  });
  built.state.rootOrgIds.set(SUB_ORG_ID, ROOT_ORG_ID);
  for (let i = 0; i < used; i += 1) {
    built.state.seed({ name: `conn-${i}`, app: AppConnectionProvider.AWS, orgId: i % 2 ? SUB_ORG_ID : ROOT_ORG_ID });
  }

  const create = () =>
    built.appConnectionsService.createAppConnection(
      { name: "conn", app: AppConnectionProvider.AWS, method: "access-key", credentials: {} } as unknown as Parameters<
        typeof built.appConnectionsService.createAppConnection
      >[0],
      actor
    );
  return { create };
};

describe("createAppConnection resource limit", () => {
  test("should refuse a connection once the org tree has the plan's maximum", async () => {
    // Setup
    const { create } = setup({ cap: 3, used: 3 });

    // Action
    const result = create();

    // Assert
    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toThrow(
      "Your organization and its sub-organizations already have the maximum of 3 app connections. Delete app connections you no longer use before creating another."
    );
  });

  test("should allow a connection below the plan's maximum", async () => {
    // Setup
    const { create } = setup({ cap: 3, used: 2 });

    // Action
    const result = create();

    // Assert
    await expect(result).rejects.toBeInstanceOf(ValidationReached);
  });

  test("should not cap connections when the plan has no cap", async () => {
    // Setup
    const { create } = setup({ cap: null, used: 100 });

    // Action
    const result = create();

    // Assert
    await expect(result).rejects.toBeInstanceOf(ValidationReached);
  });

  test("should not cap connections off Infisical Cloud", async () => {
    // Setup
    const { create } = setup({ cap: 0, used: 100, isCloud: false });

    // Action
    const result = create();

    // Assert
    await expect(result).rejects.toBeInstanceOf(ValidationReached);
  });
});
