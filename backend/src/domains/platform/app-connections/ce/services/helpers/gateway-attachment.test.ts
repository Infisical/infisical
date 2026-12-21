import { describe, expect, test } from "vitest";

import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { Permission } from "@app/domains/platform/access-control/ce/module";
import { getMissingGatewayMessage } from "@app/domains/platform/gateway/ce/module";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import {
  OrgPermission,
  OrgPermissionGatewayActions,
  OrgPermissionSubjects
} from "@app/domains/platform/organizations/ce/module";

import { assertGatewayAttachable, assertMayAttachGateways, assertPlanAllowsGateways } from "./gateway-attachment";

describe("assertPlanAllowsGateways", () => {
  test("refuses an org whose plan has no gateways", async () => {
    const licenseService = new FakeLicenseService().setPlan("org-1", { gateway: false });

    const result = assertPlanAllowsGateways(licenseService, "org-1");

    await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    await expect(result).rejects.toThrow("Your current plan does not support gateway usage with app connections.");
  });

  test("allows an org whose plan has gateways", async () => {
    await expect(
      assertPlanAllowsGateways(new FakeLicenseService().setPlan("org-1", { gateway: true }), "org-1")
    ).resolves.toBeUndefined();
  });
});

describe("assertMayAttachGateways", () => {
  test("needs the AttachGateways permission", () => {
    expect(() => assertMayAttachGateways(Permission.none() as unknown as OrgPermission)).toThrow(PermissionDeniedError);
    expect(() =>
      assertMayAttachGateways(
        Permission.fromRules({
          rules: [{ action: OrgPermissionGatewayActions.AttachGateways, subject: OrgPermissionSubjects.Gateway }]
        }) as unknown as OrgPermission
      )
    ).not.toThrow();
  });
});

describe("assertGatewayAttachable", () => {
  const allowAll = { assertIndividualGatewayAllowed: async () => {} };

  test("a gateway missing from the org reads as not found", async () => {
    const result = assertGatewayAttachable(
      { gatewayReadService: { findGatewayById: async () => null }, gatewayAttachService: allowAll },
      "gw-1",
      "org-1"
    );

    await expect(result).rejects.toBeInstanceOf(EntityNotFoundError);
    await expect(result).rejects.toThrow(getMissingGatewayMessage("gw-1"));
  });

  test("looks the gateway up in the given org, then asks whether it may be attached on its own", async () => {
    const calls: unknown[] = [];

    await assertGatewayAttachable(
      {
        gatewayReadService: {
          findGatewayById: async (query) => {
            calls.push(["find", query]);
            return {} as never;
          }
        },
        gatewayAttachService: {
          assertIndividualGatewayAllowed: async (query) => {
            calls.push(["allowed", query]);
          }
        }
      },
      "gw-1",
      "org-1"
    );

    expect(calls).toEqual([
      ["find", { gatewayId: "gw-1", orgId: "org-1" }],
      ["allowed", { gatewayId: "gw-1", orgId: "org-1" }]
    ]);
  });

  test("refuses when the org requires gateway pools", async () => {
    const refusal = new RuleViolationError({ message: "pools only" });

    await expect(
      assertGatewayAttachable(
        {
          gatewayReadService: { findGatewayById: async () => ({}) as never },
          gatewayAttachService: {
            assertIndividualGatewayAllowed: async () => {
              throw refusal;
            }
          }
        },
        "gw-1",
        "org-1"
      )
    ).rejects.toBe(refusal);
  });
});
