import type { Knex } from "knex";

import {
  AccessScope,
  ProjectMembershipRole,
  ProjectType,
  RESOURCE_SCOPE,
  ResourceMembershipRole,
  ResourceType,
  TableName
} from "../schemas";

const BATCH_SIZE = 500;
const STATEMENT_TIMEOUT_MS = 30 * 60 * 1000;

// One statement for every project: nearly every org has a Certificate Manager project with preset policies, so
// querying per project holds the startup migration lock for longer than the other pods wait for it.
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}`);

  await knex.raw(
    `
    WITH product_admins AS MATERIALIZED (
      SELECT DISTINCT p.id AS "projectId", p."orgId", m."actorUserId", m."actorIdentityId", m."actorGroupId"
      FROM ${TableName.Project} p
      JOIN ${TableName.Membership} m ON m."scopeProjectId" = p.id AND m.scope = :projectScope AND m."isActive"
      JOIN ${TableName.MembershipRole} mr ON mr."membershipId" = m.id
      WHERE p.type = :projectType
        AND mr.role = :productAdminRole
        AND mr."customRoleId" IS NULL
        AND NOT mr."isTemporary"
    ),
    -- An actor deactivated in the org gets no grant. Users and identities may belong to the org only through a group.
    active_admins AS MATERIALIZED (
      SELECT a.*
      FROM product_admins a
      LEFT JOIN ${TableName.Membership} om
        ON om.scope = :orgScope
        AND om."scopeOrgId" = a."orgId"
        AND (
          om."actorUserId" = a."actorUserId"
          OR om."actorIdentityId" = a."actorIdentityId"
          OR om."actorGroupId" = a."actorGroupId"
        )
      WHERE om."isActive"
        OR (
          om.id IS NULL
          AND (
            a."actorGroupId" IS NOT NULL
            OR EXISTS (
              SELECT 1
              FROM ${TableName.UserGroupMembership} ug
              JOIN ${TableName.Membership} gm ON gm."actorGroupId" = ug."groupId"
              WHERE ug."userId" = a."actorUserId"
                AND gm.scope = :orgScope
                AND gm."scopeOrgId" = a."orgId"
                AND gm."isActive"
            )
            OR EXISTS (
              SELECT 1
              FROM ${TableName.IdentityGroupMembership} ig
              JOIN ${TableName.Membership} gm ON gm."actorGroupId" = ig."groupId"
              WHERE ig."identityId" = a."actorIdentityId"
                AND gm.scope = :orgScope
                AND gm."scopeOrgId" = a."orgId"
                AND gm."isActive"
            )
          )
        )
    ),
    resources AS (
      SELECT "projectId", :caType AS type, id::text AS id FROM ${TableName.CertificateAuthority}
      UNION ALL
      SELECT "projectId", :policyType, id::text FROM ${TableName.PkiCertificatePolicy}
      UNION ALL
      SELECT "projectId", :profileType, id::text FROM ${TableName.PkiCertificateProfile}
    ),
    inserted AS (
      INSERT INTO ${TableName.Membership} (
        scope, "scopeOrgId", "scopeProjectId", "scopeResourceType", "scopeResourceId",
        "actorUserId", "actorIdentityId", "actorGroupId", "isActive"
      )
      SELECT
        :resourceScope, a."orgId", a."projectId", r.type, r.id,
        a."actorUserId", a."actorIdentityId", a."actorGroupId", true
      FROM active_admins a
      JOIN resources r ON r."projectId" = a."projectId"
      ON CONFLICT DO NOTHING
      RETURNING id
    )
    INSERT INTO ${TableName.MembershipRole} ("membershipId", role, "isTemporary")
    SELECT id, :resourceAdminRole, false FROM inserted
    `,
    {
      projectScope: AccessScope.Project,
      orgScope: AccessScope.Organization,
      resourceScope: RESOURCE_SCOPE,
      projectType: ProjectType.CertificateManager,
      productAdminRole: ProjectMembershipRole.Admin,
      resourceAdminRole: ResourceMembershipRole.Admin,
      caType: ResourceType.CertificateAuthority,
      policyType: ResourceType.CertificatePolicy,
      profileType: ResourceType.CertificateProfile
    }
  );
}

export async function down(knex: Knex): Promise<void> {
  const rows = (await knex(TableName.Membership)
    .where("scope", RESOURCE_SCOPE)
    .whereIn("scopeResourceType", [
      ResourceType.CertificateAuthority,
      ResourceType.CertificatePolicy,
      ResourceType.CertificateProfile
    ])
    .select("id")) as { id: string }[];

  if (!rows.length) return;

  const ids = rows.map((r) => r.id);
  for (let i = 0; i < ids.length; i += BATCH_SIZE) {
    const chunk = ids.slice(i, i + BATCH_SIZE);
    // eslint-disable-next-line no-await-in-loop
    await knex(TableName.MembershipRole).whereIn("membershipId", chunk).delete();
    // eslint-disable-next-line no-await-in-loop
    await knex(TableName.Membership).whereIn("id", chunk).delete();
  }
}
