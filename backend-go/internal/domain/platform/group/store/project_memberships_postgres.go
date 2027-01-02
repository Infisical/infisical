package store

import (
	"context"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/group/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// projectMembershipsSQL yields one row per granted role; the inner join on membership_roles
// drops memberships without roles, as the TS DAL does.
const projectMembershipsSQL = `
	SELECT m.id, m."scopeProjectId", m."createdAt", m."updatedAt",
	       g.id, g.name, g.slug, g."orgId",
	       mr.id, mr.role, r.slug, r.name, mr."isTemporary", mr."temporaryMode", mr."temporaryRange",
	       mr."temporaryAccessStartTime", mr."temporaryAccessEndTime", mr."createdAt", mr."updatedAt"
	FROM memberships m
	JOIN groups g ON g.id = m."actorGroupId"
	JOIN membership_roles mr ON mr."membershipId" = m.id
	LEFT JOIN roles r ON r.id = mr."customRoleId"
	WHERE m."actorGroupId" IS NOT NULL AND m.scope = 'project'
	  AND m."scopeOrgId" = @orgId AND m."scopeProjectId" = @projectId`

func (s *postgres) ListProjectMemberships(ctx context.Context, orgID uuid.UUID, projectID string) ([]models.ProjectMembership, error) {
	memberships, err := s.queryProjectMemberships(ctx, pgtx.Replica, projectMembershipsSQL, pgx.NamedArgs{"orgId": orgID, "projectId": projectID})
	if err != nil {
		return nil, listErr("ListProjectMemberships", err)
	}
	return memberships, nil
}

func (s *postgres) FindProjectMembership(ctx context.Context, orgID uuid.UUID, projectID string, groupID uuid.UUID) (*models.ProjectMembership, error) {
	// Canonical creation reads the membership it has just written.
	memberships, err := s.queryProjectMemberships(ctx, pgtx.Primary, projectMembershipsSQL+` AND m."actorGroupId" = @groupId`,
		pgx.NamedArgs{"orgId": orgID, "projectId": projectID, "groupId": groupID})
	if err != nil {
		return nil, listErr("FindProjectMembership", err)
	}
	if len(memberships) == 0 {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	return &memberships[0], nil
}

// queryProjectMemberships folds the role rows of each membership into one ProjectMembership.
func (s *postgres) queryProjectMemberships(ctx context.Context, from pgtx.ReadFrom, sql string, args pgx.NamedArgs) ([]models.ProjectMembership, error) {
	rows, err := s.conn.Reader(from).Query(ctx, sql+` ORDER BY LOWER(g.name), m.id, mr."createdAt", mr.id`, args)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	memberships := []models.ProjectMembership{}
	for rows.Next() {
		var m models.ProjectMembership
		var role models.MembershipRole
		if err := rows.Scan(&m.ID, &m.ProjectID, &m.CreatedAt, &m.UpdatedAt,
			&m.Group.ID, &m.Group.Name, &m.Group.Slug, &m.Group.OwnerOrgID,
			&role.ID, &role.Role, &role.CustomRoleSlug, &role.CustomRoleName, &role.IsTemporary, &role.TemporaryMode, &role.TemporaryRange,
			&role.TemporaryAccessStartTime, &role.TemporaryAccessEndTime, &role.CreatedAt, &role.UpdatedAt); err != nil {
			return nil, err
		}
		if last := len(memberships) - 1; last >= 0 && memberships[last].ID == m.ID {
			memberships[last].Roles = append(memberships[last].Roles, role)
			continue
		}
		m.Roles = []models.MembershipRole{role}
		memberships = append(memberships, m)
	}
	return memberships, rows.Err()
}
