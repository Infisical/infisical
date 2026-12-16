import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { TableName } from "@app/db/schemas";

import { flushSecretClassifications } from "../../fakes/secret-classification-queue";
import { createIsolatedOrgAndProject } from "../../testUtils/fixtures";
import { createSecretV2, getSecretByNameV2, updateSecretV2 } from "../../testUtils/secrets";

declare const testRedis: Redis;

// Assembled at runtime so the source holds no literal that a secret scanner reads as a live credential.
const AWS_ACCESS_KEY_ID = ["AKIA", "Q3EGRIPB7XWH2LMN"].join("");

describe("secret classification", () => {
  let fixture: Awaited<ReturnType<typeof createIsolatedOrgAndProject>>;

  const setClassification = async (isEnabled: boolean) => {
    const res = await testServer.inject({
      method: "PATCH",
      url: `/api/v1/organization/${fixture.orgId}`,
      headers: { authorization: `Bearer ${fixture.authToken}` },
      body: { secretClassificationEnabled: isEnabled }
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().organization.secretClassificationEnabled).toBe(isEnabled);
  };

  const secretDto = (key: string) => ({
    workspaceId: fixture.projectId,
    environmentSlug: "dev",
    secretPath: "/",
    key,
    authToken: fixture.authToken
  });

  const storedType = async (secretId: string) => {
    await flushSecretClassifications();
    const row = await testDb(TableName.SecretClassification).where({ secretId }).first();
    return row?.type;
  };

  beforeAll(async () => {
    fixture = await createIsolatedOrgAndProject("secret-types");
    await setClassification(true);
  });

  afterAll(async () => {
    await fixture.cleanup();
  });

  test("a written secret gets the type of the credential it holds", async () => {
    const credential = await createSecretV2({ ...secretDto("AWS_KEY"), value: AWS_ACCESS_KEY_ID });
    const password = await createSecretV2({ ...secretDto("PASSWORD"), value: "correct horse battery staple" });

    expect(await storedType(credential.id)).toBe("aws-access-token");
    expect(await storedType(password.id)).toBeUndefined();
  });

  test("a secret loses its type when its value stops being a credential", async () => {
    const secret = await createSecretV2({ ...secretDto("WAS_A_KEY"), value: AWS_ACCESS_KEY_ID });
    expect(await storedType(secret.id)).toBe("aws-access-token");

    await updateSecretV2({ ...secretDto("WAS_A_KEY"), value: "not a credential anymore" });

    expect(await storedType(secret.id)).toBeUndefined();
  });

  test("a secret with no stored type gets one when it is read", async () => {
    const secret = await createSecretV2({ ...secretDto("READ_KEY"), value: AWS_ACCESS_KEY_ID });
    await flushSecretClassifications();
    // As for a secret written before classification existed: no row, and no record of it today.
    await testDb(TableName.SecretClassification).where({ secretId: secret.id }).delete();
    const gateKeys = await testRedis.keys("secret-classification:*");
    if (gateKeys.length) await testRedis.del(...gateKeys);

    await getSecretByNameV2(secretDto("READ_KEY"));

    expect(await storedType(secret.id)).toBe("aws-access-token");
  });

  test("turning classification off deletes the stored types and stops storing new ones", async () => {
    const before = await createSecretV2({ ...secretDto("BEFORE_OFF"), value: AWS_ACCESS_KEY_ID });
    expect(await storedType(before.id)).toBe("aws-access-token");

    await setClassification(false);
    const after = await createSecretV2({ ...secretDto("AFTER_OFF"), value: AWS_ACCESS_KEY_ID });

    expect(await storedType(before.id)).toBeUndefined();
    expect(await storedType(after.id)).toBeUndefined();
  });
});
