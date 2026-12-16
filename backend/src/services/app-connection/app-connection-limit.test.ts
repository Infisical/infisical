import { describe, expect, test, vi } from "vitest";

import { Permission } from "@app/domains/platform/access-control/ce/module";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import {
  OrgPermissionAppConnectionActions,
  OrgPermissionSubjects
} from "@app/domains/platform/organizations/ce/module";
import { ActorType, AuthMethod } from "@app/lib/auth/actor-types";
import { BadRequestError } from "@app/lib/errors";
import { TRequestActor } from "@app/lib/types";

import { AppConnection } from "./app-connection-enums";
import { appConnectionServiceFactory } from "./app-connection-service";

const config = vi.hoisted(() => ({ isCloud: true }));

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => config
}));

// Validation runs right after the cap check, so hitting it means the cap let the create through.
const validationReached = vi.hoisted(() => new Error("validation reached"));

vi.mock("./app-connection-fns", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./app-connection-fns")>();
  return {
    ...actual,
    validateAppConnectionCredentials: async () => {
      throw validationReached;
    }
  };
});

const ROOT_ORG_ID = "root-org";

const actor = {
  type: ActorType.USER,
  id: "user-1",
  authMethod: AuthMethod.EMAIL,
  orgId: "sub-org",
  rootOrgId: ROOT_ORG_ID,
  parentOrgId: ROOT_ORG_ID,
  principal: {
    type: ActorType.USER,
    id: "user-1",
    username: "user",
    email: null,
    authMethod: AuthMethod.EMAIL,
    isSuperAdmin: false
  },
  org: {
    id: "sub-org",
    name: "sub",
    rootOrgId: ROOT_ORG_ID,
    parentOrgId: ROOT_ORG_ID,
    shouldUseNewPrivilegeSystem: true,
    ssoPolicy: { authEnforced: false, googleSsoAuthEnforced: false, bypassOrgAuthEnabled: false }
  }
} as unknown as TRequestActor;

const canCreateOrgConnections = Permission.fromRules({
  rules: [{ action: OrgPermissionAppConnectionActions.Create, subject: OrgPermissionSubjects.AppConnections }]
});

const setup = ({ cap, used, isCloud = true }: { cap: number | null; used: number; isCloud?: boolean }) => {
  config.isCloud = isCloud;
  const primaryTx = { primary: true };
  const appConnectionDAL = {
    countInOrgTree: vi.fn(async () => used),
    transaction: vi.fn(async (callback: (tx: unknown) => Promise<unknown>) => callback(primaryTx))
  };
  const overrides: Record<string, unknown> = {
    appConnectionDAL,
    orgPermissionService: { getOrgPermission: vi.fn(async () => canCreateOrgConnections) },
    licenseService: new FakeLicenseService().setPlan(actor.org.id, { platformAppConnectionsPerOrgLimit: cap })
  };
  const deps = new Proxy(overrides, {
    get: (target, key: string) => (key in target ? target[key] : new Proxy({}, { get: () => vi.fn() }))
  });
  const service = appConnectionServiceFactory(deps as unknown as Parameters<typeof appConnectionServiceFactory>[0]);
  const create = () =>
    service.createAppConnection(
      { name: "conn", app: AppConnection.AWS, method: "access-key", credentials: {} } as unknown as Parameters<
        typeof service.createAppConnection
      >[0],
      actor
    );
  return { create, appConnectionDAL, primaryTx };
};

describe("createAppConnection resource limit", () => {
  test("should refuse a connection once the org tree has the plan's maximum", async () => {
    // Setup
    const { create, appConnectionDAL, primaryTx } = setup({ cap: 3, used: 3 });

    // Action
    const result = create();

    // Assert
    await expect(result).rejects.toBeInstanceOf(BadRequestError);
    await expect(result).rejects.toThrow(
      "Your organization and its sub-organizations already have the maximum of 3 app connections. Delete app connections you no longer use before creating another."
    );
    expect(appConnectionDAL.countInOrgTree).toHaveBeenCalledWith(ROOT_ORG_ID, primaryTx);
  });

  test("should allow a connection below the plan's maximum", async () => {
    // Setup
    const { create } = setup({ cap: 3, used: 2 });

    // Action
    const result = create();

    // Assert
    await expect(result).rejects.toBe(validationReached);
  });

  test("should not count connections when the plan has no cap", async () => {
    // Setup
    const { create, appConnectionDAL } = setup({ cap: null, used: 100 });

    // Action
    const result = create();

    // Assert
    await expect(result).rejects.toBe(validationReached);
    expect(appConnectionDAL.countInOrgTree).not.toHaveBeenCalled();
  });

  test("should not cap connections off Infisical Cloud", async () => {
    // Setup
    const { create, appConnectionDAL } = setup({ cap: 0, used: 100, isCloud: false });

    // Action
    const result = create();

    // Assert
    await expect(result).rejects.toBe(validationReached);
    expect(appConnectionDAL.countInOrgTree).not.toHaveBeenCalled();
  });
});
