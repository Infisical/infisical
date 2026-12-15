import type { Knex } from "knex";

import {
  AccessScope,
  PkiResourceRole,
  ProjectMembershipRole,
  ProjectType,
  RESOURCE_SCOPE,
  ResourceType,
  TableName
} from "../schemas";

const BATCH_SIZE = 500;

export async function up(knex: Knex): Promise<void> {
  const certManagerProjects = (await knex(TableName.Project)
    .where({ type: ProjectType.CertificateManager })
    .select("id", "orgId")) as { id: string; orgId: string }[];

  if (!certManagerProjects.length) return;

  const projectIds = certManagerProjects.map((p) => p.id);
  const orgByProject = new Map(certManagerProjects.map((p) => [p.id, p.orgId]));

  // Active direct Product Admins (users and machine identities) with a permanent built-in admin role.
  // Group-inherited and temporary admins are intentionally skipped so dynamic/temporary roles are not
  // converted into permanent resource grants.
  const directAdmins = (await knex(TableName.Membership)
    .join(TableName.MembershipRole, `${TableName.Membership}.id`, `${TableName.MembershipRole}.membershipId`)
    .where(`${TableName.Membership}.scope`, AccessScope.Project)
    .whereIn(`${TableName.Membership}.scopeProjectId`, projectIds)
    .where(`${TableName.Membership}.isActive`, true)
    .whereNull(`${TableName.Membership}.actorGroupId`)
    .where(`${TableName.MembershipRole}.role`, ProjectMembershipRole.Admin)
    .whereNull(`${TableName.MembershipRole}.customRoleId`)
    .where(`${TableName.MembershipRole}.isTemporary`, false)
    .select(
      `${TableName.Membership}.scopeProjectId as projectId`,
      `${TableName.Membership}.actorUserId`,
      `${TableName.Membership}.actorIdentityId`
    )) as { projectId: string; actorUserId: string | null; actorIdentityId: string | null }[];

  if (!directAdmins.length) return;

  const adminsByProject = new Map<string, { actorUserId: string | null; actorIdentityId: string | null }[]>();
  const seenAdminKeys = new Set<string>();
  for (const admin of directAdmins) {
    if (!admin.actorUserId && !admin.actorIdentityId) continue;
    const key = `${admin.projectId}:${admin.actorUserId ?? ""}:${admin.actorIdentityId ?? ""}`;
    if (seenAdminKeys.has(key)) continue;
    seenAdminKeys.add(key);
    const list = adminsByProject.get(admin.projectId) ?? [];
    list.push({ actorUserId: admin.actorUserId, actorIdentityId: admin.actorIdentityId });
    adminsByProject.set(admin.projectId, list);
  }

  const [cas, policies, profiles] = await Promise.all([
    knex(TableName.CertificateAuthority).whereIn("projectId", projectIds).select("id", "projectId") as Promise<
      { id: string; projectId: string }[]
    >,
    knex(TableName.PkiCertificatePolicy).whereIn("projectId", projectIds).select("id", "projectId") as Promise<
      { id: string; projectId: string }[]
    >,
    knex(TableName.PkiCertificateProfile).whereIn("projectId", projectIds).select("id", "projectId") as Promise<
      { id: string; projectId: string }[]
    >
  ]);

  const resources: { projectId: string; resourceType: ResourceType; resourceId: string }[] = [
    ...cas.map((r) => ({ projectId: r.projectId, resourceType: ResourceType.CertificateAuthority, resourceId: r.id })),
    ...policies.map((r) => ({
      projectId: r.projectId,
      resourceType: ResourceType.CertificatePolicy,
      resourceId: r.id
    })),
    ...profiles.map((r) => ({
      projectId: r.projectId,
      resourceType: ResourceType.CertificateProfile,
      resourceId: r.id
    }))
  ];

  if (!resources.length) return;

  // Skip any (resourceType, resourceId, actor) that already has a resource membership row.
  const existingRows = (await knex(TableName.Membership)
    .where("scope", RESOURCE_SCOPE)
    .whereIn("scopeProjectId", projectIds)
    .whereIn("scopeResourceType", [
      ResourceType.CertificateAuthority,
      ResourceType.CertificatePolicy,
      ResourceType.CertificateProfile
    ])
    .select("scopeResourceType", "scopeResourceId", "actorUserId", "actorIdentityId")) as {
    scopeResourceType: string;
    scopeResourceId: string;
    actorUserId: string | null;
    actorIdentityId: string | null;
  }[];

  const existingKeys = new Set(
    existingRows.map(
      (row) => `${row.scopeResourceType}:${row.scopeResourceId}:${row.actorUserId ?? ""}:${row.actorIdentityId ?? ""}`
    )
  );

  const membershipsToInsert: {
    scope: string;
    scopeOrgId: string;
    scopeProjectId: string;
    scopeResourceType: string;
    scopeResourceId: string;
    actorUserId: string | null;
    actorIdentityId: string | null;
    actorGroupId: null;
    isActive: boolean;
  }[] = [];

  for (const resource of resources) {
    const admins = adminsByProject.get(resource.projectId);
    const orgId = orgByProject.get(resource.projectId);
    if (!admins?.length || !orgId) continue;

    for (const admin of admins) {
      const key = `${resource.resourceType}:${resource.resourceId}:${admin.actorUserId ?? ""}:${admin.actorIdentityId ?? ""}`;
      if (existingKeys.has(key)) continue;
      existingKeys.add(key);
      membershipsToInsert.push({
        scope: RESOURCE_SCOPE,
        scopeOrgId: orgId,
        scopeProjectId: resource.projectId,
        scopeResourceType: resource.resourceType,
        scopeResourceId: resource.resourceId,
        actorUserId: admin.actorUserId,
        actorIdentityId: admin.actorIdentityId,
        actorGroupId: null,
        isActive: true
      });
    }
  }

  for (let i = 0; i < membershipsToInsert.length; i += BATCH_SIZE) {
    const chunk = membershipsToInsert.slice(i, i + BATCH_SIZE);
    // eslint-disable-next-line no-await-in-loop
    const inserted = (await knex(TableName.Membership).insert(chunk).returning("id")) as { id: string }[];
    const roleRows = inserted.map((row) => ({
      membershipId: row.id,
      role: PkiResourceRole.FullAccess,
      isTemporary: false
    }));
    // eslint-disable-next-line no-await-in-loop
    await knex(TableName.MembershipRole).insert(roleRows);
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
