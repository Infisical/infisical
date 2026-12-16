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

export async function up(knex: Knex): Promise<void> {
  const certManagerProjects = (await knex(TableName.Project)
    .where({ type: ProjectType.CertificateManager })
    .select("id", "orgId")) as { id: string; orgId: string }[];

  if (!certManagerProjects.length) return;

  for (const project of certManagerProjects) {
    // Active Product Admins (users, machine identities, and groups) with a permanent built-in admin role.
    // eslint-disable-next-line no-await-in-loop
    const productAdmins = (await knex(TableName.Membership)
      .join(TableName.MembershipRole, `${TableName.Membership}.id`, `${TableName.MembershipRole}.membershipId`)
      .where(`${TableName.Membership}.scope`, AccessScope.Project)
      .where(`${TableName.Membership}.scopeProjectId`, project.id)
      .where(`${TableName.Membership}.isActive`, true)
      .where(`${TableName.MembershipRole}.role`, ProjectMembershipRole.Admin)
      .whereNull(`${TableName.MembershipRole}.customRoleId`)
      .where(`${TableName.MembershipRole}.isTemporary`, false)
      .select(
        `${TableName.Membership}.actorUserId`,
        `${TableName.Membership}.actorIdentityId`,
        `${TableName.Membership}.actorGroupId`
      )) as {
      actorUserId: string | null;
      actorIdentityId: string | null;
      actorGroupId: string | null;
    }[];

    if (!productAdmins.length) continue;

    const admins: { actorUserId: string | null; actorIdentityId: string | null; actorGroupId: string | null }[] = [];
    const seenAdminKeys = new Set<string>();
    for (const admin of productAdmins) {
      if (!admin.actorUserId && !admin.actorIdentityId && !admin.actorGroupId) continue;
      const key = `${admin.actorUserId ?? ""}:${admin.actorIdentityId ?? ""}:${admin.actorGroupId ?? ""}`;
      if (seenAdminKeys.has(key)) continue;
      seenAdminKeys.add(key);
      admins.push(admin);
    }

    if (!admins.length) continue;

    // eslint-disable-next-line no-await-in-loop
    const [cas, policies, profiles, existingRows] = await Promise.all([
      knex(TableName.CertificateAuthority).where({ projectId: project.id }).select("id") as Promise<{ id: string }[]>,
      knex(TableName.PkiCertificatePolicy).where({ projectId: project.id }).select("id") as Promise<{ id: string }[]>,
      knex(TableName.PkiCertificateProfile).where({ projectId: project.id }).select("id") as Promise<{ id: string }[]>,
      knex(TableName.Membership)
        .where({ scope: RESOURCE_SCOPE, scopeProjectId: project.id })
        .whereIn("scopeResourceType", [
          ResourceType.CertificateAuthority,
          ResourceType.CertificatePolicy,
          ResourceType.CertificateProfile
        ])
        .select("scopeResourceType", "scopeResourceId", "actorUserId", "actorIdentityId", "actorGroupId") as Promise<
        {
          scopeResourceType: string;
          scopeResourceId: string;
          actorUserId: string | null;
          actorIdentityId: string | null;
          actorGroupId: string | null;
        }[]
      >
    ]);

    const resources: { resourceType: ResourceType; resourceId: string }[] = [
      ...cas.map((r) => ({ resourceType: ResourceType.CertificateAuthority, resourceId: r.id })),
      ...policies.map((r) => ({ resourceType: ResourceType.CertificatePolicy, resourceId: r.id })),
      ...profiles.map((r) => ({ resourceType: ResourceType.CertificateProfile, resourceId: r.id }))
    ];

    if (!resources.length) continue;

    const existingKeys = new Set(
      existingRows.map(
        (row) =>
          `${row.scopeResourceType}:${row.scopeResourceId}:${row.actorUserId ?? ""}:${row.actorIdentityId ?? ""}:${row.actorGroupId ?? ""}`
      )
    );

    const flushBatch = async (
      batch: {
        scope: string;
        scopeOrgId: string;
        scopeProjectId: string;
        scopeResourceType: string;
        scopeResourceId: string;
        actorUserId: string | null;
        actorIdentityId: string | null;
        actorGroupId: string | null;
        isActive: boolean;
      }[]
    ) => {
      if (!batch.length) return;
      const inserted = (await knex(TableName.Membership).insert(batch).returning("id")) as { id: string }[];
      await knex(TableName.MembershipRole).insert(
        inserted.map((row) => ({
          membershipId: row.id,
          role: ResourceMembershipRole.Admin,
          isTemporary: false
        }))
      );
    };

    let batch: Parameters<typeof flushBatch>[0] = [];
    for (const resource of resources) {
      for (const admin of admins) {
        const key = `${resource.resourceType}:${resource.resourceId}:${admin.actorUserId ?? ""}:${admin.actorIdentityId ?? ""}:${admin.actorGroupId ?? ""}`;
        if (existingKeys.has(key)) continue;
        existingKeys.add(key);
        batch.push({
          scope: RESOURCE_SCOPE,
          scopeOrgId: project.orgId,
          scopeProjectId: project.id,
          scopeResourceType: resource.resourceType,
          scopeResourceId: resource.resourceId,
          actorUserId: admin.actorUserId,
          actorIdentityId: admin.actorIdentityId,
          actorGroupId: admin.actorGroupId,
          isActive: true
        });
        if (batch.length >= BATCH_SIZE) {
          // eslint-disable-next-line no-await-in-loop
          await flushBatch(batch);
          batch = [];
        }
      }
    }
    // eslint-disable-next-line no-await-in-loop
    await flushBatch(batch);
  }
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
