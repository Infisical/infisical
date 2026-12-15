import { randomUUID } from "node:crypto";

import { describe, expect, test } from "vitest";

import { AccessScope, OrgMembershipRole, ProjectMembershipRole, ProjectType } from "@app/db/schemas";
import { ReadFrom, TReadOptions } from "@app/domains/lib/data-access";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { InMemoryTransactionRunner } from "@app/domains/lib/transactions/testing/in-memory-transaction-runner";
import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { buildOrganizations } from "@app/domains/platform/organizations/ce/testing/build-organizations";

import { ProjectTemplate } from "../../models/project-template";
import { InMemoryProjectTemplateLinkStore } from "../../testing/in-memory-project-template-link-store";
import { InMemoryProjectTemplateStore } from "../../testing/in-memory-project-template-store";
import { InMemoryProjectTemplateV2Store } from "../../testing/in-memory-project-template-v2-store";
import { TProjectManagementEeStores } from "../dependencies";
import { ProjectTemplateService, TCreateProjectTemplateInput } from "./service";

// A replica that still serves a template as it was before a write, until the read asks for the primary.
class LaggingReplicaProjectTemplateStore extends InMemoryProjectTemplateStore {
  private readonly stale = new Map<string, ProjectTemplate>();

  async freeze(id: string): Promise<void> {
    const template = await super.findById(id);
    if (template) this.stale.set(id, template);
  }

  async findById(id: string, options?: TReadOptions) {
    const stale = this.stale.get(id);
    if (stale && options?.readFrom !== ReadFrom.Primary) {
      return ProjectTemplate.restore(structuredClone(stale.toJSON()));
    }
    return super.findById(id);
  }
}

const LEGACY_NAME = "legacy​bot";

const readSecrets = [{ subject: "secrets", action: ["read"] }];

const arrange = async ({
  role = OrgMembershipRole.Admin,
  projectTemplates = true,
  environmentLimit = null as number | null,
  isCloud = false,
  templatesPerOrgLimit = null as number | null,
  store = new InMemoryProjectTemplateStore()
} = {}) => {
  const accessControl = buildAccessControl();
  const licenseService = new FakeLicenseService();
  const { organizationStore, orgPermissionService } = buildOrganizations({ ...accessControl, licenseService });
  const org = actorOrg();
  organizationStore.add(org);
  licenseService.setPlan(org.id, {
    projectTemplates,
    environmentLimit,
    secretsProjectTemplatesPerOrgLimit: templatesPerOrgLimit
  });
  const userId = randomUUID();
  await accessControl.seed.membership({
    scope: AccessScope.Organization,
    orgId: org.id,
    actor: { userId },
    roles: [{ role }]
  });
  const runner = new InMemoryTransactionRunner<TProjectManagementEeStores>(
    {
      snapshot: () => store.snapshot(),
      restore: (snapshot) => store.restoreSnapshot(snapshot as ReturnType<InMemoryProjectTemplateStore["snapshot"]>)
    },
    (locks) => ({
      projectTemplateStore: store,
      projectTemplateV2Store: new InMemoryProjectTemplateV2Store(),
      projectTemplateLinkStore: new InMemoryProjectTemplateLinkStore(),
      locks
    })
  );
  const service = new ProjectTemplateService(orgPermissionService, licenseService, store, runner, isCloud);
  const actor = actorContext({ principal: userPrincipal({ id: userId }), org });

  const ada = { membershipId: randomUUID(), username: "ada@example.com" };
  store.addOrgUser(org.id, ada);
  const devs = { id: randomUUID(), slug: "devs" };
  store.addOrgGroup(org.id, devs);
  const bot = { id: randomUUID(), name: "ci-bot" };
  store.addOrgIdentity(org.id, bot);

  const template = (overrides: Partial<TCreateProjectTemplateInput> = {}): TCreateProjectTemplateInput => ({
    name: "standard",
    type: ProjectType.SecretManager,
    roles: [{ name: "Reader", slug: "reader", permissions: readSecrets }],
    ...overrides
  });

  return { service, store, actor, org, ada, devs, bot, template, licenseService };
};

describe("ProjectTemplateService.createTemplate", () => {
  test("should store a template with its members and give Secrets Management templates the default environments", async () => {
    // Setup
    const { service, actor, ada, devs, bot, template } = await arrange();

    // Action
    const created = await service.createTemplate({
      actor,
      template: template({
        users: [{ username: "ADA@example.com", roles: ["reader"] }],
        groups: [{ groupSlug: "devs", roles: [ProjectMembershipRole.Viewer] }],
        identities: [{ identityId: bot.id, roles: [ProjectMembershipRole.Member] }]
      })
    });

    // Assert
    expect(created.environments?.map((env) => env.slug)).toEqual(["dev", "staging", "prod"]);
    expect(created.users).toEqual([{ username: ada.username, roles: ["reader"] }]);
    expect(created.groups).toEqual([{ groupSlug: devs.slug, roles: [ProjectMembershipRole.Viewer] }]);
    expect(created.identities).toEqual([{ identityId: bot.id, identityName: "ci-bot", roles: ["member"] }]);
    expect(created.roles.map((role) => role.slug)).toContain("reader");
    expect(created.roles.map((role) => role.slug)).toContain(ProjectMembershipRole.Admin);
  });

  test("should refuse without project templates on the plan, before checking permission", async () => {
    // Setup
    const { service, actor, template, store } = await arrange({
      role: OrgMembershipRole.NoAccess,
      projectTemplates: false
    });

    // Action
    const result = service.createTemplate({ actor, template: template() });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({
        message: "Failed to create project template due to plan restriction. Upgrade plan to access project templates."
      })
    );
    expect(store.rows.size).toBe(0);
  });

  test("should refuse a member without the create permission", async () => {
    // Setup
    const { service, actor, template, store } = await arrange({ role: OrgMembershipRole.NoAccess });

    // Action
    const result = service.createTemplate({ actor, template: template() });

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
    expect(store.rows.size).toBe(0);
  });

  test.each([
    [ProjectType.CertificateManager, "Certificate Manager project templates are not supported"],
    [ProjectType.AgentVault, "Agent Vault project templates are not supported"]
  ])("should refuse a %s template", async (type, message) => {
    // Setup
    const { service, actor, template } = await arrange();

    // Action
    const result = service.createTemplate({ actor, template: template({ type }) });

    // Assert
    await expect(result).rejects.toThrow(new RuleViolationError({ message }));
  });

  test("should refuse environments on a template that isn't Secrets Management", async () => {
    // Setup
    const { service, actor, template } = await arrange();

    // Action
    const result = service.createTemplate({
      actor,
      template: template({ type: ProjectType.KMS, environments: [{ name: "Dev", slug: "dev", position: 1 }] })
    });

    // Assert
    await expect(result).rejects.toThrow("Cannot configure environments for non-SecretManager project templates");
  });

  test("should refuse more environments than the plan allows", async () => {
    // Setup
    const { service, actor, template } = await arrange({ environmentLimit: 1 });

    // Action
    const result = service.createTemplate({
      actor,
      template: template({
        environments: [
          { name: "Dev", slug: "dev", position: 1 },
          { name: "Prod", slug: "prod", position: 2 }
        ]
      })
    });

    // Assert
    await expect(result).rejects.toThrow(
      "Failed to create project template due to environment count exceeding your current limit of 1. Contact Infisical to increase limit."
    );
  });

  test("should refuse a Secrets Management template past the org tree's cap on Infisical Cloud, counting sub-orgs", async () => {
    // Setup
    const { service, store, actor, org, template } = await arrange({ isCloud: true, templatesPerOrgLimit: 1 });
    const subOrgId = randomUUID();
    store.placeOrg(subOrgId, org.id);
    await service.createTemplate({ actor, template: template({ name: "first" }) });

    // Action
    const result = service.createTemplate({ actor, template: template({ name: "second" }) });

    // Assert
    await expect(result).rejects.toThrow(
      "Your organization and its sub-organizations already have the maximum of 1 Secrets Management project templates. Delete templates you no longer use before creating another."
    );
    expect(await store.countByTypeInOrgTree({ rootOrgId: org.id, type: ProjectType.SecretManager })).toBe(1);
  });

  test("should not cap templates on self-hosted, nor templates that aren't Secrets Management", async () => {
    // Setup
    const selfHosted = await arrange({ templatesPerOrgLimit: 1 });
    await selfHosted.service.createTemplate({ actor: selfHosted.actor, template: selfHosted.template({ name: "a" }) });
    const cloud = await arrange({ isCloud: true, templatesPerOrgLimit: 0 });

    // Action
    const second = selfHosted.service.createTemplate({
      actor: selfHosted.actor,
      template: selfHosted.template({ name: "b" })
    });
    const kms = cloud.service.createTemplate({
      actor: cloud.actor,
      template: cloud.template({ name: "kms", type: ProjectType.KMS, roles: [] })
    });

    // Assert
    await expect(second).resolves.toBeDefined();
    await expect(kms).resolves.toBeDefined();
  });

  test("should refuse a second template with the same name in the org", async () => {
    // Setup
    const { service, actor, template } = await arrange();
    await service.createTemplate({ actor, template: template() });

    // Action
    const result = service.createTemplate({ actor, template: template() });

    // Assert
    await expect(result).rejects.toThrow('A project template with the name "standard" already exists.');
  });

  test("should refuse a user, group or identity from outside the org, naming them", async () => {
    // Setup
    const { service, actor, template, store } = await arrange();

    // Action
    const user = service.createTemplate({
      actor,
      template: template({ users: [{ username: "eve", roles: ["reader"] }] })
    });
    const group = service.createTemplate({
      actor,
      template: template({ groups: [{ groupSlug: "ops", roles: ["reader"] }] })
    });
    const identityId = randomUUID();
    const identity = service.createTemplate({
      actor,
      template: template({ identities: [{ identityId, roles: ["reader"] }] })
    });

    // Assert
    await expect(user).rejects.toThrow("The following users are not members of this organization: eve");
    await expect(group).rejects.toThrow("The following groups do not exist in this organization: ops");
    await expect(identity).rejects.toThrow(`The following identities do not exist in this organization: ${identityId}`);
    expect(store.rows.size).toBe(0);
  });

  test("should refuse a member given a role the template doesn't offer", async () => {
    // Setup
    const { service, actor, template, ada } = await arrange();

    // Action
    const result = service.createTemplate({
      actor,
      template: template({ users: [{ username: ada.username, roles: ["writer"] }] })
    });

    // Assert
    await expect(result).rejects.toThrow(
      `User "${ada.username}" references invalid role slug "writer". Role must be a predefined role or defined in the template roles.`
    );
  });

  test("should refuse a role rule that templates anything but the identity's attributes", async () => {
    // Setup
    const { service, actor, template } = await arrange();

    // Action
    const result = service.createTemplate({
      actor,
      template: template({
        roles: [
          {
            name: "Sneaky",
            slug: "sneaky",
            permissions: [{ subject: "secrets", action: ["read"], conditions: { environment: "{{user.email}}" } }]
          }
        ]
      })
    });

    // Assert
    await expect(result).rejects.toThrow("Template sanitization failed: Project Template Role");
  });

  test("should refuse a project-managed identity name with an invisible character", async () => {
    // Setup
    const { service, actor, template } = await arrange();

    // Action
    const result = service.createTemplate({
      actor,
      template: template({ projectManagedIdentities: [{ name: "bad​bot", roles: [] }] })
    });

    // Assert
    await expect(result).rejects.toThrow(/zero-width/);
  });

  test("should refuse a project-managed identity name longer than the identity column", async () => {
    // Setup
    const { service, actor, template } = await arrange();

    // Action
    const result = service.createTemplate({
      actor,
      template: template({ projectManagedIdentities: [{ name: "a".repeat(256), roles: [] }] })
    });

    // Assert
    await expect(result).rejects.toThrow(/too long/);
  });

  test("should store nothing when writing the members fails", async () => {
    // Setup
    const { service, actor, template, store, ada } = await arrange();
    store.replaceMembers = async () => {
      throw new Error("write failed");
    };

    // Action
    const result = service.createTemplate({
      actor,
      template: template({ users: [{ username: ada.username, roles: ["reader"] }] })
    });

    // Assert
    await expect(result).rejects.toThrow("write failed");
    expect(store.rows.size).toBe(0);
  });
});

describe("ProjectTemplateService.updateTemplate", () => {
  const seedTemplate = async (ctx: Awaited<ReturnType<typeof arrange>>) =>
    ctx.service.createTemplate({
      actor: ctx.actor,
      template: ctx.template({
        users: [{ username: ctx.ada.username, roles: ["reader"] }],
        projectManagedIdentities: [{ name: "deploy-bot", roles: [] }]
      })
    });

  test("should refuse to drop a role still given to a member, counting them", async () => {
    // Setup
    const ctx = await arrange();
    const { id } = await seedTemplate(ctx);

    // Action
    const result = ctx.service.updateTemplate({ actor: ctx.actor, templateId: id, changes: { roles: [] } });

    // Assert
    await expect(result).rejects.toThrow('Cannot remove role "reader" because it is assigned to 1 user');
  });

  test("should keep roles a write just changed when a later rename reads a lagging replica", async () => {
    // Setup
    const store = new LaggingReplicaProjectTemplateStore();
    const ctx = await arrange({ store });
    const created = await ctx.service.createTemplate({ actor: ctx.actor, template: ctx.template() });
    await store.freeze(created.id);
    const writer = { name: "Writer", slug: "writer", permissions: readSecrets };
    await ctx.service.updateTemplate({ actor: ctx.actor, templateId: created.id, changes: { roles: [writer] } });

    // Action
    const renamed = await ctx.service.updateTemplate({
      actor: ctx.actor,
      templateId: created.id,
      changes: { name: "renamed" }
    });

    // Assert
    expect(renamed.name).toBe("renamed");
    expect(renamed.roles.map((role) => role.slug)).toContain("writer");
    expect(renamed.roles.map((role) => role.slug)).not.toContain("reader");
  });

  test("should replace the members of each kind given and keep the kinds left out", async () => {
    // Setup
    const ctx = await arrange();
    const { id } = await seedTemplate(ctx);

    // Action
    const updated = await ctx.service.updateTemplate({
      actor: ctx.actor,
      templateId: id,
      changes: { groups: [{ groupSlug: ctx.devs.slug, roles: ["reader"] }] }
    });

    // Assert
    expect(updated.users).toEqual([{ username: ctx.ada.username, roles: ["reader"] }]);
    expect(updated.groups).toEqual([{ groupSlug: ctx.devs.slug, roles: ["reader"] }]);
  });

  test("should clear a member kind sent as null", async () => {
    // Setup
    const ctx = await arrange();
    const { id } = await seedTemplate(ctx);

    // Action
    const updated = await ctx.service.updateTemplate({ actor: ctx.actor, templateId: id, changes: { users: null } });

    // Assert
    expect(updated.users).toEqual([]);
  });

  test("should refuse removing a Secrets Management template's environments", async () => {
    // Setup
    const ctx = await arrange();
    const { id } = await seedTemplate(ctx);

    // Action
    const result = ctx.service.updateTemplate({ actor: ctx.actor, templateId: id, changes: { environments: null } });

    // Assert
    await expect(result).rejects.toThrow("Environments cannot be removed for SecretManager project templates");
  });

  test("should keep a legacy project-managed identity name already on the template", async () => {
    // Setup
    const ctx = await arrange();
    const { id } = await seedTemplate(ctx);
    const row = ctx.store.rows.get(id)!;
    row.projectManagedIdentities = [{ name: LEGACY_NAME, roles: [] }];

    // Action
    const updated = await ctx.service.updateTemplate({
      actor: ctx.actor,
      templateId: id,
      changes: {
        projectManagedIdentities: [
          { name: LEGACY_NAME, roles: [] },
          { name: "deploy-bot", roles: [] }
        ]
      }
    });

    // Assert
    expect(updated.projectManagedIdentities?.map((identity) => identity.name)).toEqual([LEGACY_NAME, "deploy-bot"]);
  });

  test("should refuse a new project-managed identity name with a bidirectional control", async () => {
    // Setup
    const ctx = await arrange();
    const { id } = await seedTemplate(ctx);

    // Action
    const result = ctx.service.updateTemplate({
      actor: ctx.actor,
      templateId: id,
      changes: { projectManagedIdentities: [{ name: "new‮bot", roles: [] }] }
    });

    // Assert
    await expect(result).rejects.toThrow(/bidirectional/);
  });

  test("should refuse a rename onto another template's name", async () => {
    // Setup
    const ctx = await arrange();
    const { id } = await seedTemplate(ctx);
    await ctx.service.createTemplate({ actor: ctx.actor, template: ctx.template({ name: "other" }) });

    // Action
    const result = ctx.service.updateTemplate({ actor: ctx.actor, templateId: id, changes: { name: "other" } });

    // Assert
    await expect(result).rejects.toThrow('A project template with the name "other" already exists.');
  });

  test("should answer not found for a template that doesn't exist", async () => {
    // Setup
    const ctx = await arrange();
    const templateId = randomUUID();

    // Action
    const result = ctx.service.updateTemplate({ actor: ctx.actor, templateId, changes: { name: "x" } });

    // Assert
    await expect(result).rejects.toThrow(
      new EntityNotFoundError({ message: `Could not find project template with ID ${templateId}` })
    );
  });

  test("should refuse another org's template", async () => {
    // Setup
    const ctx = await arrange();
    const other = await arrange();
    const { id } = await seedTemplate(other);
    ctx.store.rows.set(id, other.store.rows.get(id)!);

    // Action
    const result = ctx.service.updateTemplate({ actor: ctx.actor, templateId: id, changes: { name: "mine" } });

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
  });
});

describe("ProjectTemplateService reads and delete", () => {
  test("should list Infisical's default template for every type ahead of the org's own", async () => {
    // Setup
    const { service, actor, template } = await arrange();
    await service.createTemplate({ actor, template: template() });

    // Action
    const all = await service.listTemplates({ actor });
    const secretsOnly = await service.listTemplates({ actor, type: ProjectType.SecretManager });

    // Assert
    expect(all.filter((t) => t.name === "default")).toHaveLength(Object.values(ProjectType).length);
    expect(all.at(-1)?.name).toBe("standard");
    expect(secretsOnly.map((t) => t.name)).toEqual(["default", "standard"]);
  });

  test("should give project create the stored roles still packed", async () => {
    // Setup
    const { service, actor, template } = await arrange();
    await service.createTemplate({ actor, template: template() });

    // Action
    const found = await service.getTemplateByName({ actor, name: "standard" });

    // Assert
    expect(found.packedRoles).toHaveLength(1);
    expect(found.packedRoles[0].slug).toBe("reader");
    expect(found.roles.find((role) => role.slug === "reader")?.permissions).toEqual([
      { subject: "secrets", action: ["read"], inverted: false }
    ]);
  });

  test("should answer not found by name with the name in the message", async () => {
    // Setup
    const { service, actor } = await arrange();

    // Action
    const result = service.getTemplateByName({ actor, name: "missing" });

    // Assert
    await expect(result).rejects.toThrow('Could not find project template with Name "missing"');
  });

  test("should delete a template with its members and return it as it was", async () => {
    // Setup
    const { service, actor, template, store, ada } = await arrange();
    const { id } = await service.createTemplate({
      actor,
      template: template({ users: [{ username: ada.username, roles: ["reader"] }] })
    });

    // Action
    const deleted = await service.deleteTemplate({ actor, templateId: id });

    // Assert
    expect(deleted.users).toEqual([{ username: ada.username, roles: ["reader"] }]);
    expect(store.rows.size).toBe(0);
    expect(store.userMembers).toEqual([]);
  });

  test("should allow reading and deleting existing templates when the plan no longer includes project templates", async () => {
    // Setup
    const { service, actor, template, licenseService, org } = await arrange();
    const created = await service.createTemplate({ actor, template: template({ name: "kept" }) });
    licenseService.setPlan(org.id, { projectTemplates: false });

    // Action
    const listed = await service.listTemplates({ actor, type: ProjectType.SecretManager });
    const byId = await service.getTemplateById({ actor, templateId: created.id });
    const deleted = await service.deleteTemplate({ actor, templateId: created.id });

    // Assert
    expect(listed.some((item) => item.id === created.id)).toBe(true);
    expect(byId.id).toBe(created.id);
    expect(deleted.id).toBe(created.id);
  });

  test("should refuse applying a template to a new project when the plan no longer includes project templates", async () => {
    // Setup
    const { service, actor, template, licenseService, org } = await arrange();
    await service.createTemplate({ actor, template: template({ name: "kept" }) });
    licenseService.setPlan(org.id, { projectTemplates: false });

    // Action
    const result = service.getTemplateByName({ actor, name: "kept" });

    // Assert
    await expect(result).rejects.toThrow(
      "Failed to access project template due to plan restriction. Upgrade plan to access project templates."
    );
  });
});
