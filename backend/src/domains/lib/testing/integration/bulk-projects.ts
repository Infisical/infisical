import { TDbClient } from "@app/db";
import { AccessScope, TableName } from "@app/db/schemas";

// More projects than a query may bind (Postgres caps one at 65,535 parameters), so a read that passes them one bind
// each fails on this many.
export const MORE_PROJECTS_THAN_BINDS = 65_600;

// Copies a template project `count` times in one statement, each named `${prefix}-000001` and up so they sort by name,
// and gives `userId` a project membership with the member role in each. Returns nothing: callers count by org.
export const seedBulkProjects = async (
  db: TDbClient,
  {
    templateProjectId,
    orgId,
    userId,
    count,
    prefix
  }: {
    templateProjectId: string;
    orgId: string;
    userId: string;
    count: number;
    prefix: string;
  }
) => {
  const columns = (
    (await db.raw(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ?`,
      [TableName.Project]
    )) as { rows: { column_name: string }[] }
  ).rows
    .map((row) => row.column_name)
    .filter((column) => !["id", "name", "slug"].includes(column))
    .map((column) => `"${column}"`)
    .join(", ");
  await db.raw(
    `INSERT INTO ?? (id, name, slug, ${columns})
     SELECT gen_random_uuid()::text, ? || '-' || lpad(g::text, 6, '0'), ? || '-' || g, ${columns}
     FROM ??, generate_series(1, ?) AS g WHERE id = ?`,
    [TableName.Project, prefix, prefix, TableName.Project, count, templateProjectId]
  );
  await db.raw(
    `INSERT INTO ?? (id, scope, "scopeOrgId", "scopeProjectId", "actorUserId", "isActive")
     SELECT gen_random_uuid(), ?, ?, id, ?, true FROM ?? WHERE "orgId" = ? AND name LIKE ? || '-%'`,
    [TableName.Membership, AccessScope.Project, orgId, userId, TableName.Project, orgId, prefix]
  );
  await db.raw(
    `INSERT INTO ?? (id, "membershipId", role)
     SELECT gen_random_uuid(), m.id, 'member' FROM ?? m
     JOIN ?? p ON p.id = m."scopeProjectId" WHERE m."actorUserId" = ? AND p.name LIKE ? || '-%'`,
    [TableName.MembershipRole, TableName.Membership, TableName.Project, userId, prefix]
  );
  // Fresh statistics, as a live database has: without them the planner treats these tables as near empty and picks
  // plans that take minutes on this many rows.
  await db.raw(`ANALYZE ??, ??, ??`, [TableName.Project, TableName.Membership, TableName.MembershipRole]);
};
