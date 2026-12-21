import { afterEach, describe, expect, test, vi } from "vitest";

import {
  AccessScope,
  OrgMembershipRole,
  ProjectMembershipRole,
  ProjectType,
  RESOURCE_SCOPE,
  ResourceType
} from "@app/db/schemas";
import { applicationAuditorPermissions } from "@app/domains/certificates/cert-manager/ce/module";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { Actor, Permission } from "@app/domains/platform/access-control/ce/module";
import { FakeActorGrantsService } from "@app/domains/platform/access-control/ce/testing/fake-actor-grants-service";
import { InMemoryGrantSeeder } from "@app/domains/platform/access-control/ce/testing/in-memory-grant-seeder";
import { InMemoryGrantStore } from "@app/domains/platform/access-control/ce/testing/in-memory-grant-store";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { ProjectPermissionCertificateActions, ProjectPermissionSub } from "@app/domains/platform/projects/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { TCertificateDALFactory } from "@app/services/certificate/certificate-dal";
import { CertStatus } from "@app/services/certificate/certificate-types";

import { projectServiceFactory } from "./project-service";
import { ProjectFilterType, TListProjectCertsDTO } from "./project-types";

const config: { isCloud: boolean; INTERNAL_INFRA_MANAGEMENT_ENABLED?: boolean } = { isCloud: false };

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => config
}));

const setup = () => {
  const orgDAL = {
    findOne: vi.fn().mockResolvedValue({ id: "root" })
  };
  const tx = { raw: vi.fn() };
  const projectDAL = {
    find: vi.fn().mockResolvedValue([]),
    countActiveByTypeInOrgTree: vi.fn().mockResolvedValue(0),
    transaction: vi.fn(<T>(cb: (trx: unknown) => Promise<T>) => cb(tx))
  };
  const orgPermissionService = {
    getOrgPermission: vi.fn().mockResolvedValue({ cannot: () => false })
  };
  const licenseService = new FakeLicenseService();
  const service = projectServiceFactory({
    orgDAL,
    projectDAL,
    orgPermissionService,
    licenseService
  } as unknown as Parameters<typeof projectServiceFactory>[0]);

  return { service, orgDAL, projectDAL, orgPermissionService, licenseService, tx };
};

describe("secret scanning project uniqueness", () => {
  const createSecretScanningProject = (service: ReturnType<typeof setup>["service"]) =>
    service.createProject({
      actor: { principal: { type: ActorType.USER, id: "user" }, org: { id: "root" } } as TActorContext,
      projectName: "Scanning",
      type: ProjectType.SecretScanning
    });

  test("rejects a second secret scanning project in the same organization", async () => {
    const { service, projectDAL } = setup();
    projectDAL.find.mockResolvedValue([{ id: "existing-scanning-project" }]);

    await expect(createSecretScanningProject(service)).rejects.toThrow(RuleViolationError);
    await expect(createSecretScanningProject(service)).rejects.toThrow(
      "Secret Scanning is limited to one project per organization at this time."
    );
  });

  test("scopes the uniqueness lookup to the organization and the secret scanning type", async () => {
    const { service, projectDAL, tx } = setup();
    projectDAL.find.mockResolvedValue([{ id: "existing-scanning-project" }]);

    await expect(createSecretScanningProject(service)).rejects.toThrow(RuleViolationError);

    expect(projectDAL.find).toHaveBeenCalledExactlyOnceWith(
      { orgId: "root", type: ProjectType.SecretScanning },
      { limit: 1, tx }
    );
  });
});

describe("projects per organization cap", () => {
  const createProject = (
    service: ReturnType<typeof setup>["service"],
    type: ProjectType,
    org: { id: string; rootOrgId: string } = { id: "root", rootOrgId: "root" }
  ) =>
    service.createProject({
      actor: { principal: { type: ActorType.USER, id: "user" }, org } as TActorContext,
      projectName: "Capped",
      type
    });

  const onCloud = async (run: () => Promise<void>) => {
    config.isCloud = true;
    try {
      await run();
    } finally {
      config.isCloud = false;
    }
  };

  test("refuses a Secrets Management project once the organization tree is at the cap on Infisical Cloud", () =>
    onCloud(async () => {
      const { service, projectDAL, tx, licenseService } = setup();
      licenseService.setPlan("root", { secretsProjectsPerOrgLimit: 1000 });
      projectDAL.countActiveByTypeInOrgTree.mockResolvedValue(1000);

      await expect(createProject(service, ProjectType.SecretManager)).rejects.toThrow(
        "Your organization and its sub-organizations already have the maximum of 1000 Secrets Management projects. Delete projects you no longer use before creating another."
      );
      expect(projectDAL.countActiveByTypeInOrgTree).toHaveBeenCalledExactlyOnceWith(
        "root",
        ProjectType.SecretManager,
        tx
      );
    }));

  test("counts a sub-organization's create against the root's whole tree", () =>
    onCloud(async () => {
      const { service, orgDAL, projectDAL, tx, licenseService } = setup();
      orgDAL.findOne.mockResolvedValue({ id: "sub" });
      licenseService.setPlan("sub", { secretsProjectsPerOrgLimit: 3 });
      projectDAL.countActiveByTypeInOrgTree.mockResolvedValue(3);

      await expect(createProject(service, ProjectType.SecretManager, { id: "sub", rootOrgId: "root" })).rejects.toThrow(
        "already have the maximum of 3 Secrets Management projects"
      );
      expect(projectDAL.countActiveByTypeInOrgTree).toHaveBeenCalledWith("root", ProjectType.SecretManager, tx);
    }));

  test("does not cap or count projects of other products", () =>
    onCloud(async () => {
      const { service, projectDAL, licenseService } = setup();
      licenseService.setPlan("root", { secretsProjectsPerOrgLimit: 1000 });
      projectDAL.find.mockResolvedValue([{ id: "existing-scanning-project" }]);

      await expect(createProject(service, ProjectType.SecretScanning)).rejects.toThrow(
        "Secret Scanning is limited to one project per organization at this time."
      );
      expect(projectDAL.countActiveByTypeInOrgTree).not.toHaveBeenCalled();
    }));

  test("does not count projects on self-hosted instances", async () => {
    const { service, projectDAL } = setup();
    projectDAL.countActiveByTypeInOrgTree.mockResolvedValue(1000);

    await createProject(service, ProjectType.SecretManager).catch(() => undefined);

    expect(projectDAL.countActiveByTypeInOrgTree).not.toHaveBeenCalled();
  });
});

describe("ProjectService.createProject", () => {
  const setupFromTemplate = (projectManagedIdentities: { name: string; roles: string[] }[]) => {
    const tx = { raw: vi.fn(), executionPromise: Promise.resolve() };
    const addMembers = vi.fn().mockResolvedValue({ added: [] });
    const createIdentity = vi.fn(async ({ name }: { name: string }) => ({ id: `identity-${name}` }));
    const service = projectServiceFactory({
      orgDAL: { findOne: vi.fn().mockResolvedValue({ id: "root" }) },
      projectDAL: { transaction: vi.fn(<T>(cb: (trx: unknown) => Promise<T>) => cb(tx)) },
      orgPermissionService: { getOrgPermission: vi.fn().mockResolvedValue({ cannot: () => false }) },
      licenseService: new FakeLicenseService(),
      projectTemplateService: {
        getTemplateByName: vi.fn().mockResolvedValue({ name: "my-template", packedRoles: [], projectManagedIdentities })
      },
      userDAL: { findUserEncKeyByUserId: vi.fn().mockResolvedValue({ id: "user" }) },
      projectManagementService: {
        within: () => ({ createProject: vi.fn().mockResolvedValue({ id: "project", orgId: "root" }) })
      },
      roleDAL: { find: vi.fn().mockResolvedValue([{ slug: "deployer", id: "role-deployer" }]) },
      machineIdentityService: { within: () => ({ createIdentity }) },
      membershipService: { within: () => ({ addMembers }) },
      usageMeteringService: { emit: vi.fn() }
    } as unknown as Parameters<typeof projectServiceFactory>[0]);

    const create = () =>
      service.createProject({
        actor: {
          principal: { type: ActorType.USER, id: "user" },
          org: { id: "root", rootOrgId: "root" }
        } as TActorContext,
        projectName: "Apollo",
        type: ProjectType.SecretManager,
        createDefaultEnvs: false,
        template: "my-template"
      });

    return { create, addMembers, createIdentity };
  };

  test("should add each template identity to the org with no access and to the project with its roles", async () => {
    // Setup
    const { create, addMembers, createIdentity } = setupFromTemplate([
      { name: "ci", roles: [ProjectMembershipRole.Viewer, "deployer"] }
    ]);

    // Action
    await create();

    // Assert
    expect(createIdentity).toHaveBeenCalledExactlyOnceWith({ name: "ci", orgId: "root", projectId: "project" });
    expect(addMembers).toHaveBeenNthCalledWith(1, {
      scope: { scope: AccessScope.Organization, orgId: "root" },
      actors: [Actor.identity("identity-ci")],
      roles: [{ role: OrgMembershipRole.NoAccess, isTemporary: false }],
      customRoleIds: new Map()
    });
    expect(addMembers).toHaveBeenNthCalledWith(2, {
      scope: { scope: AccessScope.Project, orgId: "root", projectId: "project" },
      actors: [Actor.identity("identity-ci")],
      roles: [
        { role: ProjectMembershipRole.Viewer, isTemporary: false },
        { role: "deployer", isTemporary: false }
      ],
      customRoleIds: new Map([["deployer", "role-deployer"]])
    });
  });

  test("should skip a custom role slug the project doesn't have", async () => {
    // Setup
    const { create, addMembers } = setupFromTemplate([{ name: "ci", roles: ["missing", ProjectMembershipRole.Admin] }]);

    // Action
    await create();

    // Assert
    expect(addMembers).toHaveBeenLastCalledWith(
      expect.objectContaining({
        roles: [{ role: ProjectMembershipRole.Admin, isTemporary: false }],
        customRoleIds: new Map()
      })
    );
  });

  test.each([
    ["has no roles", []],
    ["has only custom role slugs the project doesn't have", ["missing"]]
  ])("should add a template identity that %s with no access", async (_case, roles) => {
    // Setup
    const { create, addMembers } = setupFromTemplate([{ name: "ci", roles }]);

    // Action
    await create();

    // Assert
    expect(addMembers).toHaveBeenLastCalledWith(
      expect.objectContaining({
        scope: { scope: AccessScope.Project, orgId: "root", projectId: "project" },
        roles: [{ role: ProjectMembershipRole.NoAccess, isTemporary: false }],
        customRoleIds: new Map()
      })
    );
  });
});

describe("project template caps", () => {
  const setupTemplate = (template: {
    packedRoles: { slug: string }[];
    groups: { groupSlug: string; roles: string[] }[];
  }) => {
    const tx = { raw: vi.fn(), executionPromise: Promise.resolve() };
    const createProject = vi.fn().mockResolvedValue({ id: "project", orgId: "root" });
    const licenseService = new FakeLicenseService();
    const service = projectServiceFactory({
      orgDAL: { findOne: vi.fn().mockResolvedValue({ id: "root" }) },
      projectDAL: {
        countActiveByTypeInOrgTree: vi.fn().mockResolvedValue(0),
        transaction: vi.fn(<T>(cb: (trx: unknown) => Promise<T>) => cb(tx))
      },
      orgPermissionService: { getOrgPermission: vi.fn().mockResolvedValue({ cannot: () => false }) },
      licenseService,
      projectTemplateService: { getTemplateByName: vi.fn().mockResolvedValue({ name: "my-template", ...template }) },
      groupDAL: {
        find: vi
          .fn()
          .mockResolvedValue(template.groups.map(({ groupSlug }) => ({ id: `group-${groupSlug}`, slug: groupSlug })))
      },
      userDAL: { findUserEncKeyByUserId: vi.fn().mockResolvedValue({ id: "user" }) },
      projectManagementService: { within: () => ({ createProject }) }
    } as unknown as Parameters<typeof projectServiceFactory>[0]);

    const create = () =>
      service.createProject({
        actor: {
          principal: { type: ActorType.USER, id: "user" },
          org: { id: "root", rootOrgId: "root" }
        } as TActorContext,
        projectName: "Apollo",
        type: ProjectType.SecretManager,
        createDefaultEnvs: false,
        template: "my-template"
      });

    return { create, createProject, licenseService };
  };

  const onCloud = async (run: () => Promise<void>) => {
    config.isCloud = true;
    try {
      await run();
    } finally {
      config.isCloud = false;
    }
  };

  test("should refuse a template with more custom roles than the plan allows in a project", () =>
    onCloud(async () => {
      // Setup
      const { create, createProject, licenseService } = setupTemplate({
        packedRoles: [{ slug: "deployer" }, { slug: "auditor" }],
        groups: []
      });
      licenseService.setPlan("root", { platformProjectRolesPerProjectLimit: 1 });

      // Action
      const result = create();

      // Assert
      await expect(result).rejects.toThrow(
        "Project template 'my-template' has 2 custom roles, more than the 1 your plan allows in a project. Remove roles from the template or upgrade your plan."
      );
      expect(createProject).not.toHaveBeenCalled();
    }));

  test("should refuse a template that adds more groups than the plan allows in a project", () =>
    onCloud(async () => {
      // Setup
      const { create, createProject, licenseService } = setupTemplate({
        packedRoles: [],
        groups: [
          { groupSlug: "eng", roles: [ProjectMembershipRole.Viewer] },
          { groupSlug: "ops", roles: [ProjectMembershipRole.Member] }
        ]
      });
      licenseService.setPlan("root", { platformGroupMembershipsPerProjectLimit: 1 });

      // Action
      const result = create();

      // Assert
      await expect(result).rejects.toThrow(
        "Project template 'my-template' adds 2 groups, more than the 1 your plan allows in a project."
      );
      expect(createProject).not.toHaveBeenCalled();
    }));

  test("should not count a template group that project create would skip for having no known role", () =>
    onCloud(async () => {
      // Setup
      const { create, createProject, licenseService } = setupTemplate({
        packedRoles: [],
        groups: [
          { groupSlug: "eng", roles: [ProjectMembershipRole.Viewer] },
          { groupSlug: "ops", roles: ["missing"] }
        ]
      });
      licenseService.setPlan("root", { platformGroupMembershipsPerProjectLimit: 1 });

      // Action
      await create().catch(() => undefined);

      // Assert
      expect(createProject).toHaveBeenCalledOnce();
    }));
});

describe("restoring a project", () => {
  const setupRestore = () => {
    const tx = { raw: vi.fn(), executionPromise: Promise.resolve() };
    const restoreProject = vi.fn().mockResolvedValue({ id: "project", orgId: "root" });
    const appConnections = {
      countByProject: vi.fn().mockResolvedValue(0),
      countInOrgTree: vi.fn().mockResolvedValue(0)
    };
    const licenseService = new FakeLicenseService();
    const deleted = {
      id: "project",
      orgId: "root",
      name: "Apollo",
      slug: "apollo",
      type: ProjectType.SecretManager,
      deleteAfter: new Date(Date.now() + 24 * 60 * 60 * 1000)
    };
    const service = projectServiceFactory({
      projectDAL: {
        countActiveByTypeInOrgTree: vi.fn().mockResolvedValue(0),
        transaction: vi.fn(<T>(cb: (trx: unknown) => Promise<T>) => cb(tx))
      },
      licenseService,
      keyStore: { acquireLock: vi.fn().mockResolvedValue({ release: vi.fn() }) },
      dynamicSecretLeaseDAL: { findExpiredByProjectId: vi.fn().mockResolvedValue([]) },
      dynamicSecretQueueService: { unsetRestoredLeaseRevocation: vi.fn() },
      honeyTokenDAL: { countByProjectIdIncludingDeletedEnvironments: vi.fn().mockResolvedValue(0) },
      secretSyncDAL: { countByProjectId: vi.fn().mockResolvedValue(0) },
      appConnectionsService: { within: () => appConnections },
      projectManagementService: {
        findDeletedProject: vi.fn().mockResolvedValue(deleted),
        within: () => ({ restoreProject })
      }
    } as unknown as Parameters<typeof projectServiceFactory>[0]);

    const restore = () =>
      service.restoreProject({
        projectId: "project",
        actor: {
          principal: { type: ActorType.USER, id: "user" },
          org: { id: "root", rootOrgId: "root" }
        } as TActorContext
      } as Parameters<typeof service.restoreProject>[0]);

    return { restore, restoreProject, appConnections, licenseService };
  };

  test("should refuse a restore whose app connections would take the org past the cap", async () => {
    config.isCloud = true;
    try {
      // Setup
      const { restore, restoreProject, appConnections, licenseService } = setupRestore();
      licenseService.setPlan("root", { platformAppConnectionsPerOrgLimit: 5 });
      appConnections.countByProject.mockResolvedValue(2);
      appConnections.countInOrgTree.mockResolvedValue(4);

      // Action
      const result = restore();

      // Assert
      await expect(result).rejects.toThrow(
        "Restoring this project would bring your organization and its sub-organizations past the maximum of 5 app connections."
      );
      expect(appConnections.countInOrgTree).toHaveBeenCalledWith("root");
      expect(restoreProject).not.toHaveBeenCalled();
    } finally {
      config.isCloud = false;
    }
  });
});

describe("org-scoped product projects", () => {
  test("rejects creating PAM projects directly", async () => {
    const { service, projectDAL } = setup();

    await expect(
      service.createProject({
        actor: { principal: { type: ActorType.USER, id: "user" }, org: { id: "root" } } as TActorContext,
        projectName: "Managed",
        type: ProjectType.PAM
      })
    ).rejects.toThrow(RuleViolationError);

    expect(projectDAL.transaction).not.toHaveBeenCalled();
  });

  test("rejects a project template on an Agent Vault project", async () => {
    const { service, projectDAL } = setup();

    await expect(
      service.createProject({
        actor: { principal: { type: ActorType.USER, id: "user" }, org: { id: "root" } } as TActorContext,
        projectName: "Apollo",
        type: ProjectType.AgentVault,
        template: "my-template"
      })
    ).rejects.toThrow("Agent Vault projects don't use project templates");

    expect(projectDAL.transaction).not.toHaveBeenCalled();
  });
});

describe("internal Infrastructure Management product", () => {
  const createIacProject = (service: ReturnType<typeof setup>["service"]) =>
    service.createProject({
      actor: { principal: { type: ActorType.USER, id: "user" }, org: { id: "root" } } as TActorContext,
      projectName: "Platform",
      type: ProjectType.IacManagement
    });

  afterEach(() => {
    delete config.INTERNAL_INFRA_MANAGEMENT_ENABLED;
  });

  test("refuses an Infrastructure Management project while the internal flag is off", async () => {
    config.INTERNAL_INFRA_MANAGEMENT_ENABLED = false;
    const { service, orgDAL, projectDAL } = setup();

    await expect(createIacProject(service)).rejects.toThrow(
      "Infrastructure Management is not available on this instance."
    );

    expect(orgDAL.findOne).not.toHaveBeenCalled();
    expect(projectDAL.transaction).not.toHaveBeenCalled();
  });

  test("lets an Infrastructure Management project past the gate once the internal flag is on", async () => {
    config.INTERNAL_INFRA_MANAGEMENT_ENABLED = true;
    const { service, orgDAL } = setup();

    await createIacProject(service).catch(() => undefined);

    expect(orgDAL.findOne).toHaveBeenCalled();
  });

  test("keeps every other product unaffected by the flag", async () => {
    config.INTERNAL_INFRA_MANAGEMENT_ENABLED = false;
    const { service, orgDAL } = setup();

    await service
      .createProject({
        actor: { principal: { type: ActorType.USER, id: "user" }, org: { id: "root" } } as TActorContext,
        projectName: "Apollo",
        type: ProjectType.SecretManager
      })
      .catch(() => undefined);

    expect(orgDAL.findOne).toHaveBeenCalled();
  });
});

const actorContext = (type: ActorType.USER | ActorType.IDENTITY, id: string) =>
  ({ principal: { type, id }, org: { id: "org" } }) as TActorContext;

const searchActorId = "identity";

const setupCertificateSearch = async ({
  memberOf = [],
  readableApplications = [],
  productRules
}: {
  memberOf?: string[];
  readableApplications?: string[];
  productRules: Parameters<typeof Permission.fromRules>[0]["rules"];
}) => {
  const certificateDAL = {
    findWithPrivateKeyInfo: vi.fn<TCertificateDALFactory["findWithPrivateKeyInfo"]>().mockResolvedValue([]),
    countCertificatesInProject: vi.fn<TCertificateDALFactory["countCertificatesInProject"]>().mockResolvedValue(0)
  };
  const grantStore = new InMemoryGrantStore();
  const seed = new InMemoryGrantSeeder(grantStore);
  const applicationMembership = (identityId: string, projectId: string, resourceId: string, resourceType: string) =>
    seed.membership({
      scope: RESOURCE_SCOPE,
      orgId: "org",
      projectId,
      resourceType,
      resourceId,
      actor: { identityId }
    });
  await Promise.all(
    memberOf.map((applicationId) =>
      applicationMembership(searchActorId, "project", applicationId, ResourceType.CertificateApplication)
    )
  );
  // Memberships that must not count: another identity, another project, and another resource type.
  await Promise.all(
    ["app-a", "app-b"].flatMap((applicationId) => [
      applicationMembership("other-identity", "project", applicationId, ResourceType.CertificateApplication),
      applicationMembership(searchActorId, "other-project", applicationId, ResourceType.CertificateApplication),
      applicationMembership(searchActorId, "project", applicationId, ResourceType.Signer)
    ])
  );
  const actorGrantsService = new FakeActorGrantsService(grantStore);
  const listResourceMemberships = vi.spyOn(actorGrantsService, "listResourceMemberships");
  const applicationPermissionService = {
    getApplicationPermission: vi.fn(async ({ applicationId }: { applicationId: string }) =>
      Permission.fromRules({
        rules: readableApplications.includes(applicationId) ? applicationAuditorPermissions : []
      })
    )
  };
  const projectPermissionService = {
    getProjectPermission: vi.fn().mockResolvedValue(Permission.fromRules({ rules: productRules }))
  };
  const service = projectServiceFactory({
    projectDAL: { findProjectByFilter: vi.fn().mockResolvedValue({ id: "project" }) },
    applicationPermissionService,
    projectPermissionService,
    actorGrantsService,
    certificateDAL,
    licenseService: new FakeLicenseService()
  } as unknown as Parameters<typeof projectServiceFactory>[0]);

  return { service, certificateDAL, listResourceMemberships, applicationPermissionService, projectPermissionService };
};

describe("certificate search with current status", () => {
  test("derives each status and reads rows and count at the same instant", async () => {
    const past = new Date(Date.now() - 86_400_000);
    const future = new Date(Date.now() + 86_400_000);
    const { service, certificateDAL } = await setupCertificateSearch({
      productRules: [{ action: "manage", subject: "all" }]
    });
    certificateDAL.findWithPrivateKeyInfo.mockResolvedValue([
      { id: "expired", status: CertStatus.ACTIVE, notAfter: past, deletedAt: null },
      { id: "active", status: CertStatus.ACTIVE, notAfter: future, deletedAt: null },
      { id: "deleted", status: CertStatus.ACTIVE, notAfter: future, deletedAt: past }
    ] as never);
    certificateDAL.countCertificatesInProject.mockResolvedValue(3);

    const result = await service.searchCertificatesWithCurrentStatus({
      filter: { type: ProjectFilterType.ID, projectId: "project" },
      offset: 0,
      limit: 25,
      actor: actorContext(ActorType.USER, "user"),
      sortBy: "status",
      authorizeByApplicationRoles: true
    });

    expect(result.certificates.map(({ id, status }) => ({ id, status }))).toEqual([
      { id: "expired", status: CertStatus.EXPIRED },
      { id: "active", status: CertStatus.ACTIVE },
      { id: "deleted", status: CertStatus.DELETED }
    ]);
    expect(result.totalCount).toBe(3);

    const [, listOptions] = certificateDAL.findWithPrivateKeyInfo.mock.calls[0];
    expect(listOptions?.sortByCurrentStatus).toBe(true);
    expect(listOptions?.statusAt).toBeInstanceOf(Date);
    expect(certificateDAL.countCertificatesInProject.mock.calls[0][2]).toBe(listOptions?.statusAt);
  });
});

describe("certificate search scoped to applications", () => {
  const readCertificates = [
    { action: ProjectPermissionCertificateActions.Read, subject: ProjectPermissionSub.Certificates }
  ];

  const setupSearch = async (options: Parameters<typeof setupCertificateSearch>[0]) => {
    const { service, certificateDAL, listResourceMemberships, applicationPermissionService, projectPermissionService } =
      await setupCertificateSearch(options);

    const request = (applicationIds?: string[]): TListProjectCertsDTO => ({
      filter: { type: ProjectFilterType.ID, projectId: "project" },
      offset: 0,
      limit: 25,
      actor: actorContext(ActorType.IDENTITY, searchActorId),
      applicationIds
    });
    const search = (applicationIds?: string[]) =>
      service.searchCertificatesWithCurrentStatus({ ...request(applicationIds), authorizeByApplicationRoles: true });
    const list = (applicationIds?: string[]) => service.listProjectCertificates(request(applicationIds));
    const searchedWith = () => {
      const [filters, , permissionFilters] = certificateDAL.findWithPrivateKeyInfo.mock.calls[0];
      return { applicationIds: filters.applicationIds, permissionFilters };
    };

    return {
      search,
      list,
      searchedWith,
      certificateDAL,
      listResourceMemberships,
      applicationPermissionService,
      projectPermissionService
    };
  };

  test("allows a caller who can read certificates in every listed application without product-level Read", async () => {
    const { search, searchedWith, applicationPermissionService, projectPermissionService } = await setupSearch({
      memberOf: ["app-a", "app-b"],
      readableApplications: ["app-a", "app-b"],
      productRules: []
    });

    await search(["app-a", "app-b"]);

    expect(projectPermissionService.getProjectPermission).not.toHaveBeenCalled();
    expect(applicationPermissionService.getApplicationPermission).toHaveBeenCalledTimes(2);
    expect(searchedWith()).toEqual({ applicationIds: ["app-a", "app-b"], permissionFilters: undefined });
  });

  test("checks one application's permission at a time", async () => {
    const { search, applicationPermissionService } = await setupSearch({
      memberOf: ["app-a", "app-b"],
      readableApplications: ["app-a", "app-b"],
      productRules: []
    });
    const check = applicationPermissionService.getApplicationPermission.getMockImplementation()!;
    let firstDone = false;
    let secondStartedAfterFirst = false;
    applicationPermissionService.getApplicationPermission
      .mockImplementationOnce(async (args) => {
        const result = await check(args);
        firstDone = true;
        return result;
      })
      .mockImplementationOnce(async (args) => {
        secondStartedAfterFirst = firstDone;
        return check(args);
      });

    await search(["app-a", "app-b"]);

    expect(applicationPermissionService.getApplicationPermission).toHaveBeenCalledTimes(2);
    expect(secondStartedAfterFirst).toBe(true);
  });

  test("matches application IDs in any case", async () => {
    const { search, applicationPermissionService, projectPermissionService } = await setupSearch({
      memberOf: ["app-a"],
      readableApplications: ["app-a"],
      productRules: []
    });

    await search(["APP-A", "app-a"]);

    expect(projectPermissionService.getProjectPermission).not.toHaveBeenCalled();
    expect(applicationPermissionService.getApplicationPermission).toHaveBeenCalledOnce();
  });

  test("lets application Read take precedence over a product role limited by conditions", async () => {
    const { search, searchedWith, projectPermissionService } = await setupSearch({
      memberOf: ["app-a"],
      readableApplications: ["app-a"],
      productRules: [{ ...readCertificates[0], conditions: { commonName: "a.example.com" } }]
    });

    await search(["app-a"]);

    expect(projectPermissionService.getProjectPermission).not.toHaveBeenCalled();
    expect(searchedWith().permissionFilters).toBeUndefined();
  });

  test("rejects the whole request when one application's role doesn't grant certificate Read", async () => {
    const { search, certificateDAL } = await setupSearch({
      memberOf: ["app-a", "app-b"],
      readableApplications: ["app-a"],
      productRules: []
    });

    await expect(search(["app-a", "app-b"])).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(certificateDAL.findWithPrivateKeyInfo).not.toHaveBeenCalled();
  });

  test("rejects without per-application checks when the caller isn't a member of a listed application", async () => {
    const { search, certificateDAL, applicationPermissionService } = await setupSearch({
      memberOf: ["app-a"],
      readableApplications: ["app-a"],
      productRules: []
    });

    await expect(search(["app-a", "app-b"])).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(applicationPermissionService.getApplicationPermission).not.toHaveBeenCalled();
    expect(certificateDAL.findWithPrivateKeyInfo).not.toHaveBeenCalled();
  });

  test("falls back to product-level Read for applications the caller isn't a member of", async () => {
    const { search, searchedWith, applicationPermissionService, projectPermissionService } = await setupSearch({
      memberOf: ["app-a"],
      readableApplications: ["app-a"],
      productRules: readCertificates
    });

    await search(["app-a", "app-b"]);

    expect(applicationPermissionService.getApplicationPermission).not.toHaveBeenCalled();
    expect(projectPermissionService.getProjectPermission).toHaveBeenCalledOnce();
    expect(searchedWith()).toEqual({
      applicationIds: ["app-a", "app-b"],
      permissionFilters: { allowRules: [], forbidRules: [] }
    });
  });

  test("falls back to product-level Read, with its conditions, when an application denies the caller", async () => {
    const { search, searchedWith, certificateDAL, applicationPermissionService, projectPermissionService } =
      await setupSearch({
        memberOf: ["app-a", "app-b"],
        readableApplications: ["app-a"],
        productRules: [{ ...readCertificates[0], conditions: { commonName: "a.example.com" } }]
      });
    const check = applicationPermissionService.getApplicationPermission.getMockImplementation()!;
    applicationPermissionService.getApplicationPermission.mockImplementation(async (args) => {
      if (args.applicationId === "app-b") throw new PermissionDeniedError({ message: "Not a member" });
      return check(args);
    });

    await search(["app-a", "app-b"]);

    expect(applicationPermissionService.getApplicationPermission).toHaveBeenCalledTimes(2);
    expect(projectPermissionService.getProjectPermission).toHaveBeenCalledOnce();
    const { applicationIds, permissionFilters } = searchedWith();
    expect(applicationIds).toEqual(["app-a", "app-b"]);
    expect(permissionFilters).toEqual({
      allowRules: [{ commonName: [{ operator: "=", value: "a.example.com", isPattern: false, isInverted: false }] }],
      forbidRules: []
    });
    expect(certificateDAL.countCertificatesInProject.mock.calls[0][1]).toBe(permissionFilters);
  });

  test("fails the search when an application check fails for a reason other than permission", async () => {
    const { search, certificateDAL, applicationPermissionService, projectPermissionService } = await setupSearch({
      memberOf: ["app-a"],
      readableApplications: ["app-a"],
      productRules: readCertificates
    });
    const failure = new Error("connection lost");
    applicationPermissionService.getApplicationPermission.mockRejectedValue(failure);

    await expect(search(["app-a"])).rejects.toBe(failure);
    expect(projectPermissionService.getProjectPermission).not.toHaveBeenCalled();
    expect(certificateDAL.findWithPrivateKeyInfo).not.toHaveBeenCalled();
  });

  test("keeps product-level Read on the project certificate listing, which doesn't bound applicationIds", async () => {
    const { list, listResourceMemberships, applicationPermissionService } = await setupSearch({
      memberOf: ["app-a"],
      readableApplications: ["app-a"],
      productRules: []
    });

    await expect(list(["app-a"])).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(listResourceMemberships).not.toHaveBeenCalled();
    expect(applicationPermissionService.getApplicationPermission).not.toHaveBeenCalled();
  });

  test.each([{ productRead: true }, { productRead: false }])(
    "uses only product-level Read without applicationIds (product Read: $productRead)",
    async ({ productRead }) => {
      const { search, listResourceMemberships, applicationPermissionService } = await setupSearch({
        memberOf: ["app-a"],
        readableApplications: ["app-a"],
        productRules: productRead ? readCertificates : []
      });

      if (productRead) {
        await expect(search()).resolves.toEqual({ certificates: [], totalCount: 0 });
      } else {
        await expect(search()).rejects.toBeInstanceOf(PermissionDeniedError);
      }
      expect(listResourceMemberships).not.toHaveBeenCalled();
      expect(applicationPermissionService.getApplicationPermission).not.toHaveBeenCalled();
    }
  );
});
