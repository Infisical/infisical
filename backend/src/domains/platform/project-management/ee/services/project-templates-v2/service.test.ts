import { randomUUID } from "node:crypto";

import { describe, expect, test } from "vitest";

import { AccessScope, OrgMembershipRole, ProjectType } from "@app/db/schemas";
import {
  EntityNotFoundError,
  PermissionDeniedError,
  RuleViolationError,
  StateConflictError
} from "@app/domains/lib/errors";
import { InMemoryTransactionRunner } from "@app/domains/lib/transactions/testing/in-memory-transaction-runner";
import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { buildOrganizations } from "@app/domains/platform/organizations/ce/testing/build-organizations";
import { Project } from "@app/domains/platform/projects/ce/module";
import { FakeProjectsService } from "@app/domains/platform/projects/ce/testing/fake-projects-service";

import { ProjectTemplate } from "../../models/project-template";
import { ProjectTemplateLink } from "../../models/project-template-link";
import { InMemoryProjectTemplateLinkStore } from "../../testing/in-memory-project-template-link-store";
import { InMemoryProjectTemplateMemberLookupStore } from "../../testing/in-memory-project-template-member-lookup-store";
import { InMemoryProjectTemplateStore } from "../../testing/in-memory-project-template-store";
import { InMemoryProjectTemplateV2Store } from "../../testing/in-memory-project-template-v2-store";
import { TProjectManagementEeStores } from "../dependencies";
import { ProjectTemplateV2Service, TCreateProjectTemplateV2Input, TProjectTemplateV2Content } from "./service";

const readSecrets = [{ subject: "secrets", action: ["read"] }];

const arrange = async ({
  role = OrgMembershipRole.Admin,
  projectTemplates = true,
  isCloud = false,
  templatesPerOrgLimit = null as number | null
} = {}) => {
  const accessControl = buildAccessControl();
  const licenseService = new FakeLicenseService();
  const { organizationStore, orgPermissionService } = buildOrganizations({ ...accessControl, licenseService });
  const org = actorOrg();
  organizationStore.add(org);
  licenseService.setPlan(org.id, {
    projectTemplates,
    environmentLimit: null,
    secretsProjectTemplatesPerOrgLimit: templatesPerOrgLimit
  });
  const userId = randomUUID();
  await accessControl.seed.membership({
    scope: AccessScope.Organization,
    orgId: org.id,
    actor: { userId },
    roles: [{ role }]
  });

  const v1Store = new InMemoryProjectTemplateStore();
  const linkStore = new InMemoryProjectTemplateLinkStore();
  const store = new InMemoryProjectTemplateV2Store(linkStore);
  const lookupStore = new InMemoryProjectTemplateMemberLookupStore();
  const projectsService = new FakeProjectsService();
  projectsService.listProjectsByIds = async ({ projectIds }) =>
    projectIds.flatMap((id) => {
      const row = projectsService.rows.get(id);
      return row && !row.deleteAfter ? [Project.restore(row)] : [];
    });
  const runner = new InMemoryTransactionRunner<TProjectManagementEeStores>(
    {
      snapshot: () => ({ v1: v1Store.snapshot(), v2: store.snapshot(), links: linkStore.snapshot() }),
      restore: (snapshot) => {
        const { v1, v2, links } = snapshot as {
          v1: ReturnType<InMemoryProjectTemplateStore["snapshot"]>;
          v2: ReturnType<InMemoryProjectTemplateV2Store["snapshot"]>;
          links: ReturnType<InMemoryProjectTemplateLinkStore["snapshot"]>;
        };
        v1Store.restoreSnapshot(v1);
        store.restoreSnapshot(v2);
        linkStore.restoreSnapshot(links);
      }
    },
    (locks) => ({
      projectTemplateStore: v1Store,
      projectTemplateV2Store: store,
      projectTemplateLinkStore: linkStore,
      locks
    })
  );
  const service = new ProjectTemplateV2Service(
    orgPermissionService,
    licenseService,
    projectsService,
    v1Store,
    store,
    linkStore,
    lookupStore,
    runner,
    isCloud
  );
  const actor = actorContext({ principal: userPrincipal({ id: userId }), org });

  const ada = { userId: randomUUID(), username: "ada@example.com" };
  lookupStore.addOrgUser(org.id, ada);
  const devs = { groupId: randomUUID(), slug: "devs" };
  lookupStore.addOrgGroup(org.id, devs);
  const bot = { identityId: randomUUID(), name: "ci-bot" };
  lookupStore.addOrgIdentity(org.id, bot);

  const content = (overrides: Partial<TProjectTemplateV2Content> = {}): TProjectTemplateV2Content => ({
    name: "standard",
    environments: { strict: true, items: [{ name: "Development", slug: "dev", position: 1 }] },
    accessControl: {
      roles: { strict: false, items: [{ name: "Reader", slug: "reader", permissions: readSecrets }] },
      users: { strict: false, items: [{ username: "ADA@example.com", roles: ["reader"] }] },
      groups: { strict: false, items: [{ slug: "devs", roles: ["viewer"] }] },
      identities: {
        strict: false,
        items: [
          { identityId: bot.identityId, roles: ["member"] },
          { identityName: "deploy-bot", roles: ["admin"] }
        ]
      }
    },
    ...overrides
  });
  const template = (overrides: Partial<TCreateProjectTemplateV2Input> = {}): TCreateProjectTemplateV2Input => ({
    ...content(),
    type: ProjectType.SecretManager,
    ...overrides
  });

  return {
    service,
    store,
    v1Store,
    linkStore,
    lookupStore,
    projectsService,
    actor,
    org,
    ada,
    devs,
    bot,
    content,
    template
  };
};

// The content a client sends back after reading a template: every item with its id.
const editable = (view: Awaited<ReturnType<ProjectTemplateV2Service["getTemplate"]>>): TProjectTemplateV2Content => ({
  name: view.name,
  description: view.description,
  environments: view.environments,
  accessControl: {
    roles: view.accessControl.roles,
    users: {
      strict: view.accessControl.users.strict,
      items: view.accessControl.users.items.map(({ id, username, roles }) => ({ id, username: username!, roles }))
    },
    groups: {
      strict: view.accessControl.groups.strict,
      items: view.accessControl.groups.items.map(({ id, slug, roles }) => ({ id, slug: slug!, roles }))
    },
    identities: {
      strict: view.accessControl.identities.strict,
      items: view.accessControl.identities.items.map(({ id, identityId, identityName, roles }) =>
        identityId ? { id, identityId, roles } : { id, identityName: identityName!, roles }
      )
    }
  }
});

describe("ProjectTemplateV2Service.createTemplate", () => {
  test("should store a template at revision 1, members resolved and named in the view", async () => {
    // Setup
    const { service, actor, ada, devs, bot, template } = await arrange();

    // Action
    const created = await service.createTemplate({ actor, template: template() });

    // Assert
    expect(created.revision).toBe(1);
    expect(created.environments.strict).toBe(true);
    expect(created.accessControl.roles.strict).toBe(false);
    expect(
      created.accessControl.users.items.map(({ userId, username, roles }) => ({ userId, username, roles }))
    ).toEqual([{ userId: ada.userId, username: ada.username, roles: ["reader"] }]);
    expect(created.accessControl.groups.items[0]).toMatchObject({ groupId: devs.groupId, slug: "devs" });
    expect(
      created.accessControl.identities.items.map(({ identityId, identityName }) => [identityId, identityName])
    ).toEqual([
      [bot.identityId, "ci-bot"],
      [null, "deploy-bot"]
    ]);
  });

  test("should refuse a name a v1 template already uses", async () => {
    // Setup
    const { service, v1Store, actor, org, template } = await arrange();
    await v1Store.insert(
      ProjectTemplate.create({ orgId: org.id, name: "standard", type: ProjectType.SecretManager, roles: [] })
    );

    // Action
    const result = service.createTemplate({ actor, template: template() });

    // Assert
    await expect(result).rejects.toThrow('A project template with the name "standard" already exists.');
  });

  test("should report unknown members and invalid content together, and store nothing", async () => {
    // Setup
    const { service, store, actor, template, content } = await arrange();
    const base = content();

    // Action
    const result = service.createTemplate({
      actor,
      template: template({
        accessControl: {
          ...base.accessControl,
          users: { strict: false, items: [{ username: "nobody@example.com", roles: ["deployer"] }] }
        }
      })
    });

    // Assert
    const error = await result.catch((err: unknown) => err);
    expect(error).toBeInstanceOf(RuleViolationError);
    expect((error as RuleViolationError).details).toEqual({
      problems: [
        "The following users are not members of this organization: nobody@example.com.",
        expect.stringContaining('holds roles that are neither built in nor in the template: "deployer".')
      ]
    });
    expect(store.rows.size).toBe(0);
  });

  test("should refuse environments on a KMS template", async () => {
    // Setup
    const { service, actor, template } = await arrange();

    // Action
    const result = service.createTemplate({ actor, template: template({ type: ProjectType.KMS }) });

    // Assert
    await expect(result).rejects.toThrow("Cannot configure environments for non-SecretManager project templates");
  });

  test("should refuse without the plan feature", async () => {
    // Setup
    const { service, actor, template } = await arrange({ projectTemplates: false });

    // Action
    const result = service.createTemplate({ actor, template: template() });

    // Assert
    await expect(result).rejects.toThrow(
      "Failed to create project template due to plan restriction. Upgrade plan to access project templates."
    );
  });

  test("should refuse a member without the create permission", async () => {
    // Setup
    const { service, actor, template } = await arrange({ role: OrgMembershipRole.Member });

    // Action
    const result = service.createTemplate({ actor, template: template() });

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  test("should count v1 and v2 templates against the Cloud cap", async () => {
    // Setup
    const { service, v1Store, store, actor, org, template } = await arrange({ isCloud: true, templatesPerOrgLimit: 1 });
    await v1Store.insert(
      ProjectTemplate.create({ orgId: org.id, name: "legacy", type: ProjectType.SecretManager, roles: [] })
    );

    // Action
    const result = service.createTemplate({ actor, template: template() });

    // Assert
    await expect(result).rejects.toThrow("already have the maximum of 1 Secrets Management project templates");
    expect(store.rows.size).toBe(0);
  });
});

describe("ProjectTemplateV2Service.updateTemplate", () => {
  test("should replace the content, keep item ids and move to the next revision", async () => {
    // Setup
    const { service, actor, template } = await arrange();
    const created = await service.createTemplate({ actor, template: template() });
    const changes = editable(created);
    changes.environments.items[0].name = "Dev";
    changes.environments.items.push({ name: "Production", slug: "prod", position: 2 });

    // Action
    const updated = await service.updateTemplate({ actor, templateId: created.id, revision: 1, template: changes });

    // Assert
    expect(updated.revision).toBe(2);
    expect(updated.environments.items[0]).toEqual({ ...created.environments.items[0], name: "Dev" });
    expect(updated.environments.items[1].slug).toBe("prod");
    expect(updated.accessControl.users.items[0].id).toBe(created.accessControl.users.items[0].id);
  });

  test("should keep the revision when nothing changed", async () => {
    // Setup
    const { service, actor, template } = await arrange();
    const created = await service.createTemplate({ actor, template: template() });

    // Action
    const updated = await service.updateTemplate({
      actor,
      templateId: created.id,
      revision: 1,
      template: editable(created)
    });

    // Assert
    expect(updated.revision).toBe(1);
  });

  test("should refuse an update based on an older revision, and leave the template as it is", async () => {
    // Setup
    const { service, actor, template } = await arrange();
    const created = await service.createTemplate({ actor, template: template() });
    await service.updateTemplate({
      actor,
      templateId: created.id,
      revision: 1,
      template: { ...editable(created), name: "first" }
    });

    // Action
    const result = service.updateTemplate({
      actor,
      templateId: created.id,
      revision: 1,
      template: { ...editable(created), name: "second" }
    });

    // Assert
    await expect(result).rejects.toBeInstanceOf(StateConflictError);
    const current = await service.getTemplate({ actor, templateId: created.id });
    expect([current.name, current.revision]).toEqual(["first", 2]);
  });

  test("should refuse an item id from another template", async () => {
    // Setup
    const { service, actor, template } = await arrange();
    const first = await service.createTemplate({ actor, template: template() });
    const second = await service.createTemplate({ actor, template: template({ name: "second" }) });
    const changes = editable(second);
    changes.environments.items[0].id = first.environments.items[0].id;

    // Action
    const result = service.updateTemplate({ actor, templateId: second.id, revision: 1, template: changes });

    // Assert
    await expect(result).rejects.toThrow("do not belong to this template");
  });

  test("should answer not found for another org's template", async () => {
    // Setup
    const { service, actor } = await arrange();
    const other = await arrange();
    const created = await other.service.createTemplate({ actor: other.actor, template: other.template() });

    // Action
    const result = service.getTemplate({ actor, templateId: created.id });

    // Assert
    await expect(result).rejects.toBeInstanceOf(EntityNotFoundError);
  });
});

describe("ProjectTemplateV2Service.deleteTemplate", () => {
  test("should return the template as it was and unlink its projects", async () => {
    // Setup
    const { service, linkStore, actor, template } = await arrange();
    const created = await service.createTemplate({ actor, template: template() });
    await linkStore.insert(ProjectTemplateLink.create({ projectId: randomUUID(), templateId: created.id }));

    // Action
    const deleted = await service.deleteTemplate({ actor, templateId: created.id });

    // Assert
    expect(deleted.id).toBe(created.id);
    expect(linkStore.rows.size).toBe(0);
    await expect(service.getTemplate({ actor, templateId: created.id })).rejects.toBeInstanceOf(EntityNotFoundError);
  });
});

describe("ProjectTemplateV2Service.listTemplates", () => {
  test("should page the org's templates by name with their linked project counts", async () => {
    // Setup
    const { service, linkStore, actor, template } = await arrange();
    const bravo = await service.createTemplate({ actor, template: template({ name: "bravo" }) });
    await service.createTemplate({ actor, template: template({ name: "alpha" }) });
    await linkStore.insert(ProjectTemplateLink.create({ projectId: randomUUID(), templateId: bravo.id }));

    // Action
    const page = await service.listTemplates({ actor, offset: 0, limit: 10 });

    // Assert
    expect(page.projectTemplates.map(({ name, linkedProjectCount }) => [name, linkedProjectCount])).toEqual([
      ["alpha", 0],
      ["bravo", 1]
    ]);
    expect(page.totalCount).toBe(2);
  });
});

describe("ProjectTemplateV2Service.listLinkedProjects", () => {
  test("should name each linked project, including one in its deletion grace period", async () => {
    // Setup
    const { service, linkStore, projectsService, actor, org, template } = await arrange();
    const created = await service.createTemplate({ actor, template: template() });
    const live = { id: randomUUID(), name: "Billing", slug: "billing", orgId: org.id, type: ProjectType.SecretManager };
    const deleting = { ...live, id: randomUUID(), name: "Old", slug: "old", deleteAfter: new Date() };
    projectsService.rows.set(live.id, live);
    projectsService.rows.set(deleting.id, deleting);
    await linkStore.insert(ProjectTemplateLink.create({ projectId: live.id, templateId: created.id }, new Date(1)));
    await linkStore.insert(ProjectTemplateLink.create({ projectId: deleting.id, templateId: created.id }, new Date(2)));

    // Action
    const result = await service.listLinkedProjects({ actor, templateId: created.id, offset: 0, limit: 10 });

    // Assert
    expect(result.projects.map(({ name, status }) => [name, status])).toEqual([
      ["Billing", "pending"],
      ["Old", "pending"]
    ]);
    expect(result.totalCount).toBe(2);
  });
});
