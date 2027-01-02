package store

import (
	"context"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/organizations/models"
	"github.com/infisical/api/internal/platform/permission"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const billableActors = `
WITH orgs AS (
	SELECT id FROM organizations WHERE @org::uuid IS NULL OR id = @org OR "rootOrgId" = @org
), live_projects AS (
	SELECT id, type FROM projects WHERE "orgId" IN (SELECT id FROM orgs) AND "deleteAfter" IS NULL
), actors AS (
	SELECT DISTINCT 'user' AS kind, u.id
	FROM memberships m JOIN users u ON u.id = m."actorUserId"
	WHERE m.scope = 'organization' AND m."scopeOrgId" IN (SELECT id FROM orgs)
		AND NOT u."isGhost" AND u."isAccepted"
	UNION ALL
	SELECT 'identity', id FROM identities WHERE "orgId" IN (SELECT id FROM orgs)
), project_access AS (
	SELECT 'user' AS kind, m."actorUserId" AS actor_id, p.type
	FROM memberships m JOIN live_projects p ON p.id = m."scopeProjectId"
	WHERE m.scope = 'project' AND m."actorUserId" IS NOT NULL
	UNION ALL
	SELECT 'identity', m."actorIdentityId", p.type
	FROM memberships m JOIN live_projects p ON p.id = m."scopeProjectId"
	WHERE m.scope = 'project' AND m."actorIdentityId" IS NOT NULL
	UNION ALL
	SELECT 'user', g."userId", p.type
	FROM user_group_membership g JOIN memberships m ON g."groupId" = m."actorGroupId"
	JOIN live_projects p ON p.id = m."scopeProjectId"
	WHERE m.scope = 'project' AND NOT g."isPending"
	UNION ALL
	SELECT 'identity', g."identityId", p.type
	FROM identity_group_membership g JOIN memberships m ON g."groupId" = m."actorGroupId"
	JOIN live_projects p ON p.id = m."scopeProjectId"
	WHERE m.scope = 'project'
), billable AS (
	SELECT a.kind, a.id
	FROM actors a LEFT JOIN project_access pa ON pa.kind = a.kind AND pa.actor_id = a.id
	GROUP BY a.kind, a.id
	HAVING count(pa.actor_id) = 0 OR bool_or(pa.type = ANY(@types))
)
`

func billableArgs(orgID *uuid.UUID) pgx.NamedArgs {
	return pgx.NamedArgs{"org": orgID, "types": []string{
		string(permission.ActionProjectTypeSecretManager), string(permission.ActionProjectTypeKMS),
	}}
}

func (s *postgres) CountBillableOrgActors(ctx context.Context, orgID *uuid.UUID) (models.BillableActors, error) {
	var counts models.BillableActors
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, billableActors+`
		SELECT count(*) FILTER (WHERE kind = 'user'), count(*) FILTER (WHERE kind = 'identity') FROM billable`,
		billableArgs(orgID)).Scan(&counts.Users, &counts.Identities)
	if err != nil {
		return models.BillableActors{}, queryFailed("organizations.CountBillableOrgActors", err)
	}
	return counts, nil
}

func (s *postgres) GetBillableIdentityOwnershipBreakdown(ctx context.Context, orgID *uuid.UUID) ([]models.IdentityOwnership, error) {
	return readRows(ctx, s.conn.Reader(pgtx.Replica), "organizations.GetBillableIdentityOwnershipBreakdown", billableActors+`
		SELECT i."orgId", i."projectId", count(*) FROM identities i JOIN billable b ON b.id = i.id AND b.kind = 'identity'
		GROUP BY i."orgId", i."projectId"`, billableArgs(orgID), pgx.RowToStructByPos[models.IdentityOwnership])
}

func (s *postgres) LockBillableActorCount(ctx context.Context, rootID *uuid.UUID) error {
	scope := "instance"
	if rootID != nil {
		scope = rootID.String()
	}
	if err := s.conn.Lock(ctx, "org-billable-actor-count:"+scope); err != nil {
		return queryFailed("organizations.LockBillableActorCount", err)
	}
	return nil
}
