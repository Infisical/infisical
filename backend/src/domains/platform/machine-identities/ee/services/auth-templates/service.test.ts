import { MongoAbility } from "@casl/ability";

import { ReadFrom, TReadOptions } from "@app/domains/lib/data-access";
import {
  EntityNotFoundError,
  PermissionDeniedError,
  RuleViolationError,
  StateConflictError
} from "@app/domains/lib/errors";
import {
  OrgPermissionIdentityActions,
  OrgPermissionMachineIdentityAuthTemplateActions,
  OrgPermissionSubjects
} from "@app/domains/platform/organizations/ce/module";
import { userPrincipal } from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { ProjectPermissionIdentityActions, ProjectPermissionSub } from "@app/domains/platform/projects/ce/module";

import { KubernetesTokenReviewMode } from "../../../ce/models/kubernetes-auth";
import { AuthTemplateMethod } from "../../../ce/services/dependencies";
import { buildActor, ORG_ID } from "../../../ce/testing/identity-services-fixture";
import { buildAuthTemplateService } from "../../testing/build-auth-template-service";

type TRules = MongoAbility["rules"];

const PRIVATE_HOST = "https://10.0.0.1";
const PUBLIC_HOST = "https://8.8.8.8";
const GATEWAY_ID = "2d6b3f4e-1c2a-4b5d-8e9f-0a1b2c3d4e5f";
const PROJECT_ID = "project-1";

const KUBERNETES_FIELDS = {
  kubernetesHost: PUBLIC_HOST,
  tokenReviewMode: KubernetesTokenReviewMode.Api,
  tokenReviewerJwt: "reviewer-jwt",
  allowedAudience: ""
};

const OIDC_FIELDS = {
  oidcDiscoveryUrl: PUBLIC_HOST,
  boundIssuer: "https://issuer.example.com",
  boundAudiences: "https://github.com/acme",
  caCert: "stored-ca"
};

const LDAP_FIELDS = { url: "ldap://8.8.8.8", bindDN: "cn=admin", bindPass: "pw", searchBase: "dc=example" };

const TEMPLATE_EDITOR_RULES = [
  {
    action: OrgPermissionMachineIdentityAuthTemplateActions.EditTemplates,
    subject: OrgPermissionSubjects.MachineIdentityAuthTemplate
  },
  {
    action: OrgPermissionMachineIdentityAuthTemplateActions.CreateTemplates,
    subject: OrgPermissionSubjects.MachineIdentityAuthTemplate
  }
] as TRules;

const ORG_IDENTITY_EDIT_AUTH_RULE = {
  action: OrgPermissionIdentityActions.EditAuth,
  subject: OrgPermissionSubjects.Identity
} as TRules[number];

// A template of the method with one identity linked to it.
const buildWithLinkedTemplate = async ({
  authMethod,
  fields,
  gatewayV2Id = null,
  projectId = null,
  ...options
}: Parameters<typeof buildAuthTemplateService>[0] & {
  authMethod: AuthTemplateMethod;
  fields: Record<string, unknown>;
  gatewayV2Id?: string | null;
  projectId?: string | null;
}) => {
  const built = buildAuthTemplateService(options);
  const template = await built.seedTemplate({ authMethod, fields, gatewayV2Id });
  const linked = await built.linkIdentity({
    orgId: ORG_ID,
    templateId: template.id,
    authMethod,
    name: "identity",
    projectId
  });
  const configStore = {
    [AuthTemplateMethod.Kubernetes]: built.kubernetesAuthStore,
    [AuthTemplateMethod.Oidc]: built.oidcAuthStore,
    [AuthTemplateMethod.Ldap]: built.ldapAuthStore
  }[authMethod];
  const linkedConfig = async (identityId = linked.identityId) =>
    (await configStore.findByIdentityId(identityId))?.toJSON() as Record<string, unknown>;
  const patch = (templateFields: Record<string, unknown>, actor = buildActor()) =>
    built.service.updateTemplate({ actor, templateId: template.id, templateFields });
  return { ...built, template, linked, linkedConfig, patch };
};

describe("AuthTemplateService.createTemplate", () => {
  test("should store a Kubernetes template's gateway in columns and answer its reviewer JWT as a presence flag", async () => {
    // Setup
    const { service, gatewayReadService, storedFieldsOf, authTemplateStore } = buildAuthTemplateService();
    gatewayReadService.addGateway({ id: GATEWAY_ID, orgId: ORG_ID });

    // Action
    const created = await service.createTemplate({
      actor: buildActor(),
      name: "corp-k8s",
      authMethod: AuthTemplateMethod.Kubernetes,
      templateFields: { ...KUBERNETES_FIELDS, kubernetesHost: PRIVATE_HOST, gatewayId: GATEWAY_ID }
    });

    // Assert
    expect(created.templateFields).toEqual({
      kubernetesHost: PRIVATE_HOST,
      tokenReviewMode: KubernetesTokenReviewMode.Api,
      allowedAudience: "",
      verifyTlsCertificate: false,
      hasTokenReviewerJwt: true,
      gatewayId: GATEWAY_ID,
      gatewayPoolId: null
    });
    expect(await storedFieldsOf(created.id)).not.toHaveProperty("gatewayId");
    expect((await authTemplateStore.findInOrg({ id: created.id, orgId: ORG_ID }))?.gatewayColumns).toEqual({
      gatewayId: null,
      gatewayV2Id: GATEWAY_ID,
      gatewayPoolId: null
    });
  });

  test("should refuse a private LDAP URL and store nothing", async () => {
    // Setup
    const { service, authTemplateStore } = buildAuthTemplateService();

    // Action
    const result = service.createTemplate({
      actor: buildActor(),
      name: "ldap-template",
      authMethod: AuthTemplateMethod.Ldap,
      templateFields: { ...LDAP_FIELDS, url: "ldap://10.0.0.1" }
    });

    // Assert
    await expect(result).rejects.toThrow("Local IPs not allowed as URL");
    expect((await authTemplateStore.listByOrg(ORG_ID, {})).totalCount).toBe(0);
  });

  test("should refuse a template past the plan's per-org limit and store nothing", async () => {
    // Setup
    const { service, authTemplateStore } = buildAuthTemplateService({
      plan: { platformIdentityAuthTemplatesPerOrgLimit: 1 }
    });
    const create = (name: string) =>
      service.createTemplate({
        actor: buildActor(),
        name,
        authMethod: AuthTemplateMethod.Ldap,
        templateFields: LDAP_FIELDS
      });
    await create("first");

    // Action
    const result = create("second");

    // Assert
    await expect(result).rejects.toThrow(
      "Your organization and its sub-organizations already have the maximum of 1 machine identity auth templates. Delete templates you no longer use before creating another."
    );
    expect(await authTemplateStore.countInOrgTree(ORG_ID)).toBe(1);
  });

  test("should refuse when the org's plan has no auth templates", async () => {
    // Setup
    const { service } = buildAuthTemplateService({ plan: { machineIdentityAuthTemplates: false } });

    // Action
    const result = service.createTemplate({
      actor: buildActor(),
      name: "ldap-template",
      authMethod: AuthTemplateMethod.Ldap,
      templateFields: LDAP_FIELDS
    });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "RuleViolationError",
      message:
        "Failed to use identity auth template due to plan restriction. Upgrade plan to access machine identity auth templates."
    });
  });
});

describe("AuthTemplateService.updateTemplate", () => {
  describe("Kubernetes host", () => {
    test("should refuse a private host when the template has no gateway", async () => {
      // Setup
      const { patch, linkedConfig } = await buildWithLinkedTemplate({
        authMethod: AuthTemplateMethod.Kubernetes,
        fields: KUBERNETES_FIELDS
      });
      const before = await linkedConfig();

      // Action
      const result = patch({ kubernetesHost: PRIVATE_HOST });

      // Assert
      await expect(result).rejects.toThrow("Local IPs not allowed as URL");
      expect(await linkedConfig()).toEqual(before);
    });

    test("should check a scheme-less host as the dial sites send it", async () => {
      // Setup
      const { patch, urlGuard } = await buildWithLinkedTemplate({
        authMethod: AuthTemplateMethod.Kubernetes,
        fields: KUBERNETES_FIELDS
      });

      // Action
      const result = patch({ kubernetesHost: "10.0.0.1:6443" });

      // Assert
      await expect(result).rejects.toThrow("Local IPs not allowed as URL");
      expect(urlGuard.checks).toContainEqual({ method: "assertAllowed", url: "https://10.0.0.1:6443" });
    });

    test("should allow a private host while the template's gateway column is set", async () => {
      // Setup
      const { patch, linkedConfig } = await buildWithLinkedTemplate({
        authMethod: AuthTemplateMethod.Kubernetes,
        fields: KUBERNETES_FIELDS,
        gatewayV2Id: GATEWAY_ID
      });

      // Action
      await patch({ kubernetesHost: PRIVATE_HOST });

      // Assert
      expect(await linkedConfig()).toMatchObject({ kubernetesHost: PRIVATE_HOST, gatewayV2Id: GATEWAY_ID });
    });

    test("should refuse a private host when the patch clears the gateway", async () => {
      // Setup
      const { patch } = await buildWithLinkedTemplate({
        authMethod: AuthTemplateMethod.Kubernetes,
        fields: KUBERNETES_FIELDS,
        gatewayV2Id: GATEWAY_ID
      });

      // Action
      const result = patch({ kubernetesHost: PRIVATE_HOST, gatewayId: null });

      // Assert
      await expect(result).rejects.toThrow("Local IPs not allowed as URL");
    });

    test("should refuse a gateway the org does not have", async () => {
      // Setup
      const missingGatewayId = "11111111-1111-1111-1111-111111111111";
      const { patch } = await buildWithLinkedTemplate({
        authMethod: AuthTemplateMethod.Kubernetes,
        fields: KUBERNETES_FIELDS,
        gatewayV2Id: GATEWAY_ID
      });

      // Action
      const result = patch({ gatewayId: missingGatewayId });

      // Assert
      await expect(result).rejects.toThrow(`Gateway with ID '${missingGatewayId}' was not found`);
    });

    test("should refuse even an unrelated edit while a private host sits behind a deleted gateway", async () => {
      // Setup
      const { patch, linkedConfig } = await buildWithLinkedTemplate({
        authMethod: AuthTemplateMethod.Kubernetes,
        fields: { ...KUBERNETES_FIELDS, kubernetesHost: PRIVATE_HOST }
      });
      const before = await linkedConfig();

      // Action
      const result = patch({ tokenReviewerJwt: "rotated-jwt" });

      // Assert
      await expect(result).rejects.toThrow("Local IPs not allowed as URL");
      expect(await linkedConfig()).toEqual(before);
    });
  });

  describe("gateway columns", () => {
    test("should store a patched gateway in the columns and keep it out of the encrypted fields", async () => {
      // Setup
      const { patch, template, gatewayReadService, authTemplateStore, storedFieldsOf } = await buildWithLinkedTemplate({
        authMethod: AuthTemplateMethod.Kubernetes,
        fields: KUBERNETES_FIELDS
      });
      gatewayReadService.addGateway({ id: GATEWAY_ID, orgId: ORG_ID });

      // Action
      await patch({ gatewayId: GATEWAY_ID });

      // Assert
      const stored = await authTemplateStore.findInOrg({ id: template.id, orgId: ORG_ID });
      expect(stored?.gatewayColumns.gatewayV2Id).toBe(GATEWAY_ID);
      expect(await storedFieldsOf(template.id)).not.toHaveProperty("gatewayId");
    });

    test("should answer the gatewayV2Id column as the template's gatewayId", async () => {
      // Setup
      const { patch } = await buildWithLinkedTemplate({
        authMethod: AuthTemplateMethod.Kubernetes,
        fields: KUBERNETES_FIELDS,
        gatewayV2Id: GATEWAY_ID
      });

      // Action
      const { template } = await patch({ allowedAudience: "aud" });

      // Assert
      expect(template.templateFields).toMatchObject({ gatewayId: GATEWAY_ID, gatewayPoolId: null });
    });

    test("should copy a patched gateway into the linked configs", async () => {
      // Setup
      const { patch, gatewayReadService, linkedConfig } = await buildWithLinkedTemplate({
        authMethod: AuthTemplateMethod.Kubernetes,
        fields: KUBERNETES_FIELDS
      });
      gatewayReadService.addGateway({ id: GATEWAY_ID, orgId: ORG_ID });

      // Action
      await patch({ gatewayId: GATEWAY_ID });

      // Assert
      expect(await linkedConfig()).toMatchObject({ gatewayId: null, gatewayV2Id: GATEWAY_ID, gatewayPoolId: null });
    });

    test("should keep gateway fields out of a method that has none", async () => {
      // Setup
      const { patch } = await buildWithLinkedTemplate({ authMethod: AuthTemplateMethod.Ldap, fields: LDAP_FIELDS });

      // Action
      const { template } = await patch({ searchBase: "dc=other" });

      // Assert
      expect(template.templateFields).not.toHaveProperty("gatewayId");
      expect(template.templateFields).not.toHaveProperty("gatewayPoolId");
    });

    test("should leave the gateway columns alone when the patch does not name them, and copy them as they are", async () => {
      // Setup
      const { patch, authTemplateStore, linkedConfig } = await buildWithLinkedTemplate({
        authMethod: AuthTemplateMethod.Kubernetes,
        fields: KUBERNETES_FIELDS,
        gatewayV2Id: GATEWAY_ID
      });
      const update = vi.spyOn(authTemplateStore, "update");

      // Action
      await patch({ allowedAudience: "aud" });

      // Assert
      expect(update.mock.calls[0][1].gatewayColumns).toBeUndefined();
      expect(await linkedConfig()).toMatchObject({ gatewayV2Id: GATEWAY_ID, allowedAudience: "aud" });
    });
  });

  describe("OIDC", () => {
    test("should copy the whole merged connection into the linked configs, not just the patched keys", async () => {
      // Setup
      const { patch, linkedConfig, decrypt } = await buildWithLinkedTemplate({
        authMethod: AuthTemplateMethod.Oidc,
        fields: OIDC_FIELDS
      });

      // Action
      await patch({ boundIssuer: "https://other-issuer.example.com" });

      // Assert
      const config = await linkedConfig();
      expect(config).toMatchObject({
        oidcDiscoveryUrl: PUBLIC_HOST,
        boundIssuer: "https://other-issuer.example.com",
        boundAudiences: "https://github.com/acme"
      });
      expect(await decrypt(config.encryptedCaCertificate as Buffer)).toBe("stored-ca");
    });

    test("should clear the copied CA certificate when the patch empties it", async () => {
      // Setup
      const { patch, linkedConfig } = await buildWithLinkedTemplate({
        authMethod: AuthTemplateMethod.Oidc,
        fields: OIDC_FIELDS
      });

      // Action
      await patch({ caCert: "" });

      // Assert
      expect(await linkedConfig()).toMatchObject({ encryptedCaCertificate: null });
    });

    test("should refuse a private discovery URL before anything is copied", async () => {
      // Setup
      const { patch, linkedConfig } = await buildWithLinkedTemplate({
        authMethod: AuthTemplateMethod.Oidc,
        fields: OIDC_FIELDS
      });
      const before = await linkedConfig();

      // Action
      const result = patch({ oidcDiscoveryUrl: PRIVATE_HOST });

      // Assert
      await expect(result).rejects.toThrow("Local IPs not allowed as URL");
      expect(await linkedConfig()).toEqual(before);
    });

    test("should refuse even an unrelated edit while a private discovery URL is stored", async () => {
      // Setup
      const { patch } = await buildWithLinkedTemplate({
        authMethod: AuthTemplateMethod.Oidc,
        fields: { ...OIDC_FIELDS, oidcDiscoveryUrl: PRIVATE_HOST }
      });

      // Action
      const result = patch({ boundAudiences: "aud" });

      // Assert
      await expect(result).rejects.toThrow("Local IPs not allowed as URL");
    });

    test("should refuse a discovery host that does not resolve as a rule violation naming the field", async () => {
      // Setup
      const { patch, urlGuard, linkedConfig } = await buildWithLinkedTemplate({
        authMethod: AuthTemplateMethod.Oidc,
        fields: OIDC_FIELDS
      });
      urlGuard.unresolvableHosts.add("idp.invalid");
      const before = await linkedConfig();

      // Action
      const result = patch({ oidcDiscoveryUrl: "https://idp.invalid" });

      // Assert
      await expect(result).rejects.toThrow("Could not resolve the host of the OIDC discovery URL");
      expect(await linkedConfig()).toEqual(before);
    });

    test("should answer the copied identities as an OIDC propagation", async () => {
      // Setup
      const { patch, template, linked } = await buildWithLinkedTemplate({
        authMethod: AuthTemplateMethod.Oidc,
        fields: OIDC_FIELDS
      });

      // Action
      const { propagation } = await patch({ boundIssuer: "https://other-issuer.example.com" });

      // Assert
      expect(propagation).toEqual({
        authMethod: AuthTemplateMethod.Oidc,
        templateId: template.id,
        templateName: "auth-template",
        identities: [{ identityId: linked.identityId, identityName: "identity" }]
      });
    });
  });

  describe("patch keys", () => {
    test("should refuse a field of another auth method before anything is written", async () => {
      // Setup
      const { patch, template, storedFieldsOf, linkedConfig } = await buildWithLinkedTemplate({
        authMethod: AuthTemplateMethod.Oidc,
        fields: OIDC_FIELDS
      });
      const before = await linkedConfig();

      // Action
      const result = patch({ bindDN: "cn=admin,dc=example,dc=com" });

      // Assert
      await expect(result).rejects.toMatchObject({
        name: "RuleViolationError",
        message: "Template fields [bindDN] are not valid for a 'oidc' auth template"
      });
      expect(await storedFieldsOf(template.id)).toEqual(OIDC_FIELDS);
      expect(await linkedConfig()).toEqual(before);
    });

    test("should refuse the whole patch when a valid field rides along with a foreign one", async () => {
      // Setup
      const { patch, template, storedFieldsOf } = await buildWithLinkedTemplate({
        authMethod: AuthTemplateMethod.Oidc,
        fields: OIDC_FIELDS
      });

      // Action
      const result = patch({ boundIssuer: "https://other-issuer.example.com", bindDN: "cn=admin,dc=example,dc=com" });

      // Assert
      await expect(result).rejects.toThrow("Template fields [bindDN] are not valid for a 'oidc' auth template");
      expect(await storedFieldsOf(template.id)).toEqual(OIDC_FIELDS);
    });

    test("should name every foreign field and the template's own method", async () => {
      // Setup
      const { patch } = await buildWithLinkedTemplate({ authMethod: AuthTemplateMethod.Ldap, fields: LDAP_FIELDS });

      // Action
      const result = patch({
        oidcDiscoveryUrl: "https://idp.example.com",
        tokenReviewMode: KubernetesTokenReviewMode.Api
      });

      // Assert
      await expect(result).rejects.toThrow(
        "Template fields [oidcDiscoveryUrl, tokenReviewMode] are not valid for a 'ldap' auth template"
      );
    });
  });

  describe("linked identity authorization", () => {
    test("should refuse a field patch when the editor cannot edit auth on a linked org identity", async () => {
      // Setup
      const { patch, template, storedFieldsOf, linkedConfig } = await buildWithLinkedTemplate({
        authMethod: AuthTemplateMethod.Ldap,
        fields: LDAP_FIELDS,
        orgRules: TEMPLATE_EDITOR_RULES
      });
      const before = await linkedConfig();

      // Action
      const result = patch({ url: "ldap://8.8.4.4", bindPass: "attacker" });

      // Assert
      await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
      expect(await storedFieldsOf(template.id)).toEqual(LDAP_FIELDS);
      expect(await linkedConfig()).toEqual(before);
    });

    test("should copy the patch when the editor can also edit auth on the linked org identities", async () => {
      // Setup
      const { patch, linkedConfig } = await buildWithLinkedTemplate({
        authMethod: AuthTemplateMethod.Ldap,
        fields: LDAP_FIELDS,
        orgRules: [...TEMPLATE_EDITOR_RULES, ORG_IDENTITY_EDIT_AUTH_RULE]
      });

      // Action
      await patch({ searchBase: "dc=other" });

      // Assert
      expect(await linkedConfig()).toMatchObject({ searchBase: "dc=other" });
    });

    test("should check a project identity against the project's edit-auth, not the org's", async () => {
      // Setup
      const { patch, folderGrantPermissions, linkedConfig } = await buildWithLinkedTemplate({
        authMethod: AuthTemplateMethod.Ldap,
        fields: LDAP_FIELDS,
        orgRules: [...TEMPLATE_EDITOR_RULES, ORG_IDENTITY_EDIT_AUTH_RULE],
        projectRules: [],
        projectId: PROJECT_ID
      });
      const before = await linkedConfig();

      // Action
      const result = patch({ searchBase: "dc=other" });

      // Assert
      await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
      expect(folderGrantPermissions.getProjectPermissionWithFolderGrants).toHaveBeenCalledWith(
        expect.objectContaining({ projectId: PROJECT_ID })
      );
      expect(await linkedConfig()).toEqual(before);
    });

    test("should honor a project edit-auth grant scoped to the linked identity", async () => {
      // Setup
      const built = buildAuthTemplateService({ orgRules: TEMPLATE_EDITOR_RULES });
      const template = await built.seedTemplate({ authMethod: AuthTemplateMethod.Ldap, fields: LDAP_FIELDS });
      const linked = await built.linkIdentity({
        orgId: ORG_ID,
        templateId: template.id,
        authMethod: AuthTemplateMethod.Ldap,
        projectId: PROJECT_ID
      });
      const scopedGrant = buildAuthTemplateService({
        projectRules: [
          {
            action: ProjectPermissionIdentityActions.EditAuth,
            subject: ProjectPermissionSub.Identity,
            conditions: { identityId: linked.identityId }
          }
        ] as TRules
      }).folderGrantPermissions.getProjectPermissionWithFolderGrants;
      built.folderGrantPermissions.getProjectPermissionWithFolderGrants.mockImplementation(scopedGrant);

      // Action
      await built.service.updateTemplate({
        actor: buildActor(),
        templateId: template.id,
        templateFields: { searchBase: "dc=other" }
      });

      // Assert
      expect((await built.ldapAuthStore.findByIdentityId(linked.identityId))?.toJSON()).toMatchObject({
        searchBase: "dc=other"
      });
    });

    test("should let a rename through without edit-auth, since nothing is copied", async () => {
      // Setup
      const { service, template, linkedConfig } = await buildWithLinkedTemplate({
        authMethod: AuthTemplateMethod.Ldap,
        fields: LDAP_FIELDS,
        orgRules: TEMPLATE_EDITOR_RULES
      });
      const before = await linkedConfig();

      // Action
      const { template: renamed, propagation } = await service.updateTemplate({
        actor: buildActor(),
        templateId: template.id,
        name: "renamed"
      });

      // Assert
      expect(renamed.name).toBe("renamed");
      expect(propagation.identities).toEqual([]);
      expect(await linkedConfig()).toEqual(before);
    });

    test("should refuse a field patch when a linked identity is a server admin and the editor is not", async () => {
      // Setup
      const { patch, linked, makeServerAdmins, linkedConfig } = await buildWithLinkedTemplate({
        authMethod: AuthTemplateMethod.Ldap,
        fields: LDAP_FIELDS
      });
      makeServerAdmins([linked.identityId]);
      const before = await linkedConfig();

      // Action
      const result = patch({ searchBase: "dc=other" });

      // Assert
      await expect(result).rejects.toMatchObject({
        name: "PermissionDeniedError",
        message:
          "Auth template 'auth-template' is linked to server admin identity 'identity'. Ask a server admin to update it, or unlink the identity from the template first."
      });
      expect(await linkedConfig()).toEqual(before);
    });

    test("should copy the patch into a linked server admin identity when the editor is a server admin", async () => {
      // Setup
      const { patch, linked, makeServerAdmins, linkedConfig } = await buildWithLinkedTemplate({
        authMethod: AuthTemplateMethod.Ldap,
        fields: LDAP_FIELDS
      });
      makeServerAdmins([linked.identityId]);

      // Action
      await patch({ searchBase: "dc=other" }, buildActor({ principal: userPrincipal({ isSuperAdmin: true }) }));

      // Assert
      expect(await linkedConfig()).toMatchObject({ searchBase: "dc=other" });
    });
  });

  describe("LDAP URL", () => {
    test("should refuse a private LDAP URL before anything is copied", async () => {
      // Setup
      const { patch, linkedConfig } = await buildWithLinkedTemplate({
        authMethod: AuthTemplateMethod.Ldap,
        fields: LDAP_FIELDS
      });
      const before = await linkedConfig();

      // Action
      const result = patch({ url: "ldap://10.0.0.1", bindPass: "pw" });

      // Assert
      await expect(result).rejects.toThrow("Local IPs not allowed as URL");
      expect(await linkedConfig()).toEqual(before);
    });

    test("should not re-check a stored URL the patch leaves alone, since LDAP copies only patched keys", async () => {
      // Setup
      const { patch, linkedConfig, urlGuard } = await buildWithLinkedTemplate({
        authMethod: AuthTemplateMethod.Ldap,
        fields: { ...LDAP_FIELDS, url: "ldap://10.0.0.1" }
      });
      const before = await linkedConfig();

      // Action
      await patch({ searchBase: "dc=other" });

      // Assert
      expect(await linkedConfig()).toMatchObject({ searchBase: "dc=other", url: before.url });
      expect(urlGuard.checks).toEqual([]);
    });

    test("should refuse a URL that does not parse as a rule violation", async () => {
      // Setup
      const { patch } = await buildWithLinkedTemplate({ authMethod: AuthTemplateMethod.Ldap, fields: LDAP_FIELDS });

      // Action
      const result = patch({ url: "not a url", bindPass: "pw" });

      // Assert
      await expect(result).rejects.toBeInstanceOf(RuleViolationError);
    });

    test("should refuse a URL change without the bind password", async () => {
      // Setup
      const { patch } = await buildWithLinkedTemplate({ authMethod: AuthTemplateMethod.Ldap, fields: LDAP_FIELDS });

      // Action
      const result = patch({ url: "ldap://8.8.4.4" });

      // Assert
      await expect(result).rejects.toThrow(
        "Changing an LDAP auth template's URL requires supplying bindPass. The stored bind password cannot be read back, and the new URL is applied to every identity linked to this template."
      );
    });

    test("should encrypt the patched credentials into the linked configs", async () => {
      // Setup
      const { patch, linkedConfig, decrypt } = await buildWithLinkedTemplate({
        authMethod: AuthTemplateMethod.Ldap,
        fields: LDAP_FIELDS
      });

      // Action
      await patch({ url: "ldap://8.8.4.4", bindPass: "rotated", ldapCaCertificate: "" });

      // Assert
      const config = await linkedConfig();
      expect(config.url).toBe("ldap://8.8.4.4");
      expect(await decrypt(config.encryptedBindPass as Buffer)).toBe("rotated");
      expect(await decrypt(config.encryptedLdapCaCertificate as Buffer)).toBe("");
    });
  });

  describe("serialization", () => {
    test("should build the checked set from the primary", async () => {
      // Setup
      const { patch, authTemplateStore, template } = await buildWithLinkedTemplate({
        authMethod: AuthTemplateMethod.Ldap,
        fields: LDAP_FIELDS
      });
      const findUsages = vi.spyOn(authTemplateStore, "findUsages");

      // Action
      await patch({ searchBase: "dc=other" });

      // Assert
      expect(findUsages).toHaveBeenNthCalledWith(
        1,
        { templateId: template.id, authMethod: AuthTemplateMethod.Ldap },
        { readFrom: ReadFrom.Primary }
      );
    });

    test("should lock the template and re-read its usages in the transaction before writing", async () => {
      // Setup
      const { patch, authTemplateStore, ldapAuthStore } = await buildWithLinkedTemplate({
        authMethod: AuthTemplateMethod.Ldap,
        fields: LDAP_FIELDS
      });
      const order: string[] = [];
      const findUsages = authTemplateStore.findUsages.bind(authTemplateStore);
      vi.spyOn(authTemplateStore, "findUsages").mockImplementation(
        async (input: { templateId: string; authMethod: string }, options?: TReadOptions) => {
          order.push(options?.readFrom === ReadFrom.Primary ? "read:primary" : "read:tx");
          return findUsages(input);
        }
      );
      const lock = authTemplateStore.findByIdForUpdate.bind(authTemplateStore);
      vi.spyOn(authTemplateStore, "findByIdForUpdate").mockImplementation(async (id) => {
        order.push("lock");
        return lock(id);
      });
      const apply = ldapAuthStore.applyTemplateFields.bind(ldapAuthStore);
      vi.spyOn(ldapAuthStore, "applyTemplateFields").mockImplementation(async (link, fields) => {
        order.push("write");
        return apply(link, fields);
      });

      // Action
      await patch({ searchBase: "dc=other" });

      // Assert
      expect(order).toEqual(["read:primary", "lock", "read:tx", "write"]);
    });

    test("should refuse the edit when an identity was linked after the permission check", async () => {
      // Setup
      const { patch, template, authTemplateStore, linkIdentity, storedFieldsOf, linkedConfig } =
        await buildWithLinkedTemplate({ authMethod: AuthTemplateMethod.Ldap, fields: LDAP_FIELDS });
      const before = await linkedConfig();
      const lock = authTemplateStore.findByIdForUpdate.bind(authTemplateStore);
      vi.spyOn(authTemplateStore, "findByIdForUpdate").mockImplementationOnce(async (id) => {
        await linkIdentity({ orgId: ORG_ID, templateId: template.id, authMethod: AuthTemplateMethod.Ldap });
        return lock(id);
      });

      // Action
      const result = patch({ searchBase: "dc=other" });

      // Assert
      await expect(result).rejects.toBeInstanceOf(StateConflictError);
      await expect(result).rejects.toThrow(
        "1 identity was linked to auth template 'auth-template' while it was being edited. Retry the update."
      );
      expect(await storedFieldsOf(template.id)).toEqual(LDAP_FIELDS);
      expect(await linkedConfig()).toEqual(before);
    });

    test("should treat an identity unlinked mid-edit as a shrink, not a conflict", async () => {
      // Setup
      const { patch, template, authTemplateStore, ldapAuthStore, linkIdentity, linked, linkedConfig } =
        await buildWithLinkedTemplate({ authMethod: AuthTemplateMethod.Ldap, fields: LDAP_FIELDS });
      const leaving = await linkIdentity({
        orgId: ORG_ID,
        templateId: template.id,
        authMethod: AuthTemplateMethod.Ldap
      });
      const lock = authTemplateStore.findByIdForUpdate.bind(authTemplateStore);
      vi.spyOn(authTemplateStore, "findByIdForUpdate").mockImplementationOnce(async (id) => {
        await ldapAuthStore.unlinkTemplate({ templateId: template.id, identityIds: [leaving.identityId] });
        return lock(id);
      });

      // Action
      const { propagation } = await patch({ searchBase: "dc=other" });

      // Assert
      expect(propagation.identities.map(({ identityId }) => identityId)).toEqual([linked.identityId]);
      expect(await linkedConfig()).toMatchObject({ searchBase: "dc=other" });
      expect(await linkedConfig(leaving.identityId)).toMatchObject({
        templateId: null,
        searchBase: "ou=people,dc=example,dc=com"
      });
    });

    test("should fail cleanly when the template is deleted before the lock is taken", async () => {
      // Setup
      const { patch, authTemplateStore, linkedConfig } = await buildWithLinkedTemplate({
        authMethod: AuthTemplateMethod.Ldap,
        fields: LDAP_FIELDS
      });
      const before = await linkedConfig();
      vi.spyOn(authTemplateStore, "findByIdForUpdate").mockResolvedValueOnce(null);

      // Action
      const result = patch({ searchBase: "dc=other" });

      // Assert
      await expect(result).rejects.toBeInstanceOf(EntityNotFoundError);
      await expect(result).rejects.toThrow("Template not found");
      expect(await linkedConfig()).toEqual(before);
    });

    test("should not lock or read usages on a rename, since nothing is copied", async () => {
      // Setup
      const { service, template, authTemplateStore } = await buildWithLinkedTemplate({
        authMethod: AuthTemplateMethod.Ldap,
        fields: LDAP_FIELDS
      });
      const lock = vi.spyOn(authTemplateStore, "findByIdForUpdate");
      const findUsages = vi.spyOn(authTemplateStore, "findUsages");

      // Action
      await service.updateTemplate({ actor: buildActor(), templateId: template.id, name: "renamed" });

      // Assert
      expect(lock).not.toHaveBeenCalled();
      expect(findUsages).not.toHaveBeenCalled();
    });
  });
});

describe("AuthTemplateService.deleteTemplate", () => {
  test("should unlink the linked configs and keep the settings they copied", async () => {
    // Setup
    const { service, template, linked, linkedConfig, authTemplateStore } = await buildWithLinkedTemplate({
      authMethod: AuthTemplateMethod.Oidc,
      fields: OIDC_FIELDS
    });
    const { templateId, updatedAt, version, ...settings } = await linkedConfig();

    // Action
    const { propagation } = await service.deleteTemplate({ actor: buildActor(), templateId: template.id });

    // Assert
    expect(await linkedConfig()).toMatchObject({ ...settings, templateId: null });
    expect(propagation.identities).toEqual([{ identityId: linked.identityId, identityName: "identity" }]);
    expect(await authTemplateStore.findInOrg({ id: template.id, orgId: ORG_ID })).toBeNull();
  });

  test("should lock the template before unlinking", async () => {
    // Setup
    const { service, template, authTemplateStore, ldapAuthStore } = await buildWithLinkedTemplate({
      authMethod: AuthTemplateMethod.Ldap,
      fields: LDAP_FIELDS
    });
    const order: string[] = [];
    const lock = authTemplateStore.findByIdForUpdate.bind(authTemplateStore);
    vi.spyOn(authTemplateStore, "findByIdForUpdate").mockImplementation(async (id) => {
      order.push("lock");
      return lock(id);
    });
    const unlink = ldapAuthStore.unlinkTemplate.bind(ldapAuthStore);
    vi.spyOn(ldapAuthStore, "unlinkTemplate").mockImplementation(async (link) => {
      order.push("unlink");
      return unlink(link);
    });

    // Action
    await service.deleteTemplate({ actor: buildActor(), templateId: template.id });

    // Assert
    expect(order).toEqual(["lock", "unlink"]);
  });
});

describe("AuthTemplateService.unlinkTemplateUsages", () => {
  test("should unlink only the named identities", async () => {
    // Setup
    const { service, template, linked, linkIdentity, linkedConfig } = await buildWithLinkedTemplate({
      authMethod: AuthTemplateMethod.Kubernetes,
      fields: KUBERNETES_FIELDS
    });
    const staying = await linkIdentity({
      orgId: ORG_ID,
      templateId: template.id,
      authMethod: AuthTemplateMethod.Kubernetes
    });

    // Action
    const propagation = await service.unlinkTemplateUsages({
      actor: buildActor(),
      templateId: template.id,
      identityIds: [linked.identityId]
    });

    // Assert
    expect(propagation.identities).toEqual([{ identityId: linked.identityId, identityName: "identity" }]);
    expect(await linkedConfig()).toMatchObject({ templateId: null });
    expect(await linkedConfig(staying.identityId)).toMatchObject({ templateId: template.id });
  });
});

describe("AuthTemplateService.getTemplate", () => {
  test("should answer an LDAP template with its bind password as a presence flag", async () => {
    // Setup
    const { service, seedTemplate } = buildAuthTemplateService();
    const template = await seedTemplate({ authMethod: AuthTemplateMethod.Ldap, fields: LDAP_FIELDS });

    // Action
    const found = await service.getTemplate({ actor: buildActor(), templateId: template.id });

    // Assert
    expect(found.templateFields).toEqual({
      url: LDAP_FIELDS.url,
      bindDN: LDAP_FIELDS.bindDN,
      searchBase: LDAP_FIELDS.searchBase,
      hasBindPass: true
    });
  });

  test("should answer a template of another org as not found", async () => {
    // Setup
    const { service } = buildAuthTemplateService();

    // Action
    const result = service.getTemplate({ actor: buildActor(), templateId: "00000000-0000-4000-8000-000000000000" });

    // Assert
    await expect(result).rejects.toMatchObject({ name: "EntityNotFoundError", message: "Template not found" });
  });
});

describe("AuthTemplateService.resolveForLink", () => {
  const resolve = async ({
    hasTemplatesPlan,
    isAlreadyLinked
  }: {
    hasTemplatesPlan: boolean;
    isAlreadyLinked?: boolean;
  }) => {
    const built = buildAuthTemplateService({ plan: { machineIdentityAuthTemplates: hasTemplatesPlan } });
    const template = await built.seedTemplate({
      authMethod: AuthTemplateMethod.Ldap,
      name: "corp-ldap",
      fields: { url: "ldaps://ldap.example.com" }
    });
    const result = built.service.resolveForLink({
      actor: buildActor(),
      orgId: ORG_ID,
      templateId: template.id,
      authMethod: AuthTemplateMethod.Ldap,
      notFoundLabel: "LDAP",
      isAlreadyLinked
    });
    return { ...built, template, result };
  };

  test("should refuse a new link when the plan has no auth templates", async () => {
    // Setup
    const { result, orgPermissionService } = await resolve({ hasTemplatesPlan: false });

    // Action
    const error = await result.catch((err: unknown) => err);

    // Assert
    expect(error).toMatchObject({
      name: "RuleViolationError",
      message:
        "Failed to use identity auth template due to plan restriction. Upgrade plan to access machine identity auth templates."
    });
    expect(orgPermissionService.getOrgPermission).not.toHaveBeenCalled();
  });

  test("should resolve the template a config already links without the plan, still checking the permission", async () => {
    // Setup
    const { result, template, orgPermissionService } = await resolve({
      hasTemplatesPlan: false,
      isAlreadyLinked: true
    });

    // Action
    const resolved = await result;

    // Assert
    expect(resolved).toMatchObject({ id: template.id, name: "corp-ldap", fields: { url: "ldaps://ldap.example.com" } });
    expect(orgPermissionService.getOrgPermission).toHaveBeenCalledTimes(1);
  });

  test("should answer a template of another method as not found under the caller's label", async () => {
    // Setup
    const built = buildAuthTemplateService();
    const template = await built.seedTemplate({ authMethod: AuthTemplateMethod.Oidc, fields: OIDC_FIELDS });

    // Action
    const result = built.service.resolveForLink({
      actor: buildActor(),
      orgId: ORG_ID,
      templateId: template.id,
      authMethod: AuthTemplateMethod.Ldap,
      notFoundLabel: "LDAP"
    });

    // Assert
    await expect(result).rejects.toMatchObject({
      name: "EntityNotFoundError",
      message: `LDAP auth template with ID '${template.id}' not found`
    });
  });
});
