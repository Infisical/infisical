import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { ActorType } from "@app/lib/auth/actor-types";

import { pamAccessApprovalResourceFactory } from "../pam-access-request/pam-access-approval-resource";
import { pamAccountTemplateServiceFactory } from "../pam-account-template/pam-account-template-service";
import { pamAccountServiceFactory } from "../pam-account/pam-account-service";
import { pamDiscoverySourceServiceFactory } from "../pam-discovery/pam-discovery-source-service";
import { pamSessionServiceFactory } from "../pam-session/pam-session-service";
import { PamAccountType } from "./pam-enums";

const config = vi.hoisted(() => ({ isCloud: true }));

vi.mock("@app/lib/config/env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@app/lib/config/env")>();
  return { ...actual, getConfig: () => ({ ...actual.getConfig(), isCloud: config.isCloud }) };
});
vi.mock("@app/lib/logger", () => ({ logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() } }));

const ORG_ID = "org-1";
const ROOT_ORG_ID = "root-org-1";
const PROJECT_ID = "project-1";
const FOLDER_ID = "folder-1";
const actor = {
  principal: { type: ActorType.USER, id: "user-1" },
  org: { id: ORG_ID, rootOrgId: ROOT_ORG_ID }
};
const adminPermission = { getProjectPermission: vi.fn().mockResolvedValue({ hasRole: () => true }) };
const allowAll = { assert: () => undefined };

const licenseWith = (plan: Record<string, number | null | undefined>) => new FakeLicenseService().setPlan(ORG_ID, plan);

const isCapError = (err: unknown) => (err as { name?: string })?.name === "ResourceLimitExceeded";

// The paths below stop on a later, unrelated stub once the cap passes; only the cap decision matters here.
const settle = async (promise: Promise<unknown>) => {
  try {
    await promise;
    return null;
  } catch (err) {
    return err;
  }
};

beforeEach(() => {
  config.isCloud = true;
});

describe("PAM account template cap", () => {
  const setup = (cap: number | null | undefined, used: number) => {
    const pamAccountTemplateDAL = { countInOrgTree: vi.fn().mockResolvedValue(used), create: vi.fn() };
    const service = pamAccountTemplateServiceFactory({
      pamAccountTemplateDAL,
      projectPermissionService: adminPermission,
      licenseService: licenseWith({ pamAccountTemplatesPerOrgLimit: cap })
    } as never);
    const create = () =>
      service.create({ projectId: PROJECT_ID, name: "ops", type: PamAccountType.Postgres, actor } as never);
    return { create, pamAccountTemplateDAL };
  };

  test("counts the whole org tree and refuses at the cap", async () => {
    const { create, pamAccountTemplateDAL } = setup(16, 16);
    const err = await settle(create());
    expect(isCapError(err)).toBe(true);
    expect(pamAccountTemplateDAL.countInOrgTree).toHaveBeenCalledWith(ROOT_ORG_ID);
    expect(pamAccountTemplateDAL.create).not.toHaveBeenCalled();
  });

  test("passes the cap below it", async () => {
    const { create, pamAccountTemplateDAL } = setup(16, 15);
    expect(isCapError(await settle(create()))).toBe(false);
    expect(pamAccountTemplateDAL.countInOrgTree).toHaveBeenCalled();
  });

  test("skips the count with no plan cap or on self-hosted", async () => {
    const noCap = setup(undefined, 100);
    expect(isCapError(await settle(noCap.create()))).toBe(false);
    expect(noCap.pamAccountTemplateDAL.countInOrgTree).not.toHaveBeenCalled();

    config.isCloud = false;
    const selfHosted = setup(1, 100);
    expect(isCapError(await settle(selfHosted.create()))).toBe(false);
    expect(selfHosted.pamAccountTemplateDAL.countInOrgTree).not.toHaveBeenCalled();
  });
});

describe("PAM discovery source cap", () => {
  const setup = (cap: number | null | undefined, used: number) => {
    const pamDiscoverySourceDAL = { countInOrgTree: vi.fn().mockResolvedValue(used), create: vi.fn() };
    const service = pamDiscoverySourceServiceFactory({
      pamDiscoverySourceDAL,
      projectPermissionService: adminPermission,
      licenseService: licenseWith({ pamDiscoverySourcesPerOrgLimit: cap })
    } as never);
    const create = () =>
      service.create({
        projectId: PROJECT_ID,
        discoveryType: "postgres",
        name: "scan",
        credentialAccountId: "cred-1",
        configuration: {},
        actor
      } as never);
    return { create, pamDiscoverySourceDAL };
  };

  test("counts the whole org tree and refuses at the cap", async () => {
    const { create, pamDiscoverySourceDAL } = setup(3, 3);
    expect(isCapError(await settle(create()))).toBe(true);
    expect(pamDiscoverySourceDAL.countInOrgTree).toHaveBeenCalledWith(ROOT_ORG_ID);
    expect(pamDiscoverySourceDAL.create).not.toHaveBeenCalled();
  });

  test("passes the cap below it and skips the count with no plan cap", async () => {
    const below = setup(3, 2);
    expect(isCapError(await settle(below.create()))).toBe(false);
    expect(below.pamDiscoverySourceDAL.countInOrgTree).toHaveBeenCalled();
    const noCap = setup(null, 100);
    expect(isCapError(await settle(noCap.create()))).toBe(false);
    expect(noCap.pamDiscoverySourceDAL.countInOrgTree).not.toHaveBeenCalled();
  });
});

describe("PAM accounts per folder cap", () => {
  const setup = (cap: number | null | undefined, used: number) => {
    const pamFolderDAL = {
      findById: vi.fn(async (id: string) => ({ id, name: `folder-${id}`, projectId: PROJECT_ID })),
      countAccountsByFolderId: vi.fn().mockResolvedValue(used)
    };
    const pamAccountDAL = {
      countByOrgId: vi.fn().mockResolvedValue(0),
      findByIdWithDetails: vi.fn().mockResolvedValue({
        id: "account-1",
        projectId: PROJECT_ID,
        folderId: "folder-old",
        accountType: PamAccountType.Postgres
      }),
      create: vi.fn(),
      updateById: vi.fn()
    };
    const service = pamAccountServiceFactory({
      pamFolderDAL,
      pamAccountDAL,
      pamAccountTemplateDAL: { findById: vi.fn().mockResolvedValue(undefined) },
      pamPermissionService: {
        getPamPermission: vi.fn().mockResolvedValue(allowAll),
        assertAccountAccess: vi.fn().mockResolvedValue(undefined)
      },
      licenseService: licenseWith({ pamAccountsPerFolderLimit: cap })
    } as never);
    const create = () =>
      service.create({
        projectId: PROJECT_ID,
        accountType: PamAccountType.Postgres,
        name: "db",
        folderId: FOLDER_ID,
        templateId: "template-1",
        connectionDetails: {},
        credentials: {},
        actor
      } as never);
    const moveIntoFolder = () =>
      service.update({
        accountId: "account-1",
        projectId: PROJECT_ID,
        accountType: PamAccountType.Postgres,
        folderId: FOLDER_ID,
        actor
      } as never);
    return { create, moveIntoFolder, pamFolderDAL, pamAccountDAL };
  };

  test("refuses a new account in a full folder", async () => {
    const { create, pamFolderDAL, pamAccountDAL } = setup(5, 5);
    expect(isCapError(await settle(create()))).toBe(true);
    expect(pamFolderDAL.countAccountsByFolderId).toHaveBeenCalledWith(FOLDER_ID);
    expect(pamAccountDAL.create).not.toHaveBeenCalled();
  });

  test("refuses moving an account into a full folder", async () => {
    const { moveIntoFolder, pamAccountDAL } = setup(5, 5);
    expect(isCapError(await settle(moveIntoFolder()))).toBe(true);
    expect(pamAccountDAL.updateById).not.toHaveBeenCalled();
  });

  test("passes below the cap and skips the count with no plan cap", async () => {
    const belowCreate = setup(5, 4);
    expect(isCapError(await settle(belowCreate.create()))).toBe(false);
    expect(belowCreate.pamFolderDAL.countAccountsByFolderId).toHaveBeenCalled();
    const belowMove = setup(5, 4);
    expect(isCapError(await settle(belowMove.moveIntoFolder()))).toBe(false);
    expect(belowMove.pamFolderDAL.countAccountsByFolderId).toHaveBeenCalled();
    const noCap = setup(undefined, 100);
    expect(isCapError(await settle(noCap.create()))).toBe(false);
    expect(noCap.pamFolderDAL.countAccountsByFolderId).not.toHaveBeenCalled();
  });
});

describe("PAM discovery import caps", () => {
  const setup = ({
    folderCap,
    folderUsed,
    accountsCap,
    orgAccounts = 0,
    imported = []
  }: {
    folderCap?: number;
    folderUsed: number;
    accountsCap?: number;
    orgAccounts?: number;
    imported?: string[];
  }) => {
    const pamAccountService = { create: vi.fn(async () => ({ id: "account-new" })) };
    const service = pamDiscoverySourceServiceFactory({
      kmsDataKeyService: {
        createCipherPairWithDataKey: vi.fn(async () => ({ decryptor: () => Buffer.from("{}") }))
      },
      pamAccountDependencyDAL: { backfillImported: vi.fn() },
      pamDiscoverySourceDAL: { findById: vi.fn().mockResolvedValue({ id: "source-1", projectId: PROJECT_ID }) },
      pamFolderDAL: {
        findById: vi.fn().mockResolvedValue({ id: FOLDER_ID, projectId: PROJECT_ID }),
        countAccountsByFolderId: vi.fn().mockResolvedValue(folderUsed)
      },
      pamDiscoveredAccountDAL: {
        find: vi.fn().mockResolvedValue(imported.map((id) => ({ id, importedAccountId: `account-${id}` }))),
        findById: vi.fn(async (id: string) => ({
          id,
          discoverySourceId: "source-1",
          accountType: "postgres",
          name: id,
          encryptedDetails: Buffer.from("{}"),
          importedAccountId: imported.includes(id) ? `account-${id}` : null
        })),
        updateById: vi.fn()
      },
      pamAccountDAL: { countByOrgId: vi.fn().mockResolvedValue(orgAccounts) },
      pamAccountService,
      projectPermissionService: adminPermission,
      pamPermissionService: { getPamPermission: vi.fn().mockResolvedValue(allowAll) },
      licenseService: licenseWith({ pamAccountsPerFolderLimit: folderCap, maxPamAccounts: accountsCap })
    } as never);
    const importAccounts = (ids: string[]) =>
      service.importAccounts({
        projectId: PROJECT_ID,
        sourceId: "source-1",
        folderId: FOLDER_ID,
        accounts: ids.map((id) => ({ discoveredAccountId: id, templateId: "template-1" })),
        actor
      } as never);
    return { importAccounts, pamAccountService };
  };

  test("imports up to the room left in the folder and reports the rest", async () => {
    const { importAccounts, pamAccountService } = setup({ folderCap: 5, folderUsed: 3 });
    const { results } = await importAccounts(["a", "b", "c"]);
    expect(pamAccountService.create).toHaveBeenCalledTimes(2);
    expect(results[2]).toMatchObject({ discoveredAccountId: "c", status: "error" });
    expect(results[2].message).toContain("maximum of 5 accounts");
  });

  test("does not count accounts the batch already imported", async () => {
    const { importAccounts } = setup({ folderCap: 5, folderUsed: 5, imported: ["a", "b"] });
    const { results } = await importAccounts(["a", "b"]);
    expect(results.every((r) => !r.message?.includes("maximum"))).toBe(true);
  });

  test("imports a repeated discovered account once", async () => {
    const { importAccounts, pamAccountService } = setup({ folderCap: 5, folderUsed: 4 });
    const { results } = await importAccounts(["a", "a"]);
    expect(pamAccountService.create).toHaveBeenCalledTimes(1);
    expect(results[1]).toMatchObject({ discoveredAccountId: "a", status: "error" });
  });

  test("checks the paid account limit against the whole batch", async () => {
    const { importAccounts, pamAccountService } = setup({ folderUsed: 0, accountsCap: 41, orgAccounts: 39 });
    const { results } = await importAccounts(["a", "b", "c"]);
    expect(pamAccountService.create).toHaveBeenCalledTimes(2);
    expect(results[2]).toMatchObject({ discoveredAccountId: "c", status: "error" });
    expect(results[2].message).toContain("plan limit reached");
  });
});

describe("PAM CLI sessions per user cap", () => {
  const setup = (cap: number | null | undefined, used: number) => {
    const pamSessionDAL = { countLiveCliSessionsForActor: vi.fn().mockResolvedValue(used), create: vi.fn() };
    const service = pamSessionServiceFactory({
      pamSessionDAL,
      pamFolderDAL: { findOne: vi.fn().mockResolvedValue({ id: FOLDER_ID }) },
      pamAccountDAL: {
        findOne: vi.fn().mockResolvedValue({ id: "account-1" }),
        findByIdWithDetails: vi.fn().mockResolvedValue({
          id: "account-1",
          folderId: FOLDER_ID,
          projectId: PROJECT_ID,
          accountType: PamAccountType.Postgres,
          templatePolicies: {},
          templateSettings: { recordingStorageBackend: "aws-s3" },
          recordingConnectionId: "conn-1",
          settingsOverrides: { recordingS3Config: { bucket: "b" } }
        })
      },
      pamPermissionService: { assertAccountAccess: vi.fn().mockResolvedValue(undefined) },
      licenseService: licenseWith({ pamCliSessionsPerUserLimit: cap })
    } as never);
    const launch = (accessMethod?: string) =>
      service.access({
        path: "ops/db",
        projectId: PROJECT_ID,
        actor,
        actorEmail: "user@example.com",
        actorName: "User",
        actorIp: "127.0.0.1",
        actorUserAgent: "infisical-cli/0.50.0",
        accessMethod
      } as never);
    return { launch, pamSessionDAL };
  };

  test("refuses a launch once the user holds the cap across the org tree", async () => {
    const { launch, pamSessionDAL } = setup(3, 3);
    expect(isCapError(await settle(launch()))).toBe(true);
    expect(pamSessionDAL.countLiveCliSessionsForActor).toHaveBeenCalledWith({ userId: "user-1" }, ROOT_ORG_ID);
    expect(pamSessionDAL.create).not.toHaveBeenCalled();
  });

  test("applies to a gateway launch that asks for the web access method", async () => {
    const { launch } = setup(3, 3);
    expect(isCapError(await settle(launch("web")))).toBe(true);
  });

  test("passes below the cap and skips the count with no plan cap", async () => {
    const below = setup(3, 2);
    expect(isCapError(await settle(below.launch()))).toBe(false);
    expect(below.pamSessionDAL.countLiveCliSessionsForActor).toHaveBeenCalled();
    const noCap = setup(undefined, 100);
    expect(isCapError(await settle(noCap.launch()))).toBe(false);
    expect(noCap.pamSessionDAL.countLiveCliSessionsForActor).not.toHaveBeenCalled();
  });
});

describe("PAM pending access requests per user cap", () => {
  const setup = (cap: number | null | undefined, used: number) => {
    const pamAccountDAL = { countPendingAccessRequestsInOrgTree: vi.fn().mockResolvedValue(used) };
    const { assertCanCreatePendingRequest } = pamAccessApprovalResourceFactory({
      pamAccountDAL,
      licenseService: licenseWith({ pamPendingAccessRequestsPerUserLimit: cap })
    } as never);
    const check = (skipsApproverNotification = false) =>
      assertCanCreatePendingRequest!({
        projectId: PROJECT_ID,
        requestData: {} as never,
        actor: { id: "user-1", type: ActorType.USER, orgId: ORG_ID, org: actor.org } as never,
        skipsApproverNotification
      });
    return { check, pamAccountDAL };
  };

  test("counts the requester's pending requests across the org tree and refuses at the cap", async () => {
    const { check, pamAccountDAL } = setup(2, 2);
    expect(isCapError(await settle(check()))).toBe(true);
    expect(pamAccountDAL.countPendingAccessRequestsInOrgTree).toHaveBeenCalledWith(ROOT_ORG_ID, {
      requesterId: "user-1"
    });
  });

  test("never blocks break-glass, which skips approver notification", async () => {
    const { check, pamAccountDAL } = setup(2, 2);
    await expect(check(true)).resolves.toBeUndefined();
    expect(pamAccountDAL.countPendingAccessRequestsInOrgTree).not.toHaveBeenCalled();
  });

  test("passes below the cap and skips the count with no plan cap", async () => {
    await expect(setup(2, 1).check()).resolves.toBeUndefined();
    const noCap = setup(undefined, 100);
    await expect(noCap.check()).resolves.toBeUndefined();
    expect(noCap.pamAccountDAL.countPendingAccessRequestsInOrgTree).not.toHaveBeenCalled();
  });
});
