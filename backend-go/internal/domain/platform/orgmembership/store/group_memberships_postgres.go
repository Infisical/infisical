package store

import (
	"context"
	"fmt"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/orgmembership/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/pg/sqlfilter"
)

// orgGroupMembershipsFrom drops memberships without roles through the inner join on membership_roles, as the TS
// DAL does.
const orgGroupMembershipsFrom = `
	FROM memberships m
	JOIN groups g ON g.id = m."actorGroupId"
	JOIN membership_roles mr ON mr."membershipId" = m.id
	LEFT JOIN roles r ON r.id = mr."customRoleId"
	WHERE m."actorGroupId" IS NOT NULL AND m.scope = 'organization' AND m."scopeOrgId" = @orgId`

const orgGroupMembershipColumns = `
	SELECT m.id, m."createdAt", m."updatedAt", g.id, g.name, g.slug, g."orgId",
	       mr.id, mr.role, r.slug, r.name, mr."isTemporary", mr."temporaryMode", mr."temporaryRange",
	       mr."temporaryAccessStartTime", mr."temporaryAccessEndTime", mr."createdAt", mr."updatedAt"`

func (s *postgres) ListGroupMemberships(ctx context.Context, org uuid.UUID, filter models.GroupMembershipFilter) ([]models.GroupMembership, int, error) {
	args := pgx.NamedArgs{"orgId": org}
	where := ""
	if filter.Search != "" {
		where += ` AND g.name ILIKE @search`
		args["search"] = "%" + sqlfilter.EscapeLike(filter.Search) + "%"
	}
	if len(filter.Roles) > 0 {
		where += ` AND (r.slug = ANY(@roles) OR mr.role = ANY(@roles))`
		args["roles"] = filter.Roles
	}
	reader := s.conn.Reader(pgtx.Replica)
	var total int
	if err := reader.QueryRow(ctx, `SELECT COUNT(DISTINCT m.id)`+orgGroupMembershipsFrom+where, args).Scan(&total); err != nil {
		return nil, 0, errutil.DatabaseErr("List group memberships").WithErrf("orgmembership.ListGroupMemberships(org=%s) count: %w", org, err)
	}

	dir := "ASC"
	if filter.Descending {
		dir = "DESC"
	}
	groupBy, pageOrder, rowOrder := `m.id, g.name`, `LOWER(g.name) `+dir, `LOWER(g.name) `+dir
	switch filter.OrderBy {
	case models.OrderBySlug:
		groupBy += `, g.slug`
		pageOrder, rowOrder = `LOWER(g.slug) `+dir, `LOWER(g.slug) `+dir
	case models.OrderByRole:
		pageOrder = `MIN(LOWER(COALESCE(r.slug, mr.role))) ` + dir
		rowOrder = `LOWER(COALESCE(r.slug, mr.role)) ` + dir
	case models.OrderByName:
	}
	page := `SELECT m.id` + orgGroupMembershipsFrom + where + ` GROUP BY ` + groupBy + ` ORDER BY ` + pageOrder + `, m.id ASC`
	if filter.Limit > 0 {
		page += fmt.Sprintf(` LIMIT %d`, filter.Limit)
	}
	if filter.Offset > 0 {
		page += fmt.Sprintf(` OFFSET %d`, filter.Offset)
	}
	memberships, err := s.queryGroupMemberships(ctx, pgtx.Replica,
		orgGroupMembershipColumns+orgGroupMembershipsFrom+` AND m.id IN (`+page+`) ORDER BY `+rowOrder+`, m.id ASC, mr."createdAt", mr.id`, args)
	if err != nil {
		return nil, 0, errutil.DatabaseErr("List group memberships").WithErrf("orgmembership.ListGroupMemberships(org=%s): %w", org, err)
	}
	return memberships, total, nil
}

func (s *postgres) FindGroupMembership(ctx context.Context, org, group uuid.UUID) (*models.GroupMembership, error) {
	memberships, err := s.queryGroupMemberships(ctx, pgtx.Replica,
		orgGroupMembershipColumns+orgGroupMembershipsFrom+` AND m."actorGroupId" = @groupId ORDER BY m.id, mr."createdAt", mr.id`,
		pgx.NamedArgs{"orgId": org, "groupId": group})
	if err != nil {
		return nil, errutil.DatabaseErr("Find group membership").WithErrf("orgmembership.FindGroupMembership(org=%s, group=%s): %w", org, group, err)
	}
	if len(memberships) == 0 {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	return &memberships[0], nil
}

// queryGroupMemberships folds each membership's role rows into one GroupMembership, in the order its first row came.
func (s *postgres) queryGroupMemberships(ctx context.Context, from pgtx.ReadFrom, sql string, args pgx.NamedArgs) ([]models.GroupMembership, error) {
	rows, err := s.conn.Reader(from).Query(ctx, sql, args)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	memberships := []models.GroupMembership{}
	index := map[uuid.UUID]int{}
	for rows.Next() {
		var m models.GroupMembership
		var role models.GroupRole
		if err := rows.Scan(&m.ID, &m.CreatedAt, &m.UpdatedAt, &m.Group.ID, &m.Group.Name, &m.Group.Slug, &m.Group.OrgID,
			&role.ID, &role.Role, &role.CustomRoleSlug, &role.CustomRoleName, &role.IsTemporary, &role.TemporaryMode, &role.TemporaryRange,
			&role.TemporaryAccessStartTime, &role.TemporaryAccessEndTime, &role.CreatedAt, &role.UpdatedAt); err != nil {
			return nil, err
		}
		if i, ok := index[m.ID]; ok {
			memberships[i].Roles = append(memberships[i].Roles, role)
			continue
		}
		m.Roles = []models.GroupRole{role}
		index[m.ID] = len(memberships)
		memberships = append(memberships, m)
	}
	return memberships, rows.Err()
}
