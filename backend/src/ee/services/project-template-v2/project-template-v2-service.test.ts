import { vi } from "vitest";

import { ProjectType } from "@app/db/schemas";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import { BadRequestError, ConflictError, DatabaseError, NotFoundError } from "@app/lib/errors";

import { TProjectTemplateV2Row } from "./project-template-v2-dal";
import { projectTemplateV2ServiceFactory } from "./project-template-v2-service";
import { TProjectTemplateV2Definition, TProjectTemplateV2Input } from "./project-template-v2-types";

vi.mock("@app/lib/resource-limits", async (importOriginal) => {
  const original = await importOriginal<typeof import("@app/lib/resource-limits")>();
  return { ...original, getResourceLimits: async () => original.NO_RESOURCE_LIMITS };
});

const TEMPLATE_ID = "0b6f4f39-2a4b-4a59-9d0e-6a2f6f1c0001";
const ENV_ID = "0b6f4f39-2a4b-4a59-9d0e-6a2f6f1c0002";

const actor = { org: { id: "org-1", rootOrgId: "org-1" }, principal: { type: "user", id: "user-1" } } as never;

const definition: TProjectTemplateV2Definition = {
  environments: { strict: false, items: [{ id: ENV_ID, name: "Development", slug: "dev", position: 1 }] },
  roles: { strict: false, items: [] },
  users: { strict: false, items: [] },
  groups: { strict: false, items: [] },
  identities: { strict: false, items: [] }
};

const storedTemplate = (overrides: Partial<TProjectTemplateV2Row> = {}): TProjectTemplateV2Row => ({
  id: TEMPLATE_ID,
  orgId: "org-1",
  name: "backend-service",
  description: null,
  type: ProjectType.SecretManager,
  version: 2,
  roles: [],
  revision: 3,
  definition,
  lastAppliedRevision: null,
  lastAppliedAt: null,
  lastAppliedByActorType: null,
  lastAppliedByActorId: null,
  createdAt: new Date(),
  updatedAt: new Date(),
  ...overrides
});

const templateFor = (environmentName: string): TProjectTemplateV2Input => ({
  environments: { strict: false, items: [{ id: ENV_ID, name: environmentName, slug: "dev", position: 1 }] },
  accessControl: {
    roles: { strict: false, items: [] },
    users: { strict: false, items: [] },
    groups: { strict: false, items: [] },
    identities: { strict: false, items: [] }
  }
});

const NEW_TEMPLATE: TProjectTemplateV2Input = {
  ...templateFor("Development"),
  environments: { strict: false, items: [{ name: "Development", slug: "dev", position: 1 }] }
};

const buildService = ({ template = storedTemplate(), hasFeature = true } = {}) => {
  const getPlan = vi.fn(async () => ({ has: () => hasFeature, exceeds: () => false, limit: () => null }));
  const assert = vi.fn();
  const machineIdentityService = {
    findByIds: vi.fn(async () => [] as { id: string; name: string; orgId: string; projectId: string | null }[])
  };
  const orgDAL = {
    primaryNode: () => ({}),
    findActorsWithActiveOrgAccess: vi.fn(
      async ({ userIds, identityIds }: { userIds: string[]; identityIds: string[] }) => ({
        userIds: new Set(userIds),
        identityIds: new Set(identityIds)
      })
    )
  };
  const dal = {
    findByIdInOrg: vi.fn(async (id: string, orgId: string) =>
      id === template.id && orgId === template.orgId ? template : undefined
    ),
    findUsersByIds: vi.fn(async () => [] as { userId: string; username: string }[]),
    findOrgMemberActorIds: vi.fn(async () => ({ userIds: new Set<string>(), identityIds: new Set<string>() })),
    isNameTaken: vi.fn(
      async (orgId: string, name: string, excludeId?: string) =>
        orgId === template.orgId && name === template.name && excludeId !== template.id
    ),
    findByOrgPaginated: vi.fn(async ({ offset, limit }: { offset: number; limit: number }) => ({
      templates: [{ ...template, linkedProjectCount: 0 }].slice(offset, offset + limit),
      totalCount: 1
    })),
    updateIfRevision: vi.fn(
      async (
        { revision }: { revision: number },
        data: Partial<TProjectTemplateV2Row>
      ): Promise<TProjectTemplateV2Row | undefined> =>
        revision === template.revision
          ? { ...template, ...data, definition: JSON.parse(data.definition as string), revision: revision + 1 }
          : undefined
    ),
    create: vi.fn(),
    deleteById: vi.fn(async () => template),
    transaction: async <T>(fn: (tx: object) => Promise<T>) => fn({}),
    countByTypeInOrgTree: vi.fn(async () => 0),
    findUsersByUsernames: vi.fn(async () => [] as { userId: string; username: string }[])
  };

  const service = projectTemplateV2ServiceFactory({
    licenseService: { getPlan },
    orgPermissionService: { getOrgPermission: async () => ({ assert }) },
    projectTemplateV2DAL: dal,
    groupDAL: { findByOrgId: async () => [] },
    orgDAL,
    machineIdentityService
  } as never);

  return { service, dal, orgDAL, machineIdentityService, getPlan, assert };
};

describe("project template v2 service", () => {
  test("refuses an update based on an older revision without writing", async () => {
    const { service, dal } = buildService();

    const result = service.updateTemplate({
      actor,
      templateId: TEMPLATE_ID,
      revision: 2,
      name: "backend-service",
      template: templateFor("Dev")
    });

    await expect(result).rejects.toThrow(ConflictError);
    expect(dal.updateIfRevision).not.toHaveBeenCalled();
  });

  test("refuses an update when another save lands between the read and the write", async () => {
    const { service, dal } = buildService();
    dal.updateIfRevision.mockResolvedValueOnce(undefined);

    const result = service.updateTemplate({
      actor,
      templateId: TEMPLATE_ID,
      revision: 3,
      name: "backend-service",
      template: templateFor("Dev")
    });

    await expect(result).rejects.toThrow(ConflictError);
  });

  test("saves a changed template at the next revision, keeping item ids", async () => {
    const { service } = buildService();

    const projectTemplate = await service.updateTemplate({
      actor,
      templateId: TEMPLATE_ID,
      revision: 3,
      name: "backend-service",
      template: templateFor("Dev")
    });

    expect(projectTemplate.revision).toBe(4);
    expect(projectTemplate.environments.items).toEqual([{ id: ENV_ID, name: "Dev", slug: "dev", position: 1 }]);
  });

  test("leaves the revision alone when a save changes nothing", async () => {
    const { service, dal } = buildService();

    const projectTemplate = await service.updateTemplate({
      actor,
      templateId: TEMPLATE_ID,
      revision: 3,
      name: "backend-service",
      template: templateFor("Development")
    });

    expect(projectTemplate.revision).toBe(3);
    expect(dal.updateIfRevision).not.toHaveBeenCalled();
  });

  test("reports a template from another org as not found", async () => {
    const { service } = buildService({ template: storedTemplate({ orgId: "org-2" }) });

    await expect(service.getTemplateById({ actor, templateId: TEMPLATE_ID })).rejects.toThrow(NotFoundError);
  });

  test("gives a new project only the members with active access and the identities it creates", async () => {
    const { service, dal, orgDAL, assert } = buildService({
      template: storedTemplate({
        definition: {
          ...definition,
          users: {
            strict: false,
            items: [
              { id: "item-1", userId: "user-1", roles: ["member"] },
              { id: "item-2", userId: "user-inactive", roles: ["member"] }
            ]
          },
          identities: {
            strict: false,
            items: [{ id: "item-3", identityId: null, identityName: "deployer", roles: ["viewer"] }]
          }
        }
      })
    });
    dal.findUsersByIds.mockResolvedValueOnce([
      { userId: "user-1", username: "ada@example.com" },
      { userId: "user-inactive", username: "inactive@example.com" }
    ]);
    orgDAL.findActorsWithActiveOrgAccess.mockResolvedValueOnce({
      userIds: new Set(["user-1"]),
      identityIds: new Set()
    });
    dal.findOrgMemberActorIds.mockResolvedValueOnce({
      userIds: new Set(["user-1", "user-inactive"]),
      identityIds: new Set()
    });

    const template = await service.getTemplateForProject({
      actor,
      templateId: TEMPLATE_ID,
      type: ProjectType.SecretManager
    });

    expect(template.users.map((user) => user.userId)).toEqual(["user-1"]);
    expect(template.identities).toEqual([]);
    expect(template.projectManagedIdentities).toEqual([{ id: "item-3", name: "deployer", roles: ["viewer"] }]);
    expect(assert).toHaveBeenCalledWith({ action: "read", subject: "project-templates" });
  });

  test("never hands a project's own identity to a new project", async () => {
    const { service, machineIdentityService } = buildService({
      template: storedTemplate({
        definition: {
          ...definition,
          identities: {
            strict: false,
            items: [{ id: "item-1", identityId: "identity-owned", identityName: null, roles: ["viewer"] }]
          }
        }
      })
    });
    machineIdentityService.findByIds.mockResolvedValueOnce([
      { id: "identity-owned", name: "deployer", orgId: "org-1", projectId: "other-project" }
    ]);

    const template = await service.getTemplateForProject({
      actor,
      templateId: TEMPLATE_ID,
      type: ProjectType.SecretManager
    });

    expect(template.identities).toEqual([]);
  });

  test("refuses a template of another project type for a new project", async () => {
    const { service } = buildService();

    await expect(
      service.getTemplateForProject({ actor, templateId: TEMPLATE_ID, type: ProjectType.KMS })
    ).rejects.toThrow(BadRequestError);
  });

  test("keeps a deactivated member who still belongs to the organization", async () => {
    const { service, dal, orgDAL } = buildService({
      template: storedTemplate({
        definition: {
          ...definition,
          users: { strict: false, items: [{ id: "item-1", userId: "user-1", roles: ["member"] }] }
        }
      })
    });
    dal.findUsersByIds.mockResolvedValueOnce([{ userId: "user-1", username: "ada@example.com" }]);
    orgDAL.findActorsWithActiveOrgAccess.mockResolvedValueOnce({ userIds: new Set(), identityIds: new Set() });
    dal.findOrgMemberActorIds.mockResolvedValueOnce({ userIds: new Set(["user-1"]), identityIds: new Set() });

    const template = await service.getTemplateById({ actor, templateId: TEMPLATE_ID });

    expect(template.accessControl.users.items[0].username).toBe("ada@example.com");
  });

  test("returns no username for a user who left the organization", async () => {
    const { service, dal, orgDAL } = buildService({
      template: storedTemplate({
        definition: {
          ...definition,
          users: {
            strict: false,
            items: [
              { id: "item-1", userId: "user-1", roles: ["member"] },
              { id: "item-2", userId: "user-gone", roles: ["member"] }
            ]
          }
        }
      })
    });
    dal.findUsersByIds.mockResolvedValueOnce([
      { userId: "user-1", username: "ada@example.com" },
      { userId: "user-gone", username: "gone@example.com" }
    ]);
    orgDAL.findActorsWithActiveOrgAccess.mockResolvedValueOnce({
      userIds: new Set(["user-1"]),
      identityIds: new Set()
    });

    const template = await service.getTemplateById({ actor, templateId: TEMPLATE_ID });

    expect(template.accessControl.users.items.map((user) => user.username)).toEqual(["ada@example.com", null]);
  });

  test("turns a name taken by a concurrent create into a readable error", async () => {
    const { service, dal } = buildService();
    dal.isNameTaken.mockResolvedValueOnce(false);
    dal.create.mockRejectedValueOnce(
      new DatabaseError({ error: { code: DatabaseErrorCode.UniqueViolation }, name: "Create" })
    );

    const result = service.createTemplate({
      actor,
      name: "backend-service",
      type: ProjectType.SecretManager,
      template: NEW_TEMPLATE
    });

    await expect(result).rejects.toThrow('A project template with the name "backend-service" already exists.');
  });

  test("refuses create and update without the plan feature, but still reads and deletes", async () => {
    const { service, getPlan } = buildService({ hasFeature: false });

    await expect(
      service.updateTemplate({
        actor,
        templateId: TEMPLATE_ID,
        revision: 3,
        name: "backend-service",
        template: templateFor("Dev")
      })
    ).rejects.toThrow(BadRequestError);
    getPlan.mockClear();

    await service.getTemplateById({ actor, templateId: TEMPLATE_ID });
    await service.deleteTemplate({ actor, templateId: TEMPLATE_ID });

    expect(getPlan).not.toHaveBeenCalled();
  });

  test("refuses a project type that doesn't support templates", async () => {
    const { service } = buildService();

    const result = service.createTemplate({
      actor,
      name: "certs",
      type: ProjectType.CertificateManager,
      template: NEW_TEMPLATE
    });

    await expect(result).rejects.toThrow("Certificate Manager project templates are not supported");
  });

  test("lists the built-in default first, beside the organization's own templates", async () => {
    const { service } = buildService();

    const result = await service.listTemplates({
      actor,
      offset: 0,
      limit: 100,
      type: ProjectType.SecretManager
    });

    expect(result.templates.map(({ name, isDefault }) => ({ name, isDefault }))).toEqual([
      { name: "default", isDefault: true },
      { name: "backend-service", isDefault: false }
    ]);
    expect(result.totalCount).toBe(2);
  });

  test("pages past the built-in default into the stored templates", async () => {
    const { service, dal } = buildService();

    const secondPage = await service.listTemplates({
      actor,
      offset: 1,
      limit: 1,
      type: ProjectType.SecretManager
    });

    expect(dal.findByOrgPaginated).toHaveBeenCalledWith(expect.objectContaining({ offset: 0, limit: 1 }));
    expect(secondPage.templates.map((template) => template.name)).toEqual(["backend-service"]);
    expect(secondPage.totalCount).toBe(2);
  });

  test("leaves the built-in default out of a search that doesn't match it", async () => {
    const { service } = buildService();

    const result = await service.listTemplates({
      actor,
      offset: 0,
      limit: 100,
      search: "backend",
      type: ProjectType.SecretManager
    });

    expect(result.templates.map((template) => template.name)).toEqual(["backend-service"]);
  });

  test("refuses a name a template of either version already uses", async () => {
    const { service, dal } = buildService();

    const result = service.createTemplate({
      actor,
      name: "backend-service",
      type: ProjectType.SecretManager,
      template: NEW_TEMPLATE
    });

    await expect(result).rejects.toThrow('A project template with the name "backend-service" already exists.');
    expect(dal.create).not.toHaveBeenCalled();
  });

  test("opens the listed built-in default read-only", async () => {
    const { service, dal } = buildService();
    const [listed] = (await service.listTemplates({ actor, offset: 0, limit: 1, type: ProjectType.SecretManager }))
      .templates;

    const template = await service.getTemplateById({ actor, templateId: listed.id });

    expect(template).toMatchObject({ isDefault: true, name: "default", type: ProjectType.SecretManager });
    expect(template.environments.items.map((environment) => environment.slug)).toEqual(["dev", "staging", "prod"]);
    await expect(
      service.updateTemplate({
        actor,
        templateId: listed.id,
        revision: 1,
        name: "renamed",
        template: templateFor("Dev")
      })
    ).rejects.toThrow("Infisical's built-in default project template can't be changed.");
    await expect(service.deleteTemplate({ actor, templateId: listed.id })).rejects.toThrow(
      "Infisical's built-in default project template can't be deleted."
    );
    expect(dal.findByIdInOrg).not.toHaveBeenCalled();
  });
});
