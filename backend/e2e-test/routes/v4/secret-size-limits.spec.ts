import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { TableName } from "@app/db/schemas";

import { createIsolatedOrgAndProject } from "../../testUtils/fixtures";
import { createFolder } from "../../testUtils/folders";

// The default limits (SECRET_VALUE_MAX_BYTES 64 KB, SECRET_FOLDER_MAX_BYTES 1 MB). The update and rollback checks run
// after their writes and rely on the transaction rolling back, so these run against the real database and assert
// that nothing a refused request wrote is left behind.
const VALUE_MAX = 65_536;
const FOLDER_MAX = 1_048_576;

const value = (bytes: number) => "a".repeat(bytes);

describe("Secret size limits", () => {
  let projectId: string;
  let authToken: string;
  let cleanup: () => Promise<void>;
  let folderId: string;

  const secretRequest = (method: "POST" | "PATCH" | "DELETE", key: string, body: Record<string, unknown> = {}) =>
    testServer.inject({
      method,
      url: `/api/v4/secrets/${key}`,
      headers: { authorization: `Bearer ${authToken}` },
      body: { projectId, environment: "dev", secretPath: "/limits", ...body }
    });

  const readValue = async (key: string) => {
    const res = await testServer.inject({
      method: "GET",
      url: `/api/v4/secrets/${key}`,
      headers: { authorization: `Bearer ${authToken}` },
      query: { projectId, environment: "dev", secretPath: "/limits", viewSecretValue: "true" }
    });
    return res.statusCode === 200 ? (res.json().secret.secretValue as string) : undefined;
  };

  const folderRows = async () => {
    const [secrets, versions, commits] = await Promise.all([
      testDb(TableName.SecretV2).where({ folderId }).count({ count: "*" }),
      testDb(TableName.SecretVersionV2).where({ folderId }).count({ count: "*" }),
      testDb(TableName.FolderCommit).where({ folderId }).count({ count: "*" })
    ]);
    return {
      secrets: Number(secrets[0]?.count),
      versions: Number(versions[0]?.count),
      commits: Number(commits[0]?.count)
    };
  };

  // 15 secrets with 3-byte names and 64 KB values, then FIT tops the folder up to exactly 1 MB.
  const fitBytes = FOLDER_MAX - 15 * (3 + VALUE_MAX) - 3;
  const fillFolder = async () => {
    for (let i = 1; i <= 15; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const res = await secretRequest("POST", `S${String(i).padStart(2, "0")}`, { secretValue: value(VALUE_MAX) });
      expect(res.statusCode).toBe(200);
    }
    const res = await secretRequest("POST", "FIT", { secretValue: value(fitBytes) });
    expect(res.statusCode).toBe(200);
  };

  beforeEach(async () => {
    ({ projectId, authToken, cleanup } = await createIsolatedOrgAndProject("secret-size-limits"));
    await createFolder({ workspaceId: projectId, environmentSlug: "dev", secretPath: "/", name: "limits", authToken });
    const folder = await testDb(TableName.SecretFolder)
      .join(TableName.Environment, `${TableName.Environment}.id`, `${TableName.SecretFolder}.envId`)
      .where(`${TableName.Environment}.projectId`, projectId)
      .where(`${TableName.SecretFolder}.name`, "limits")
      .select(`${TableName.SecretFolder}.id`)
      .first();
    folderId = (folder as { id: string }).id;
  });

  afterEach(async () => {
    await cleanup();
  });

  test("an update to a value over the limit is refused and leaves the value, versions and commits as they were", async () => {
    expect((await secretRequest("POST", "TOKEN", { secretValue: "original" })).statusCode).toBe(200);
    const before = await folderRows();

    const res = await secretRequest("PATCH", "TOKEN", { secretValue: value(VALUE_MAX + 1) });

    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("ResourceLimitExceeded");
    expect(await readValue("TOKEN")).toBe("original");
    expect(await folderRows()).toEqual(before);
  });

  test("an update that grows a full folder is rolled back: value, versions and commits unchanged", async () => {
    await fillFolder();
    const before = await folderRows();

    const res = await secretRequest("PATCH", "FIT", { secretValue: value(fitBytes + 1) });

    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("ResourceLimitExceeded");
    expect((await readValue("FIT"))?.length).toBe(fitBytes);
    expect(await folderRows()).toEqual(before);
  });

  test("a revert that would grow a full folder is refused and the folder stays as it was", async () => {
    expect((await secretRequest("POST", "RESTORE_ME", { secretValue: value(1000) })).statusCode).toBe(200);
    expect((await secretRequest("DELETE", "RESTORE_ME")).statusCode).toBe(200);
    const deleteCommit = await testDb(TableName.FolderCommit).where({ folderId }).orderBy("createdAt", "desc").first();
    await fillFolder();
    const before = await folderRows();

    const res = await testServer.inject({
      method: "POST",
      url: `/api/v1/pit/commits/${(deleteCommit as { id: string }).id}/revert`,
      headers: { authorization: `Bearer ${authToken}` },
      body: { projectId }
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe("ResourceLimitExceeded");
    expect(await readValue("RESTORE_ME")).toBeUndefined();
    expect(await folderRows()).toEqual(before);
  });
});
