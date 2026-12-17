import { randomUUID } from "node:crypto";

import { Knex } from "knex";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";

import {
  ProjectType,
  ProjectVersion,
  TableName,
  TOrganizationsInsert,
  TProjectEnvironmentsInsert,
  TProjectsInsert,
  TSecretFoldersInsert,
  TSecretsV2Insert
} from "@app/db/schemas";
import { secretClassificationDALFactory } from "@app/ee/services/secret-classification/secret-classification-dal";

declare const testDb: Knex;

const suffix = randomUUID().slice(0, 8);

// One organization per setting: on, off, and never chosen (null), then a sub-organization of the first that has it
// off. Each has one project holding one secret.
const tenants = ([true, false, undefined, false] as const).map((secretClassificationEnabled) => ({
  secretClassificationEnabled,
  orgId: randomUUID(),
  projectId: randomUUID(),
  envId: randomUUID(),
  folderId: randomUUID(),
  secretId: randomUUID()
}));
const [enabled, , undecided, subOrg] = tenants;
const secretIds = tenants.map((tenant) => tenant.secretId);

const secretClassificationDAL = secretClassificationDALFactory(testDb);

const classifyEverySecret = (isEnabledByDefault: boolean) =>
  secretClassificationDAL.upsertTypes(
    secretIds.map((secretId) => ({ secretId, type: "stripe-access-token" })),
    isEnabledByDefault
  );

const storedTypes = async () => {
  const rows = await testDb(TableName.SecretClassification).whereIn("secretId", secretIds);
  return Object.fromEntries(rows.map((row) => [row.secretId, row.type]));
};

describe("secretClassificationDAL", () => {
  beforeAll(async () => {
    const orgRows: TOrganizationsInsert[] = tenants.map((tenant, index) => ({
      id: tenant.orgId,
      name: `types-${index}-${suffix}`,
      slug: `types-${index}-${suffix}`,
      secretClassificationEnabled: tenant.secretClassificationEnabled,
      ...(tenant === subOrg && { parentOrgId: enabled.orgId, rootOrgId: enabled.orgId })
    }));
    await testDb(TableName.Organization).insert(orgRows);

    const projectRows: TProjectsInsert[] = tenants.map((tenant, index) => ({
      id: tenant.projectId,
      name: `types-${index}-${suffix}`,
      slug: `types-${index}-${suffix}`,
      orgId: tenant.orgId,
      type: ProjectType.SecretManager,
      version: ProjectVersion.V3
    }));
    await testDb(TableName.Project).insert(projectRows);

    const environmentRows: TProjectEnvironmentsInsert[] = tenants.map((tenant) => ({
      id: tenant.envId,
      name: "Development",
      slug: "dev",
      position: 1,
      projectId: tenant.projectId
    }));
    await testDb(TableName.Environment).insert(environmentRows);

    const folderRows: TSecretFoldersInsert[] = tenants.map((tenant) => ({
      id: tenant.folderId,
      name: "root",
      envId: tenant.envId,
      parentId: null
    }));
    await testDb(TableName.SecretFolder).insert(folderRows);

    const secretRows: TSecretsV2Insert[] = tenants.map((tenant) => ({
      id: tenant.secretId,
      key: "SECRET",
      folderId: tenant.folderId
    }));
    await testDb(TableName.SecretV2).insert(secretRows);
  });

  beforeEach(async () => {
    await testDb(TableName.SecretClassification).whereIn("secretId", secretIds).delete();
  });

  afterAll(async () => {
    // Projects, environments, folders, secrets and their types go with the organization.
    await testDb(TableName.Organization)
      .whereIn(
        "id",
        tenants.map((tenant) => tenant.orgId)
      )
      .delete();
  });

  test("stores types only where the root organization has classification on", async () => {
    await classifyEverySecret(false);

    expect(await storedTypes()).toEqual({
      [enabled.secretId]: "stripe-access-token",
      [subOrg.secretId]: "stripe-access-token"
    });
  });

  test("an organization that never chose follows the instance default", async () => {
    await classifyEverySecret(true);

    expect(await storedTypes()).toEqual({
      [enabled.secretId]: "stripe-access-token",
      [undecided.secretId]: "stripe-access-token",
      [subOrg.secretId]: "stripe-access-token"
    });
  });

  test("replaces a stored type and skips a secret that no longer exists", async () => {
    await classifyEverySecret(false);

    await secretClassificationDAL.upsertTypes(
      [
        { secretId: enabled.secretId, type: "aws-access-token" },
        { secretId: randomUUID(), type: "aws-access-token" }
      ],
      false
    );

    expect(await storedTypes()).toEqual({
      [enabled.secretId]: "aws-access-token",
      [subOrg.secretId]: "stripe-access-token"
    });
  });

  test("deletes the types of given secrets, or of a root organization and its sub-organizations", async () => {
    await classifyEverySecret(true);

    await secretClassificationDAL.deleteBySecretIds([undecided.secretId, subOrg.secretId]);
    expect(Object.keys(await storedTypes())).toEqual([enabled.secretId]);

    await classifyEverySecret(true);
    await secretClassificationDAL.deleteByRootOrgId(enabled.orgId);
    expect(Object.keys(await storedTypes())).toEqual([undecided.secretId]);
  });
});
