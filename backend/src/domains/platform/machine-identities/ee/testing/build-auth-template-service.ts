import { MongoAbility } from "@casl/ability";
import { vi } from "vitest";

import { TActorContext } from "@app/domains/lib/actor-context";
import { ActorPermission } from "@app/domains/platform/access-control/ce/module";
import { FakeGatewayAttachService } from "@app/domains/platform/gateway/ce/testing/fake-gateway-attach-service";
import { FakeGatewayReadService } from "@app/domains/platform/gateway/ce/testing/fake-gateway-read-service";
import { FakeInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/testing/fake-instance-config-service";
import { KmsDataKey } from "@app/domains/platform/kms-core/ce/module";
import { FakeKmsCore } from "@app/domains/platform/kms-core/ce/testing/fake-kms-core";
import { TPlanFeatures } from "@app/domains/platform/license/ce/module";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";

import { MANAGE_ALL, ORG_ID } from "../../ce/testing/identity-services-fixture";
import { AuthTemplate } from "../models/auth-template";
import { AuthTemplateService } from "../services/auth-templates/service";
import { buildMachineIdentitiesEeStores } from "./build-machine-identities-ee-stores";
import { FakeTemplateUrlGuard } from "./fake-template-url-guard";

type TRules = MongoAbility["rules"];

// The auth template service over in-memory stores. The actor holds orgRules in the org and projectRules in every
// project; every plan feature the templates touch is on unless plan says otherwise.
export const buildAuthTemplateService = ({
  orgRules = MANAGE_ALL,
  projectRules = MANAGE_ALL,
  plan = {}
}: {
  orgRules?: TRules;
  projectRules?: TRules;
  plan?: Partial<TPlanFeatures>;
} = {}) => {
  const stores = buildMachineIdentitiesEeStores();
  const kms = new FakeKmsCore();
  const urlGuard = new FakeTemplateUrlGuard();
  const gatewayReadService = new FakeGatewayReadService();
  const gatewayAttachService = new FakeGatewayAttachService();
  const licenseService = new FakeLicenseService().setPlan(ORG_ID, {
    machineIdentityAuthTemplates: true,
    gateway: true,
    gatewayPool: true,
    ...plan
  });
  const instanceConfigService = new FakeInstanceConfigService({ settings: { adminIdentityIds: [] } });
  // Server admin identities are named once linked, since an identity's id is only known then.
  const makeServerAdmins = (identityIds: string[]) => {
    const getSettings = instanceConfigService.getSettings.bind(instanceConfigService);
    vi.spyOn(instanceConfigService, "getSettings").mockImplementation(async () => ({
      ...(await getSettings()),
      adminIdentityIds: identityIds
    }));
  };
  const permissionOf = (rules: TRules, actor: TActorContext) =>
    ActorPermission.of({ rules: rules as never, usesNewPrivilegeSystem: actor.org.shouldUseNewPrivilegeSystem });
  const orgPermissionService = {
    getOrgPermission: vi.fn(async ({ actor }: { actor: TActorContext }) => permissionOf(orgRules, actor)),
    getGrantPermissions: vi.fn(async () => [])
  };
  const folderGrantPermissions = {
    getProjectPermissionWithFolderGrants: vi.fn(async ({ actor }: { actor: TActorContext; projectId: string }) =>
      permissionOf(projectRules, actor)
    ),
    getFolderGrantPermissions: vi.fn(async () => [])
  };
  const projectPermissionService = { getGrantPermissions: vi.fn(async () => []) };
  const actorGrantsService = { getActorGrants: vi.fn() };

  const service = new AuthTemplateService(
    stores.transactionRunner,
    stores.authTemplateStore,
    urlGuard,
    orgPermissionService as never,
    projectPermissionService as never,
    folderGrantPermissions as never,
    actorGrantsService as never,
    instanceConfigService,
    licenseService,
    kms.kmsDataKeyService,
    gatewayReadService,
    gatewayAttachService
  );

  const cipher = () =>
    kms.kmsDataKeyService.createCipherPairWithDataKey({ type: KmsDataKey.Organization, orgId: ORG_ID });

  // A template in the org, its fields encrypted as the service stores them.
  const seedTemplate = async ({
    authMethod,
    fields,
    name = "auth-template",
    gatewayV2Id = null,
    gatewayPoolId = null
  }: {
    authMethod: string;
    fields: Record<string, unknown>;
    name?: string;
    gatewayV2Id?: string | null;
    gatewayPoolId?: string | null;
  }) => {
    const { encryptor } = await cipher();
    return stores.authTemplateStore.insert(
      AuthTemplate.create({
        orgId: ORG_ID,
        name,
        authMethod,
        encryptedFields: encryptor({ plainText: Buffer.from(JSON.stringify(fields)) }).cipherTextBlob,
        gatewayV2Id,
        gatewayPoolId
      })
    );
  };

  // The stored fields of a template, decrypted.
  const storedFieldsOf = async (templateId: string) => {
    const template = await stores.authTemplateStore.findInOrg({ id: templateId, orgId: ORG_ID });
    if (!template) return null;
    const { decryptor } = await cipher();
    return JSON.parse(decryptor({ cipherTextBlob: template.encryptedFields }).toString()) as Record<string, unknown>;
  };

  const decrypt = async (blob: Buffer | null | undefined) => {
    if (!blob) return blob;
    const { decryptor } = await cipher();
    return decryptor({ cipherTextBlob: blob }).toString();
  };

  return {
    ...stores,
    service,
    urlGuard,
    gatewayReadService,
    gatewayAttachService,
    licenseService,
    orgPermissionService,
    folderGrantPermissions,
    makeServerAdmins,
    seedTemplate,
    storedFieldsOf,
    decrypt
  };
};
