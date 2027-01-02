package server

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"

	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
)

// licenseOrgDirectory answers License's questions about organizations by reading their tables.
// TODO(port): organizations. Replace with the organizations domain's service once it is ported.
type licenseOrgDirectory struct {
	db pg.DB
}

func (d licenseOrgDirectory) FindRootOrgID(ctx context.Context, orgID string) (string, error) {
	var rootOrgID string
	err := d.db.Replica().QueryRow(ctx,
		`SELECT COALESCE("rootOrgId", id)::text FROM organizations WHERE id::text = @orgId`,
		pgx.NamedArgs{"orgId": orgID}).Scan(&rootOrgID)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", errutil.DatabaseErr("Find root org id").WithErrf("licenseOrgDirectory.FindRootOrgID(orgID=%s): %w", orgID, err)
	}
	return rootOrgID, nil
}

// InstanceOrgID is the oldest root org, which a self-hosted license locks to. "" when none exists yet.
func (d licenseOrgDirectory) InstanceOrgID(ctx context.Context) (string, error) {
	var orgID string
	err := d.db.Replica().QueryRow(ctx, `
		SELECT id::text FROM organizations
		WHERE "rootOrgId" IS NULL AND "parentOrgId" IS NULL
		ORDER BY "createdAt" ASC, id ASC LIMIT 1`).Scan(&orgID)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", errutil.DatabaseErr("Find instance org id").WithErrf("licenseOrgDirectory.InstanceOrgID: %w", err)
	}
	return orgID, nil
}

// billableScopesSQL defines who is billable: an org member or identity that is in a Secret
// Manager or KMS project, or in no project at all (directly or through a group). Actors only in
// other products' projects do not count. A NULL @orgId covers every org.
const billableScopesSQL = `
WITH orgs AS (
	SELECT id FROM organizations
	WHERE @orgId::text IS NULL OR id::text = @orgId OR "rootOrgId"::text = @orgId
), counted_projects AS (
	SELECT id FROM projects
	WHERE "deleteAfter" IS NULL AND type IN ('secret-manager', 'kms') AND "orgId" IN (SELECT id FROM orgs)
), all_projects AS (
	SELECT id FROM projects WHERE "deleteAfter" IS NULL AND "orgId" IN (SELECT id FROM orgs)
), org_users AS (
	SELECT DISTINCT m."actorUserId" AS id
	FROM memberships m JOIN users u ON u.id = m."actorUserId"
	WHERE m.scope = 'organization' AND m."scopeOrgId" IN (SELECT id FROM orgs)
		AND m."actorUserId" IS NOT NULL AND u."isGhost" = false AND u."isAccepted" = true
), org_identities AS (
	SELECT DISTINCT id FROM identities WHERE "orgId" IN (SELECT id FROM orgs)
), counted_members AS (
	SELECT 'u' AS kind, m."actorUserId" AS "entityId" FROM memberships m
	WHERE m.scope = 'project' AND m."actorUserId" IS NOT NULL
		AND m."scopeProjectId" IN (SELECT id FROM counted_projects) AND m."actorUserId" IN (SELECT id FROM org_users)
	UNION
	SELECT 'i', m."actorIdentityId" FROM memberships m
	WHERE m.scope = 'project' AND m."actorIdentityId" IS NOT NULL
		AND m."scopeProjectId" IN (SELECT id FROM counted_projects) AND m."actorIdentityId" IN (SELECT id FROM org_identities)
	UNION
	SELECT 'u', ugm."userId" FROM user_group_membership ugm JOIN memberships mg ON mg."actorGroupId" = ugm."groupId"
	WHERE mg.scope = 'project' AND ugm."isPending" = false
		AND mg."scopeProjectId" IN (SELECT id FROM counted_projects) AND ugm."userId" IN (SELECT id FROM org_users)
	UNION
	SELECT 'i', igm."identityId" FROM identity_group_membership igm JOIN memberships mg ON mg."actorGroupId" = igm."groupId"
	WHERE mg.scope = 'project'
		AND mg."scopeProjectId" IN (SELECT id FROM counted_projects) AND igm."identityId" IN (SELECT id FROM org_identities)
), projectless_users AS (
	SELECT ou.id FROM org_users ou
	WHERE NOT EXISTS (
		SELECT 1 FROM memberships m
		WHERE m.scope = 'project' AND m."actorUserId" = ou.id AND m."scopeProjectId" IN (SELECT id FROM all_projects)
	) AND NOT EXISTS (
		SELECT 1 FROM user_group_membership ugm JOIN memberships mg ON mg."actorGroupId" = ugm."groupId"
		WHERE mg.scope = 'project' AND ugm."isPending" = false AND ugm."userId" = ou.id
			AND mg."scopeProjectId" IN (SELECT id FROM all_projects)
	)
), projectless_identities AS (
	SELECT oi.id FROM org_identities oi
	WHERE NOT EXISTS (
		SELECT 1 FROM memberships m
		WHERE m.scope = 'project' AND m."actorIdentityId" = oi.id AND m."scopeProjectId" IN (SELECT id FROM all_projects)
	) AND NOT EXISTS (
		SELECT 1 FROM identity_group_membership igm JOIN memberships mg ON mg."actorGroupId" = igm."groupId"
		WHERE mg.scope = 'project' AND igm."identityId" = oi.id
			AND mg."scopeProjectId" IN (SELECT id FROM all_projects)
	)
)`

func billableScopeArgs(scope licensemodels.UsageScope) pgx.NamedArgs {
	if orgID, ok := scope.OrgID(); ok {
		return pgx.NamedArgs{"orgId": orgID}
	}
	return pgx.NamedArgs{"orgId": nil}
}

func (d licenseOrgDirectory) CountBillableActors(ctx context.Context, scope licensemodels.UsageScope) (users, identities int, err error) {
	err = d.db.Replica().QueryRow(ctx, billableScopesSQL+`
		SELECT
			(SELECT count(*) FROM counted_members WHERE kind = 'u') + (SELECT count(*) FROM projectless_users),
			(SELECT count(*) FROM counted_members WHERE kind = 'i') + (SELECT count(*) FROM projectless_identities)`,
		billableScopeArgs(scope)).Scan(&users, &identities)
	if err != nil {
		return 0, 0, errutil.DatabaseErr("CountBillableOrgActors").WithErrf("licenseOrgDirectory.CountBillableActors: %w", err)
	}
	return users, identities, nil
}

// BillableIdentityOwnership attributes each billable identity to where it was created, not to its
// memberships, so the billed total splits exactly once.
func (d licenseOrgDirectory) BillableIdentityOwnership(ctx context.Context, scope licensemodels.UsageScope) ([]licensemodels.UsageAttribution, error) {
	rows, err := d.db.Replica().Query(ctx, billableScopesSQL+`
		SELECT i."orgId"::text, i."projectId"::text, count(i.id)
		FROM identities i
		WHERE i.id IN (
			SELECT "entityId" FROM counted_members WHERE kind = 'i'
			UNION SELECT id FROM projectless_identities
		)
		GROUP BY i."orgId", i."projectId"`, billableScopeArgs(scope))
	if err != nil {
		return nil, errutil.DatabaseErr("GetBillableIdentityOwnershipBreakdown").WithErrf("licenseOrgDirectory.BillableIdentityOwnership: %w", err)
	}
	attributions, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (licensemodels.UsageAttribution, error) {
		var attribution licensemodels.UsageAttribution
		err := row.Scan(&attribution.OrgID, &attribution.ProjectID, &attribution.Count)
		return attribution, err
	})
	if err != nil {
		return nil, errutil.DatabaseErr("GetBillableIdentityOwnershipBreakdown").WithErrf("licenseOrgDirectory.BillableIdentityOwnership: %w", err)
	}
	return attributions, nil
}
