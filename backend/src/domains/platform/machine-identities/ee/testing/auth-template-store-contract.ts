import { AuthTemplate } from "../models/auth-template";
import { TAuthTemplateStore } from "../services/dependencies";

export type TAuthTemplateStoreFixture = {
  store: TAuthTemplateStore;
  // A template row needs an org to point at.
  newOrgId: () => Promise<string>;
  // A new identity in the org whose config of the method links the template.
  linkIdentity: (input: { orgId: string; templateId: string; authMethod: string }) => Promise<{
    identityId: string;
    identityName: string;
  }>;
};

const newTemplate = (orgId: string, name: string, authMethod = "ldap") =>
  AuthTemplate.create({
    orgId,
    name,
    authMethod,
    encryptedFields: Buffer.from(`fields-of-${name}`),
    gatewayV2Id: null,
    gatewayPoolId: null
  });

const withoutDates = (template: AuthTemplate | null) => {
  if (!template) return template;
  const { createdAt, updatedAt, ...rest } = template.toJSON();
  return rest;
};

export const describeAuthTemplateStoreContract = (name: string, setup: () => Promise<TAuthTemplateStoreFixture>) => {
  describe(`${name}`, () => {
    test("should insert a template and find it in its org only", async () => {
      // Setup
      const { store, newOrgId } = await setup();
      const [orgId, otherOrgId] = [await newOrgId(), await newOrgId()];
      const template = newTemplate(orgId, "corp-ldap");

      // Action
      const inserted = await store.insert(template);
      const found = await store.findInOrg({ id: template.id, orgId });
      const elsewhere = await store.findInOrg({ id: template.id, orgId: otherOrgId });
      const malformed = await store.findInOrg({ id: "not-a-uuid", orgId });

      // Assert
      expect(withoutDates(inserted)).toEqual(withoutDates(template));
      expect(found?.toJSON()).toEqual(inserted.toJSON());
      expect(elsewhere).toBeNull();
      expect(malformed).toBeNull();
    });

    test("should write only the columns a change sets", async () => {
      // Setup
      const { store, newOrgId } = await setup();
      const template = await store.insert(newTemplate(await newOrgId(), "corp-ldap"));

      // Action
      const renamed = await store.update(template.id, { name: "renamed" });
      const refilled = await store.update(template.id, { encryptedFields: Buffer.from("new-fields") });

      // Assert
      expect(renamed?.toJSON()).toMatchObject({ name: "renamed", templateFields: Buffer.from("fields-of-corp-ldap") });
      expect(refilled?.toJSON()).toMatchObject({ name: "renamed", templateFields: Buffer.from("new-fields") });
    });

    test("should write the gateway columns a change sets", async () => {
      // Setup
      const { store, newOrgId } = await setup();
      const template = await store.insert(newTemplate(await newOrgId(), "corp-k8s", "kubernetes"));

      // Action
      const updated = await store.update(template.id, {
        gatewayColumns: { gatewayId: null, gatewayV2Id: null, gatewayPoolId: null }
      });

      // Assert
      expect(updated?.gatewayColumns).toEqual({ gatewayId: null, gatewayV2Id: null, gatewayPoolId: null });
    });

    test("should answer the row unchanged for an empty change, and null for a missing template", async () => {
      // Setup
      const { store, newOrgId } = await setup();
      const template = await store.insert(newTemplate(await newOrgId(), "corp-ldap"));

      // Action
      const unchanged = await store.update(template.id, {});
      const missing = await store.update("00000000-0000-4000-8000-000000000000", { name: "renamed" });

      // Assert
      expect(unchanged?.toJSON()).toEqual(template.toJSON());
      expect(missing).toBeNull();
    });

    test("should delete a template and answer it once", async () => {
      // Setup
      const { store, newOrgId } = await setup();
      const orgId = await newOrgId();
      const template = await store.insert(newTemplate(orgId, "corp-ldap"));

      // Action
      const deleted = await store.deleteById(template.id);
      const again = await store.deleteById(template.id);

      // Assert
      expect(deleted?.toJSON()).toEqual(template.toJSON());
      expect(again).toBeNull();
      expect(await store.findInOrg({ id: template.id, orgId })).toBeNull();
    });

    test("should find a template for update, null once it is gone", async () => {
      // Setup
      const { store, newOrgId } = await setup();
      const template = await store.insert(newTemplate(await newOrgId(), "corp-ldap"));

      // Action
      const found = await store.findByIdForUpdate(template.id);
      await store.deleteById(template.id);
      const gone = await store.findByIdForUpdate(template.id);

      // Assert
      expect(found?.id).toBe(template.id);
      expect(gone).toBeNull();
    });

    test("should page an org's templates newest first, counting every match", async () => {
      // Setup
      const { store, newOrgId } = await setup();
      const [orgId, otherOrgId] = [await newOrgId(), await newOrgId()];
      const first = await store.insert(newTemplate(orgId, "Corp-LDAP"));
      const second = await store.insert(newTemplate(orgId, "corp-k8s", "kubernetes"));
      const third = await store.insert(newTemplate(orgId, "staging-oidc", "oidc"));
      await store.insert(newTemplate(otherOrgId, "corp-elsewhere"));

      // Action
      const all = await store.listByOrg(orgId, {});
      const searched = await store.listByOrg(orgId, { search: "CORP" });
      const paged = await store.listByOrg(orgId, { limit: 1, offset: 1 });

      // Assert
      expect(all.templates.map(({ id }) => id)).toEqual([third.id, second.id, first.id]);
      expect(all.totalCount).toBe(3);
      expect(searched.templates.map(({ id }) => id)).toEqual([second.id, first.id]);
      expect(searched.totalCount).toBe(2);
      expect(paged.templates.map(({ id }) => id)).toEqual([second.id]);
      expect(paged.totalCount).toBe(3);
    });

    test("should list an org's templates of one method, newest first", async () => {
      // Setup
      const { store, newOrgId } = await setup();
      const [orgId, otherOrgId] = [await newOrgId(), await newOrgId()];
      const first = await store.insert(newTemplate(orgId, "ldap-a"));
      await store.insert(newTemplate(orgId, "k8s", "kubernetes"));
      const second = await store.insert(newTemplate(orgId, "ldap-b"));
      await store.insert(newTemplate(otherOrgId, "ldap-elsewhere"));

      // Action
      const found = await store.listByAuthMethod({ orgId, authMethod: "ldap" });

      // Assert
      expect(found.map(({ id }) => id)).toEqual([second.id, first.id]);
    });

    test("should list the identities whose config links the template", async () => {
      // Setup
      const { store, newOrgId, linkIdentity } = await setup();
      const orgId = await newOrgId();
      const template = await store.insert(newTemplate(orgId, "corp-ldap"));
      const other = await store.insert(newTemplate(orgId, "other-ldap"));
      const linked = await linkIdentity({ orgId, templateId: template.id, authMethod: "ldap" });
      await linkIdentity({ orgId, templateId: other.id, authMethod: "ldap" });

      // Action
      const usages = await store.findUsages({ templateId: template.id, authMethod: "ldap" });

      // Assert
      expect(usages).toEqual([{ ...linked, identityProjectId: null }]);
    });

    test("should refuse the usages of a method templates do not support", async () => {
      // Setup
      const { store, newOrgId } = await setup();
      const template = await store.insert(newTemplate(await newOrgId(), "corp-ldap"));

      // Action
      const result = store.findUsages({ templateId: template.id, authMethod: "aws" });

      // Assert
      await expect(result).rejects.toMatchObject({
        name: "RuleViolationError",
        message: "Templates with auth method 'aws' are not supported"
      });
    });

    test("should count the templates of the org", async () => {
      // Setup
      const { store, newOrgId } = await setup();
      const [orgId, otherOrgId] = [await newOrgId(), await newOrgId()];
      await store.insert(newTemplate(orgId, "first"));
      await store.insert(newTemplate(orgId, "second"));
      await store.insert(newTemplate(otherOrgId, "other"));

      // Action
      const count = await store.countInOrgTree(orgId);

      // Assert
      expect(count).toBe(2);
    });
  });
};
