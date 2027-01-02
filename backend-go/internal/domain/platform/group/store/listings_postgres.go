package store

import (
	"context"
	"slices"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/group/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func listErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to query groups").WithErrf("group.%s: %w", op, err)
}

func (s *postgres) ListAvailableGroups(ctx context.Context, orgID, rootOrgID uuid.UUID) ([]models.AvailableGroup, error) {
	if orgID == rootOrgID {
		return []models.AvailableGroup{}, nil
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT g.id, g.name, g.slug
		FROM groups g
		JOIN memberships m ON g.id = m."actorGroupId"
		WHERE m.scope = 'organization' AND m."scopeOrgId" = @rootOrgId
		  AND g.id NOT IN (
			SELECT "actorGroupId" FROM memberships
			WHERE "actorGroupId" IS NOT NULL AND "scopeOrgId" = @orgId AND scope = 'organization')`,
		pgx.NamedArgs{"orgId": orgID, "rootOrgId": rootOrgID})
	if err != nil {
		return nil, listErr("ListAvailableGroups", err)
	}
	groups, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (models.AvailableGroup, error) {
		var g models.AvailableGroup
		return g, row.Scan(&g.ID, &g.Name, &g.Slug)
	})
	if err != nil {
		return nil, listErr("ListAvailableGroups", err)
	}
	return groups, nil
}

// limitClause mirrors the TS DAL: a zero limit means no limit.
func limitClause(limit int) string {
	if limit > 0 {
		return " LIMIT @limit"
	}
	return ""
}

func (s *postgres) ListPossibleUsers(ctx context.Context, q *UsersQuery) ([]models.PossibleUser, int, error) {
	sql := `
		SELECT u.id, u.email, u.username, u."firstName", u."lastName", ugm."groupId", ugm."createdAt", count(*) OVER() AS total_count
		FROM memberships m
		JOIN users u ON m."actorUserId" = u.id
		LEFT JOIN user_group_membership ugm ON ugm."userId" = u.id AND ugm."groupId" = @groupId
		WHERE m."scopeOrgId" = @orgId AND m.scope = 'organization' AND m."actorUserId" IS NOT NULL AND u."isGhost" = false`
	args := pgx.NamedArgs{"orgId": q.OrgID, "groupId": q.GroupID, "offset": q.Offset, "limit": q.Limit}
	switch {
	case q.Search != "":
		sql += ` AND CONCAT_WS(' ', u."firstName", u."lastName", lower(u.username), lower(u.email)) ILIKE @search`
		args["search"] = "%" + q.Search + "%"
	case q.Username != "":
		sql += ` AND lower(u.username) ILIKE @username`
		args["username"] = "%" + q.Username + "%"
	}
	switch q.Filter {
	case models.UserFilterExistingMembers:
		sql += ` AND ugm."createdAt" IS NOT NULL`
	case models.UserFilterNonMembers:
		sql += ` AND ugm."createdAt" IS NULL`
	}
	sql += ` ORDER BY u."firstName" ASC OFFSET @offset` + limitClause(q.Limit)

	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, sql, args)
	if err != nil {
		return nil, 0, listErr("ListPossibleUsers", err)
	}
	total := 0
	users, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (models.PossibleUser, error) {
		var u models.PossibleUser
		var groupID *uuid.UUID
		var joinedAt *time.Time
		if err := row.Scan(&u.ID, &u.Email, &u.Username, &u.FirstName, &u.LastName, &groupID, &joinedAt, &total); err != nil {
			return u, err
		}
		u.IsPartOfGroup, u.JoinedGroupAt = groupID != nil, joinedAt
		return u, nil
	})
	if err != nil {
		return nil, 0, listErr("ListPossibleUsers", err)
	}
	return users, total, nil
}

func (s *postgres) ListPossibleMachineIdentities(ctx context.Context, q *MachineIdentitiesQuery) ([]models.PossibleMachineIdentity, int, error) {
	sql := `
		SELECT i.id, i.name, igm."groupId", igm."createdAt", count(*) OVER() AS total_count
		FROM memberships m
		JOIN identities i ON m."actorIdentityId" = i.id
		LEFT JOIN identity_group_membership igm ON igm."identityId" = i.id AND igm."groupId" = @groupId
		WHERE m."scopeOrgId" = @orgId AND m.scope = 'organization' AND m."actorIdentityId" IS NOT NULL AND i."projectId" IS NULL`
	args := pgx.NamedArgs{"orgId": q.OrgID, "groupId": q.GroupID, "offset": q.Offset, "limit": q.Limit}
	if q.Search != "" {
		sql += ` AND LOWER(i.name) ILIKE @search`
		args["search"] = "%" + q.Search + "%"
	}
	switch q.Filter {
	case models.MachineIdentityFilterAssigned:
		sql += ` AND igm."createdAt" IS NOT NULL`
	case models.MachineIdentityFilterNonAssigned:
		sql += ` AND igm."createdAt" IS NULL`
	}
	sql += ` ORDER BY i.name ASC OFFSET @offset` + limitClause(q.Limit)

	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, sql, args)
	if err != nil {
		return nil, 0, listErr("ListPossibleMachineIdentities", err)
	}
	total := 0
	identities, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (models.PossibleMachineIdentity, error) {
		var i models.PossibleMachineIdentity
		var groupID *uuid.UUID
		var joinedAt *time.Time
		if err := row.Scan(&i.ID, &i.Name, &groupID, &joinedAt, &total); err != nil {
			return i, err
		}
		i.IsPartOfGroup, i.JoinedGroupAt = groupID != nil, joinedAt
		return i, nil
	})
	if err != nil {
		return nil, 0, listErr("ListPossibleMachineIdentities", err)
	}
	return identities, total, nil
}

func (s *postgres) FindInOrg(ctx context.Context, orgID, groupID uuid.UUID) (*models.OrgGroup, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT g.id, g.name, g.slug, g."orgId"
		FROM memberships m
		JOIN groups g ON g.id = m."actorGroupId"
		JOIN membership_roles mr ON mr."membershipId" = m.id
		WHERE m."scopeOrgId" = @orgId AND m."actorGroupId" = @groupId AND m.scope = 'organization'
		LIMIT 1`, pgx.NamedArgs{"orgId": orgID, "groupId": groupID})
	if err != nil {
		return nil, listErr("FindInOrg", err)
	}
	groups, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (models.OrgGroup, error) {
		var g models.OrgGroup
		return g, row.Scan(&g.ID, &g.Name, &g.Slug, &g.OwnerOrgID)
	})
	if err != nil {
		return nil, listErr("FindInOrg", err)
	}
	if len(groups) == 0 {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	return &groups[0], nil
}

func (s *postgres) ListMembers(ctx context.Context, q *MembersQuery) ([]models.Member, int, error) {
	includeUsers := len(q.MemberTypes) == 0 || slices.Contains(q.MemberTypes, models.MemberTypeUser)
	includeIdentities := len(q.MemberTypes) == 0 || slices.Contains(q.MemberTypes, models.MemberTypeMachineIdentity)

	sql := `
		SELECT
			CASE WHEN m."actorUserId" IS NOT NULL THEN ugm."createdAt" ELSE igm."createdAt" END,
			u.email, u.username, u."firstName", u."lastName", u.id::text, i.id::text, i.name,
			m."actorUserId" IS NOT NULL AS is_user,
			count(*) OVER() AS total_count
		FROM memberships m
		LEFT JOIN users u ON m."actorUserId" = u.id
		LEFT JOIN identities i ON m."actorIdentityId" = i.id
		LEFT JOIN user_group_membership ugm ON ugm."userId" = u.id AND ugm."groupId" = @groupId
		LEFT JOIN identity_group_membership igm ON igm."identityId" = i.id AND igm."groupId" = @groupId
		WHERE m."scopeOrgId" = @orgId AND m.scope = 'organization'
		  AND ((m."actorUserId" IS NOT NULL AND ugm."createdAt" IS NOT NULL AND u."isGhost" = false)
		    OR (m."actorIdentityId" IS NOT NULL AND igm."createdAt" IS NOT NULL AND i."projectId" IS NULL))`
	switch {
	case includeUsers && includeIdentities:
		sql += ` AND (m."actorUserId" IS NOT NULL OR m."actorIdentityId" IS NOT NULL)`
	case includeUsers:
		sql += ` AND m."actorUserId" IS NOT NULL`
	case includeIdentities:
		sql += ` AND m."actorIdentityId" IS NOT NULL`
	}
	args := pgx.NamedArgs{"orgId": q.OrgID, "groupId": q.GroupID, "offset": q.Offset, "limit": q.Limit}
	if q.Search != "" {
		sql += ` AND (CONCAT_WS(' ', u."firstName", u."lastName", lower(u.username)) ILIKE @search OR LOWER(i.name) ILIKE @search)`
		args["search"] = "%" + q.Search + "%"
	}
	direction := "ASC"
	if q.Descending {
		direction = "DESC"
	}
	sql += ` ORDER BY LOWER(COALESCE(NULLIF(TRIM(CONCAT_WS(' ', u."firstName", u."lastName")), ''), u.username, u.email, i.name)) ` +
		direction + ` OFFSET @offset` + limitClause(q.Limit)

	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, sql, args)
	if err != nil {
		return nil, 0, listErr("ListMembers", err)
	}
	total := 0
	members, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (models.Member, error) {
		var m models.Member
		var username, userID, identityID, identityName *string
		var isUser bool
		if err := row.Scan(&m.JoinedGroupAt, &m.Email, &username, &m.FirstName, &m.LastName, &userID, &identityID, &identityName, &isUser, &total); err != nil {
			return m, err
		}
		if isUser {
			m.Type, m.ID, m.Username = models.MemberTypeUser, deref(userID), deref(username)
		} else {
			m.Type, m.ID, m.IdentityName = models.MemberTypeMachineIdentity, deref(identityID), deref(identityName)
			m.Email, m.FirstName, m.LastName = nil, nil, nil
		}
		return m, nil
	})
	if err != nil {
		return nil, 0, listErr("ListMembers", err)
	}
	return members, total, nil
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

func (s *postgres) ListProjects(ctx context.Context, q *ProjectsQuery) ([]models.Project, int, error) {
	sql := `
		SELECT p.id, p.name, p.slug, p.description, p.type, m."createdAt", count(*) OVER() AS total_count
		FROM projects p
		LEFT JOIN memberships m ON p.id = m."scopeProjectId" AND m."actorGroupId" = @groupId AND m.scope = 'project'
		WHERE p."orgId" = @orgId AND p."deleteAfter" IS NULL`
	args := pgx.NamedArgs{"orgId": q.OrgID, "groupId": q.GroupID, "offset": q.Offset, "limit": q.Limit}
	if q.Search != "" {
		sql += ` AND CONCAT_WS(' ', p.name, p.slug, p.description) ILIKE @search`
		args["search"] = "%" + q.Search + "%"
	}
	switch q.Filter {
	case models.ProjectFilterAssigned:
		sql += ` AND m.id IS NOT NULL`
	case models.ProjectFilterUnassigned:
		sql += ` AND m.id IS NULL`
	}
	direction := "ASC"
	if q.Descending {
		direction = "DESC"
	}
	sql += ` ORDER BY LOWER(p.name) ` + direction + ` OFFSET @offset` + limitClause(q.Limit)

	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, sql, args)
	if err != nil {
		return nil, 0, listErr("ListProjects", err)
	}
	total := 0
	projects, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (models.Project, error) {
		var p models.Project
		return p, row.Scan(&p.ID, &p.Name, &p.Slug, &p.Description, &p.Type, &p.JoinedGroupAt, &total)
	})
	if err != nil {
		return nil, 0, listErr("ListProjects", err)
	}
	return projects, total, nil
}
