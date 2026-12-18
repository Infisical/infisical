/* eslint-disable no-await-in-loop -- batches run one after another on purpose */
import { Knex } from "knex";

import { KmsDataKey } from "@app/domains/platform/kms-core/ce/module";
import { initLogger, logger } from "@app/lib/logger";

import { TableName } from "../schemas";
import { getMigrationEnvConfig } from "./utils/env-config";
import { createCircularCache } from "./utils/ring-buffer";
import { getMigrationEncryptionServices } from "./utils/services";

// Copied rather than imported so later changes to the approval or alert code can't change what this
// migration did.
const POLICY_ALERTS: Record<string, { resourceType: string; alerts: { eventType: string; name: string }[] }> = {
  "secret-access": {
    resourceType: "secret.access-policy",
    alerts: [
      { eventType: "secret.access-policy.access-requested", name: "Access requested alert" },
      { eventType: "secret.access-policy.access-request-bypassed", name: "Break-glass alert" }
    ]
  },
  "secret-change": {
    resourceType: "secret.change-policy",
    alerts: [
      { eventType: "secret.change-policy.change-requested", name: "Change requested alert" },
      { eventType: "secret.change-policy.change-request-bypassed", name: "Merged without approval alert" }
    ]
  }
};
const POLICY_TYPES = Object.keys(POLICY_ALERTS);
const RESOURCE_TYPES = Object.values(POLICY_ALERTS).map((policy) => policy.resourceType);
const EVENT_TYPES = Object.values(POLICY_ALERTS).flatMap((policy) => policy.alerts.map((alert) => alert.eventType));
const APPROVERS_PRINCIPAL_TYPE = "approvers";
const BATCH_SIZE = 100;
const BATCH_STATEMENT_TIMEOUT_MS = 60_000;

type TPolicyRow = {
  id: string;
  type: string;
  projectId: string;
  orgId: string;
};

const usesExternalKms = async (knex: Knex, projectId: string) =>
  Boolean(
    await knex(TableName.Project)
      .join(TableName.ExternalKms, `${TableName.Project}.kmsSecretManagerKeyId`, `${TableName.ExternalKms}.kmsKeyId`)
      .where(`${TableName.Project}.id`, projectId)
      .first(`${TableName.ExternalKms}.id`)
  );

// Every access and change policy used to email its approvers when a request needed them and when someone used
// break-glass. Those emails now come from the shared alert module, so each existing policy gets the alerts that
// reproduce them.
export async function up(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasTable(TableName.ApprovalPolicies)) || !(await knex.schema.hasTable(TableName.Alert)))
    return;

  const hasPolicies = await knex(TableName.ApprovalPolicies).whereIn("type", POLICY_TYPES).first("id");
  if (!hasPolicies) return;

  initLogger();

  const envConfig = await getMigrationEnvConfig(knex);
  const { kmsDataKeyService } = await getMigrationEncryptionServices({ envConfig, db: knex });
  const cipherCache =
    createCircularCache<Awaited<ReturnType<(typeof kmsDataKeyService)["createCipherPairWithDataKey"]>>>(25);

  let lastId: string | undefined;
  let created = 0;
  const skippedProjectIds = new Set<string>();

  for (;;) {
    const cursor = lastId;
    const policies = (await knex(TableName.ApprovalPolicies)
      .join(TableName.Project, `${TableName.ApprovalPolicies}.projectId`, `${TableName.Project}.id`)
      .leftJoin(
        TableName.DelegatedApprovalPolicies,
        `${TableName.ApprovalPolicies}.id`,
        `${TableName.DelegatedApprovalPolicies}.policyId`
      )
      .whereIn(`${TableName.ApprovalPolicies}.type`, POLICY_TYPES)
      // A policy delegated to ServiceNow has no approvers in Infisical, so it never emailed anyone.
      .whereNull(`${TableName.DelegatedApprovalPolicies}.id`)
      // Soft-deleted projects are being reaped, and the KMS lookup below can't see them.
      .whereNull(`${TableName.Project}.deleteAfter`)
      .modify((qb) => {
        if (cursor) void qb.where(`${TableName.ApprovalPolicies}.id`, ">", cursor);
      })
      .orderBy(`${TableName.ApprovalPolicies}.id`, "asc")
      .limit(BATCH_SIZE)
      .select(
        knex.ref("id").withSchema(TableName.ApprovalPolicies),
        knex.ref("type").withSchema(TableName.ApprovalPolicies),
        knex.ref("id").withSchema(TableName.Project).as("projectId"),
        knex.ref("orgId").withSchema(TableName.Project).as("orgId")
      )) as TPolicyRow[];
    if (policies.length === 0) break;
    lastId = policies[policies.length - 1].id;

    // A rerun after a partial failure skips policies that already have the alert for an event.
    const alreadyMigrated = new Set(
      (
        await knex(TableName.Alert)
          .whereIn("resourceType", RESOURCE_TYPES)
          .whereIn("eventType", EVENT_TYPES)
          .whereIn(
            "resourceId",
            policies.map((policy) => policy.id)
          )
          .select("resourceId", "eventType")
      ).map((row) => `${row.resourceId as string}:${row.eventType as string}`)
    );
    const pending = policies.flatMap((policy) =>
      POLICY_ALERTS[policy.type].alerts
        .filter((alert) => !alreadyMigrated.has(`${policy.id}:${alert.eventType}`))
        .map((alert) => ({ policy, resourceType: POLICY_ALERTS[policy.type].resourceType, ...alert }))
    );
    if (pending.length === 0) continue;

    const encryptedEmptyConfigByProject = new Map<string, Buffer>();
    const orgIdByProject = new Map(pending.map(({ policy }) => [policy.projectId, policy.orgId]));
    for (const [projectId, orgId] of orgIdByProject) {
      if (skippedProjectIds.has(projectId)) continue;
      let cipher = cipherCache.getItem(projectId);
      if (!cipher) {
        const isExternal = await usesExternalKms(knex, projectId);
        // The org's data key is internal and seals the external key's credentials. Opening it outside the catch
        // keeps a database or internal key failure fatal, so only the external KMS step below can skip a project.
        if (isExternal) await kmsDataKeyService.createCipherPairWithDataKey({ type: KmsDataKey.Organization, orgId });
        try {
          cipher = await kmsDataKeyService.createCipherPairWithDataKey({ type: KmsDataKey.SecretManager, projectId });
        } catch (error) {
          // An external KMS key this instance can't use (revoked access, a role that trusts another account) would
          // otherwise stop every API pod from booting. Nothing in the project decrypts until the key is fixed anyway.
          if (!isExternal) throw error;
          skippedProjectIds.add(projectId);
          logger.warn(
            `add-secret-approval-policy-approver-alerts: skipped project [projectId=${projectId}] [orgId=${orgId}], whose external KMS key could not be used, so its approval policies get no approver alerts: ${error instanceof Error ? error.message : String(error)}`
          );
          continue;
        }
        cipherCache.push(projectId, cipher);
      }
      encryptedEmptyConfigByProject.set(
        projectId,
        cipher.encryptor({ plainText: Buffer.from(JSON.stringify({})) }).cipherTextBlob
      );
    }
    const ready = pending.filter(({ policy }) => encryptedEmptyConfigByProject.has(policy.projectId));
    if (ready.length === 0) continue;

    await knex.transaction(async (tx) => {
      await tx.raw(`SET LOCAL statement_timeout = ${BATCH_STATEMENT_TIMEOUT_MS}`);
      for (const { policy, resourceType, eventType, name } of ready) {
        const [alert] = (await tx(TableName.Alert)
          .insert({
            name,
            resourceType,
            resourceId: policy.id,
            eventType,
            triggerType: "event",
            condition: null,
            enabled: true,
            orgId: policy.orgId,
            projectId: policy.projectId,
            createdByActorId: null,
            createdByActorType: "platform"
          })
          .returning("id")) as { id: string }[];

        const [channel] = (await tx(TableName.AlertChannel)
          .insert({
            name: "Email",
            channelType: "email",
            encryptedConfig: encryptedEmptyConfigByProject.get(policy.projectId) as Buffer,
            enabled: true,
            orgId: policy.orgId,
            projectId: policy.projectId,
            createdByActorId: null,
            createdByActorType: "platform"
          })
          .returning("id")) as { id: string }[];
        await tx(TableName.AlertChannelMembership).insert({ alertId: alert.id, channelId: channel.id });
        await tx(TableName.AlertChannelRecipient).insert({
          channelId: channel.id,
          principalType: APPROVERS_PRINCIPAL_TYPE,
          principalId: policy.projectId
        });
      }
    });

    created += ready.length;
  }

  logger.info(
    `add-secret-approval-policy-approver-alerts: created ${created} approver alerts for approval policies, skipped ${skippedProjectIds.size} projects on an external KMS key that could not be used`
  );
}

export async function down(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasTable(TableName.Alert))) return;

  // Only the platform alerts that existed when this migration finished are its own. The record is named .ts
  // or .mjs depending on how the migrations were run.
  const record = await knex("infisical_migrations")
    .where("name", "like", "20261216120000_add-secret-approval-policy-approver-alerts.%")
    .first("migration_time");
  if (!record) return;

  const backfilledAlerts = () =>
    knex(TableName.Alert)
      .whereIn("resourceType", RESOURCE_TYPES)
      .whereIn("eventType", EVENT_TYPES)
      .where({ createdByActorType: "platform" })
      .whereNull("createdByActorId")
      .where("createdAt", "<=", record.migration_time);
  const channelIds = (await knex(TableName.AlertChannelMembership)
    .whereIn("alertId", backfilledAlerts().select("id"))
    .pluck("channelId")) as string[];

  await backfilledAlerts().delete();
  for (let i = 0; i < channelIds.length; i += BATCH_SIZE) {
    await knex(TableName.AlertChannel)
      .whereIn("id", channelIds.slice(i, i + BATCH_SIZE))
      .delete();
  }
}

const config = { transaction: false };
export { config };
