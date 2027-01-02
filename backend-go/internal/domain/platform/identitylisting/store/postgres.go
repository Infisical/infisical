package store

import (
	"context"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/identitylisting/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

const scopeFilter = `
	m."scopeOrgId" = @orgId::uuid AND m."actorIdentityId" IS NOT NULL
	AND (
		(@includeOrg AND m.scope = 'organization')
		OR (m.scope = 'project' AND (@allProjects OR m."scopeProjectId" = ANY(@projectIds::text[])))
	)
	AND (@identityId::uuid IS NULL OR m."actorIdentityId" = @identityId::uuid)`

func (s *postgres) ListScopeMemberships(ctx context.Context, q models.ScopeQuery) ([]models.Membership, error) {
	if !q.IncludeOrg && !q.AllProjects && len(q.ProjectIDs) == 0 {
		return []models.Membership{}, nil
	}
	projectIDs := q.ProjectIDs
	if projectIDs == nil {
		projectIDs = []string{}
	}
	args := pgx.NamedArgs{"orgId": q.OrgID, "includeOrg": q.IncludeOrg, "allProjects": q.AllProjects,
		"projectIds": projectIDs, "identityId": q.IdentityID}
	reader := s.conn.Reader(pgtx.Replica)
	rows, err := reader.Query(ctx, `
		SELECT m.id, m.scope, m."scopeOrgId", m."scopeProjectId", m."actorIdentityId", m."lastLoginAuthMethod",
		       m."lastLoginTime", m."createdAt", m."updatedAt"
		FROM memberships m WHERE `+scopeFilter, args)
	if err != nil {
		return nil, errutil.DatabaseErr("List scope identity memberships").WithErrf("identitylisting.ListScopeMemberships(org=%s): %w", q.OrgID, err)
	}
	memberships, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (models.Membership, error) {
		var m models.Membership
		var scope string
		err := row.Scan(&m.ID, &scope, &m.OrgID, &m.ProjectID, &m.IdentityID, &m.LastLoginAuthMethod,
			&m.LastLoginTime, &m.CreatedAt, &m.UpdatedAt)
		m.Scope = models.Scope(scope)
		return m, err
	})
	if err != nil {
		return nil, errutil.DatabaseErr("List scope identity memberships").WithErrf("identitylisting.ListScopeMemberships(org=%s): %w", q.OrgID, err)
	}
	if len(memberships) == 0 {
		return memberships, nil
	}
	rows, err = reader.Query(ctx, `
		SELECT mr."membershipId", mr.id, mr.role, mr."customRoleId", r.slug, r.name, r.description, r.permissions,
		       mr."isTemporary", mr."temporaryMode", mr."temporaryRange", mr."temporaryAccessStartTime",
		       mr."temporaryAccessEndTime", mr."createdAt", mr."updatedAt"
		FROM membership_roles mr
		LEFT JOIN roles r ON r.id = mr."customRoleId"
		WHERE mr."membershipId" IN (SELECT m.id FROM memberships m WHERE `+scopeFilter+`)
		ORDER BY mr."createdAt" ASC, mr.id ASC`, args)
	if err != nil {
		return nil, errutil.DatabaseErr("List scope identity memberships").WithErrf("identitylisting.ListScopeMemberships roles(org=%s): %w", q.OrgID, err)
	}
	type assignment struct {
		membershipID uuid.UUID
		role         models.Role
	}
	assignments, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (assignment, error) {
		var a assignment
		r := &a.role
		err := row.Scan(&a.membershipID, &r.ID, &r.Role, &r.CustomRoleID, &r.CustomRoleSlug, &r.CustomRoleName,
			&r.CustomRoleDescription, &r.CustomRolePermissions, &r.IsTemporary, &r.TemporaryMode, &r.TemporaryRange,
			&r.TemporaryAccessStartTime, &r.TemporaryAccessEndTime, &r.CreatedAt, &r.UpdatedAt)
		return a, err
	})
	if err != nil {
		return nil, errutil.DatabaseErr("List scope identity memberships").WithErrf("identitylisting.ListScopeMemberships roles(org=%s): %w", q.OrgID, err)
	}
	index := make(map[uuid.UUID]int, len(memberships))
	for i, m := range memberships {
		index[m.ID] = i
	}
	for _, a := range assignments {
		if i, ok := index[a.membershipID]; ok {
			memberships[i].Roles = append(memberships[i].Roles, a.role)
		}
	}
	return memberships, nil
}

func (s *postgres) ListOrgLogins(ctx context.Context, orgIDs, identityIDs []uuid.UUID) ([]models.Login, error) {
	if len(orgIDs) == 0 || len(identityIDs) == 0 {
		return []models.Login{}, nil
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT m."actorIdentityId", m."scopeOrgId", m."lastLoginTime", m."lastLoginAuthMethod"
		FROM memberships m
		WHERE m.scope = 'organization' AND m."scopeOrgId" = ANY(@orgIds::uuid[])
		  AND m."actorIdentityId" = ANY(@identityIds::uuid[]) AND m."lastLoginTime" IS NOT NULL`,
		pgx.NamedArgs{"orgIds": orgIDs, "identityIds": identityIDs})
	if err != nil {
		return nil, errutil.DatabaseErr("List identity org logins").WithErrf("identitylisting.ListOrgLogins: %w", err)
	}
	logins, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (models.Login, error) {
		var l models.Login
		err := row.Scan(&l.IdentityID, &l.OrgID, &l.Time, &l.AuthMethod)
		return l, err
	})
	if err != nil {
		return nil, errutil.DatabaseErr("List identity org logins").WithErrf("identitylisting.ListOrgLogins: %w", err)
	}
	return logins, nil
}
