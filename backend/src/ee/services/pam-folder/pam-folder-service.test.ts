import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { BadRequestError } from "@app/lib/errors";

import { pamFolderServiceFactory } from "./pam-folder-service";

const config = { isCloud: true };

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => config
}));

const ORG_ID = "org-1";
const PROJECT_ID = "project-1";
const actor = {
  principal: { type: "user", id: "user-1" },
  org: { id: ORG_ID, rootOrgId: ORG_ID }
};

const setup = (cap: number | null | undefined, used: number) => {
  const pamFolderDAL = {
    countInOrgTree: vi.fn().mockResolvedValue(used),
    transaction: vi.fn(async (cb: (tx: unknown) => Promise<unknown>) => cb({})),
    create: vi.fn().mockResolvedValue({ id: "folder-1", projectId: PROJECT_ID, name: "ops" })
  };
  const service = pamFolderServiceFactory({
    pamFolderDAL,
    membershipDAL: { create: vi.fn().mockResolvedValue({ id: "membership-1" }) },
    membershipRoleDAL: { create: vi.fn() },
    projectPermissionService: {
      getProjectPermission: vi.fn().mockResolvedValue({ hasRole: () => true })
    },
    licenseService: new FakeLicenseService().setPlan(ORG_ID, { pamFoldersPerOrgLimit: cap })
  } as never);
  return {
    pamFolderDAL,
    create: () => service.create({ projectId: PROJECT_ID, name: "ops", actor } as never)
  };
};

describe("PAM folder count cap", () => {
  beforeEach(() => {
    config.isCloud = true;
  });

  test("creates a folder while the org tree is under its cap", async () => {
    const { create, pamFolderDAL } = setup(2, 1);
    await expect(create()).resolves.toMatchObject({ id: "folder-1" });
    expect(pamFolderDAL.countInOrgTree).toHaveBeenCalledWith(ORG_ID);
  });

  test("refuses a folder once the org tree is at its cap", async () => {
    const { create, pamFolderDAL } = setup(2, 2);
    await expect(create()).rejects.toThrow(BadRequestError);
    await expect(create()).rejects.toThrow(/maximum of 2 PAM folders/);
    expect(pamFolderDAL.create).not.toHaveBeenCalled();
  });

  test("skips the count when the plan sets no cap", async () => {
    const { create, pamFolderDAL } = setup(undefined, 1_000_000);
    await expect(create()).resolves.toBeDefined();
    expect(pamFolderDAL.countInOrgTree).not.toHaveBeenCalled();
  });

  test("never caps self-hosted instances", async () => {
    config.isCloud = false;
    const { create, pamFolderDAL } = setup(1, 1_000_000);
    await expect(create()).resolves.toBeDefined();
    expect(pamFolderDAL.countInOrgTree).not.toHaveBeenCalled();
  });
});
