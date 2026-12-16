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
  TSecretsV2Insert,
  TUsersInsert
} from "@app/db/schemas";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import { insightsDALFactory } from "@app/ee/services/insights/insights-dal";
import { insightsServiceFactory } from "@app/ee/services/insights/insights-service";
import { TOrgInsightsDTO } from "@app/ee/services/insights/insights-types";
import { secretClassificationDALFactory } from "@app/ee/services/secret-classification/secret-classification-dal";
import { SecretRotation } from "@app/ee/services/secret-rotation-v2/secret-rotation-v2-enums";

import {
  buildOrgInsightsGateStubs,
  insightsActor,
  passThroughKeyStore,
  projectScopedInsightsDepStubs,
  usageInsightsDepStubs
} from "./testUtils/insights";

declare const testDb: Knex;

const suffix = randomUUID().slice(0, 8);
const USER_ID = randomUUID();
const DAY_MS = 24 * 60 * 60 * 1000;

// One organization per setting: on, off, and never chosen (null).
const orgs = { enabled: randomUUID(), disabled: randomUUID(), undecided: randomUUID() };

const projects = {
  enabled: { orgId: orgs.enabled, projectId: randomUUID(), envId: randomUUID(), folderId: randomUUID() },
  enabledDeletedEnv: { orgId: orgs.enabled, projectId: randomUUID(), envId: randomUUID(), folderId: randomUUID() },
  disabled: { orgId: orgs.disabled, projectId: randomUUID(), envId: randomUUID(), folderId: randomUUID() },
  undecided: { orgId: orgs.undecided, projectId: randomUUID(), envId: randomUUID(), folderId: randomUUID() }
};
const projectList = Object.values(projects);

const secret = (folderId: string, overrides: Partial<TSecretsV2Insert> & { updatedAt?: Date } = {}) =>
  ({ id: randomUUID(), key: `SECRET_${randomUUID().slice(0, 8)}`, folderId, ...overrides }) as TSecretsV2Insert & {
    id: string;
  };

const STALE = new Date(Date.now() - 120 * DAY_MS);

const secrets = {
  freshStripe: secret(projects.enabled.folderId),
  staleStripe: secret(projects.enabled.folderId, { updatedAt: STALE }),
  stalePostgres: secret(projects.enabled.folderId, { updatedAt: STALE }),
  personalStripe: secret(projects.enabled.folderId, { userId: USER_ID, type: "personal" }),
  deletedEnvStripe: secret(projects.enabledDeletedEnv.folderId),
  disabledOrgStripe: secret(projects.disabled.folderId),
  undecidedOrgStripe: secret(projects.undecided.folderId)
};

const secretClassificationDAL = secretClassificationDALFactory(testDb);

const { orgPermissionService, secretsPermissionService, licenseService, setCanReadInsights, setPlanHasInsights } =
  buildOrgInsightsGateStubs();

const insightsService = insightsServiceFactory({
  ...projectScopedInsightsDepStubs,
  orgPermissionService,
  secretsPermissionService,
  licenseService,
  ...usageInsightsDepStubs,
  insightsDAL: insightsDALFactory(testDb),
  secretClassificationDAL,
  keyStore: passThroughKeyStore
});

const actor = (orgId: string): TOrgInsightsDTO => ({ actor: insightsActor(USER_ID, orgId), orgId });

const storedTypes = async () => {
  const rows = await testDb(TableName.SecretClassification).whereIn(
    "secretId",
    Object.values(secrets).map((el) => el.id)
  );
  return Object.fromEntries(rows.map((row) => [row.secretId, row.type]));
};

const classifyEverySecret = (isEnabledByDefault: boolean) =>
  secretClassificationDAL.upsertTypes(
    [
      ...Object.values(secrets)
        .filter((el) => el !== secrets.stalePostgres)
        .map((el) => ({ secretId: el.id, type: "stripe-access-token" })),
      { secretId: secrets.stalePostgres.id, type: "postgres-connection-string" }
    ],
    isEnabledByDefault
  );

describe("secret classifications", () => {
  beforeAll(async () => {
    const orgRows: (TOrganizationsInsert & { id: string })[] = [
      { id: orgs.enabled, name: `types-on-${suffix}`, slug: `types-on-${suffix}`, secretClassificationEnabled: true },
      {
        id: orgs.disabled,
        name: `types-off-${suffix}`,
        slug: `types-off-${suffix}`,
        secretClassificationEnabled: false
      },
      { id: orgs.undecided, name: `types-null-${suffix}`, slug: `types-null-${suffix}` }
    ];
    await testDb(TableName.Organization).insert(orgRows);

    const userRows: (TUsersInsert & { id: string })[] = [
      { id: USER_ID, username: `types-user-${suffix}`, isAccepted: true, isGhost: false }
    ];
    await testDb(TableName.Users).insert(userRows);

    const projectRows: (TProjectsInsert & { id: string })[] = projectList.map((p, index) => ({
      id: p.projectId,
      name: `types-${index}-${suffix}`,
      slug: `types-${index}-${suffix}`,
      orgId: p.orgId,
      type: ProjectType.SecretManager,
      version: ProjectVersion.V3
    }));
    await testDb(TableName.Project).insert(projectRows);

    const environmentRows: (TProjectEnvironmentsInsert & { id: string })[] = projectList.map((p, index) => ({
      id: p.envId,
      name: "Development",
      slug: "dev",
      position: index + 1,
      projectId: p.projectId,
      ...(p === projects.enabledDeletedEnv ? { deleteAfter: new Date() } : {})
    }));
    await testDb(TableName.Environment).insert(environmentRows);

    const folderRows: (TSecretFoldersInsert & { id: string })[] = projectList.map((p) => ({
      id: p.folderId,
      name: "root",
      envId: p.envId,
      parentId: null
    }));
    await testDb(TableName.SecretFolder).insert(folderRows);
    await testDb(TableName.SecretV2).insert(Object.values(secrets));
  });

  beforeEach(async () => {
    setCanReadInsights(true);
    setPlanHasInsights(true);
    await testDb(TableName.SecretClassification)
      .whereIn(
        "secretId",
        Object.values(secrets).map((el) => el.id)
      )
      .delete();
  });

  afterAll(async () => {
    const folderIds = projectList.map((p) => p.folderId);
    await testDb(TableName.SecretV2).whereIn("folderId", folderIds).delete();
    await testDb(TableName.SecretFolder).whereIn("id", folderIds).delete();
    await testDb(TableName.Environment)
      .whereIn(
        "id",
        projectList.map((p) => p.envId)
      )
      .delete();
    await testDb(TableName.Project).whereIn("orgId", Object.values(orgs)).delete();
    await testDb(TableName.Users).where("id", USER_ID).delete();
    await testDb(TableName.Organization).whereIn("id", Object.values(orgs)).delete();
  });

  test("stores types only for organizations that have classification on", async () => {
    await classifyEverySecret(false);

    const types = await storedTypes();
    expect(types[secrets.freshStripe.id]).toBe("stripe-access-token");
    expect(types[secrets.stalePostgres.id]).toBe("postgres-connection-string");
    expect(types[secrets.disabledOrgStripe.id]).toBeUndefined();
    expect(types[secrets.undecidedOrgStripe.id]).toBeUndefined();
  });

  test("an organization that never chose follows the instance default", async () => {
    await classifyEverySecret(true);

    const types = await storedTypes();
    expect(types[secrets.undecidedOrgStripe.id]).toBe("stripe-access-token");
    expect(types[secrets.disabledOrgStripe.id]).toBeUndefined();
  });

  test("replaces a stored type and skips a secret that no longer exists", async () => {
    await classifyEverySecret(false);

    await secretClassificationDAL.upsertTypes(
      [
        { secretId: secrets.freshStripe.id, type: "aws-access-token" },
        { secretId: randomUUID(), type: "aws-access-token" }
      ],
      false
    );

    expect((await storedTypes())[secrets.freshStripe.id]).toBe("aws-access-token");
  });

  test("deletes the types of given secrets, or of a whole organization", async () => {
    await classifyEverySecret(true);

    await secretClassificationDAL.deleteBySecretIds([secrets.freshStripe.id]);
    expect((await storedTypes())[secrets.freshStripe.id]).toBeUndefined();

    await secretClassificationDAL.deleteByOrgId(orgs.enabled);
    const types = await storedTypes();
    expect(types[secrets.staleStripe.id]).toBeUndefined();
    expect(types[secrets.undecidedOrgStripe.id]).toBe("stripe-access-token");
  });

  test("counts secrets by type with their stale share and the rotation that fits", async () => {
    await classifyEverySecret(true);

    const secretTypes = await insightsService.getOrgSecretTypes(actor(orgs.enabled));

    // The personal override and the secret in the deleted environment are classified but not counted.
    expect(secretTypes).toEqual([
      { type: "stripe-access-token", count: 2, staleCount: 1, suggestedRotation: SecretRotation.StripeApiKey },
      {
        type: "postgres-connection-string",
        count: 1,
        staleCount: 1,
        suggestedRotation: SecretRotation.PostgresCredentials
      }
    ]);
  });

  test("returns nothing for an organization with no classified secrets", async () => {
    await classifyEverySecret(false);

    expect(await insightsService.getOrgSecretTypes(actor(orgs.disabled))).toEqual([]);
  });

  test("refuses a caller without the insights permission or plan", async () => {
    setCanReadInsights(false);
    await expect(insightsService.getOrgSecretTypes(actor(orgs.enabled))).rejects.toBeInstanceOf(PermissionDeniedError);

    setCanReadInsights(true);
    setPlanHasInsights(false);
    await expect(insightsService.getOrgSecretTypes(actor(orgs.enabled))).rejects.toThrow("plan restriction");
  });
});
