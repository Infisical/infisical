import { describe, expect, test } from "vitest";

import { KmsDataKey } from "@app/domains/platform/kms-core/ce/module";
import { FakeKmsCore } from "@app/domains/platform/kms-core/ce/testing/fake-kms-core";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { AuthTemplateMethod } from "@app/domains/platform/machine-identities/ce/module";
import { buildActor, ORG_ID } from "@app/domains/platform/machine-identities/ce/testing/identity-services-fixture";

import { machineIdentitiesAuthTemplateResolver } from "./machine-identities-auth-template-links";

const TEMPLATE_ID = "4f1c2d3e-5a6b-4c7d-8e9f-0a1b2c3d4e5f";
const PLAN_MESSAGE =
  "Failed to use identity auth template due to plan restriction. Upgrade plan to access machine identity auth templates.";

const build = async ({ hasTemplatesPlan }: { hasTemplatesPlan: boolean }) => {
  const kms = new FakeKmsCore();
  const { encryptor } = await kms.kmsDataKeyService.createCipherPairWithDataKey({
    type: KmsDataKey.Organization,
    orgId: ORG_ID
  });
  const template = {
    id: TEMPLATE_ID,
    name: "corp-ldap",
    authMethod: AuthTemplateMethod.Ldap,
    updatedAt: new Date("2026-10-01T00:00:00Z"),
    templateFields: encryptor({ plainText: Buffer.from(JSON.stringify({ url: "ldaps://ldap.example.com" })) })
      .cipherTextBlob,
    gatewayId: null,
    gatewayV2Id: null,
    gatewayPoolId: null
  };
  const permissionChecks: unknown[] = [];
  const resolver = machineIdentitiesAuthTemplateResolver({
    identityAuthTemplateDAL: {
      findByIdAndOrgId: async (id: string, orgId: string) =>
        (id === TEMPLATE_ID && orgId === ORG_ID ? template : undefined) as never
    },
    licenseService: new FakeLicenseService().setPlan(ORG_ID, { machineIdentityAuthTemplates: hasTemplatesPlan }),
    orgPermissionService: {
      getOrgPermission: async () => ({ assert: (check: unknown) => permissionChecks.push(check) }) as never
    },
    kmsDataKeyService: kms.kmsDataKeyService
  });
  const resolve = (isAlreadyLinked?: boolean) =>
    resolver.resolveForLink({
      actor: buildActor(),
      orgId: ORG_ID,
      templateId: TEMPLATE_ID,
      authMethod: AuthTemplateMethod.Ldap,
      notFoundLabel: "LDAP",
      isAlreadyLinked
    });
  return { resolve, permissionChecks };
};

describe("machineIdentitiesAuthTemplateResolver.resolveForLink", () => {
  test("should refuse a new link when the plan has no auth templates", async () => {
    // Setup
    const { resolve, permissionChecks } = await build({ hasTemplatesPlan: false });

    // Action
    const result = resolve();

    // Assert
    await expect(result).rejects.toMatchObject({ name: "RuleViolationError", message: PLAN_MESSAGE });
    expect(permissionChecks).toEqual([]);
  });

  test("should resolve the template a config already links without the plan, still checking the permission", async () => {
    // Setup
    const { resolve, permissionChecks } = await build({ hasTemplatesPlan: false });

    // Action
    const template = await resolve(true);

    // Assert
    expect(template).toMatchObject({ id: TEMPLATE_ID, name: "corp-ldap", fields: { url: "ldaps://ldap.example.com" } });
    expect(permissionChecks).toHaveLength(1);
  });
});
