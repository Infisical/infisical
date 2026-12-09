import { Knex } from "knex";

import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { BadRequestError } from "@app/lib/errors";
import { getResourceLimits } from "@app/lib/resource-limits";

import { assertEnvironmentFolderCapacity } from "./secret-folder-limit";

const config = { isCloud: true };

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => config
}));

const ORG_ID = "org-1";
const ENV_ID = "env-1";
const tx = {} as Knex;

const limitsFor = async (cap: number | null) =>
  getResourceLimits(new FakeLicenseService().setPlan(ORG_ID, { secretsFoldersPerEnvironmentLimit: cap }), ORG_ID);

describe("assertEnvironmentFolderCapacity", () => {
  beforeEach(() => {
    config.isCloud = true;
  });

  test("does not count when the plan has no cap", async () => {
    const countByEnvId = vi.fn();

    await assertEnvironmentFolderCapacity({
      resourceLimits: await limitsFor(null),
      folderDAL: { countByEnvId },
      envId: ENV_ID,
      environment: "prod",
      tx
    });

    expect(countByEnvId).not.toHaveBeenCalled();
  });

  test("allows a folder that lands on the cap and refuses the one past it", async () => {
    const countByEnvId = vi.fn().mockResolvedValue(2);
    const resourceLimits = await limitsFor(3);

    await expect(
      assertEnvironmentFolderCapacity({
        resourceLimits,
        folderDAL: { countByEnvId },
        envId: ENV_ID,
        environment: "prod",
        tx
      })
    ).resolves.toBeUndefined();

    await expect(
      assertEnvironmentFolderCapacity({
        resourceLimits,
        folderDAL: { countByEnvId: vi.fn().mockResolvedValue(3) },
        envId: ENV_ID,
        environment: "prod",
        tx
      })
    ).rejects.toThrow(BadRequestError);
    await expect(
      assertEnvironmentFolderCapacity({
        resourceLimits,
        folderDAL: { countByEnvId: vi.fn().mockResolvedValue(3) },
        envId: ENV_ID,
        environment: "prod",
        tx
      })
    ).rejects.toThrow(
      "Environment 'prod' already has the maximum of 3 folders. Delete folders you no longer use before creating another."
    );
  });

  test("refuses a batch that would cross the cap", async () => {
    const resourceLimits = await limitsFor(5);

    await expect(
      assertEnvironmentFolderCapacity({
        resourceLimits,
        folderDAL: { countByEnvId: vi.fn().mockResolvedValue(4) },
        envId: ENV_ID,
        environment: "staging",
        adding: 3,
        tx
      })
    ).rejects.toThrow(
      "Creating 3 folders would take environment 'staging' past the maximum of 5 folders. Delete folders you no longer use before creating more."
    );
  });

  test("allows a replacement that deletes a folder this same transaction still holds", async () => {
    const countByEnvId = vi.fn().mockResolvedValue(2);

    await expect(
      assertEnvironmentFolderCapacity({
        resourceLimits: await limitsFor(2),
        folderDAL: { countByEnvId },
        envId: ENV_ID,
        environment: "dev",
        freeing: 1,
        tx
      })
    ).resolves.toBeUndefined();

    await expect(
      assertEnvironmentFolderCapacity({
        resourceLimits: await limitsFor(2),
        folderDAL: { countByEnvId },
        envId: ENV_ID,
        environment: "dev",
        tx
      })
    ).rejects.toThrow("maximum of 2");
  });

  test("reuses a count the caller is keeping for this transaction", async () => {
    const countByEnvId = vi.fn().mockResolvedValue(1);
    const counted = new Map<string, number>();
    const resourceLimits = await limitsFor(3);

    await assertEnvironmentFolderCapacity({
      resourceLimits,
      folderDAL: { countByEnvId },
      envId: ENV_ID,
      environment: "dev",
      counted,
      tx
    });
    await assertEnvironmentFolderCapacity({
      resourceLimits,
      folderDAL: { countByEnvId },
      envId: ENV_ID,
      environment: "dev",
      counted,
      tx
    });

    expect(countByEnvId).toHaveBeenCalledTimes(1);
    expect(counted.get(ENV_ID)).toBe(3);
  });

  test("counts inside the caller's transaction", async () => {
    const countByEnvId = vi.fn().mockResolvedValue(0);

    await assertEnvironmentFolderCapacity({
      resourceLimits: await limitsFor(10),
      folderDAL: { countByEnvId },
      envId: ENV_ID,
      environment: "dev",
      tx
    });

    expect(countByEnvId).toHaveBeenCalledWith(ENV_ID, tx);
  });
});
