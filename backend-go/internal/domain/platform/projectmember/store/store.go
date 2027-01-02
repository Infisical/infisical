// Package store reads the user memberships of a project.
package store

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/projectmember/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// Store reads project memberships held by users. Every method is scoped to one organization;
// memberships without a role and memberships of ghost users are not returned.
type Store interface {
	Updates
	Removals
	Additions
	Identities
	ListByProject(ctx context.Context, orgID uuid.UUID, projectID string) ([]models.Membership, error)
	FindByUser(ctx context.Context, orgID uuid.UUID, projectID string, userID uuid.UUID) (*models.Membership, error)
	// FindByUsername is not scoped to an organization: the project alone selects the rows.
	FindByUsername(ctx context.Context, projectID, username string) (*models.Membership, error)
	// FindMemberUserID resolves a project membership ID of the organization, in any of its
	// projects, to the user holding it.
	FindMemberUserID(ctx context.Context, orgID, membershipID uuid.UUID) (*uuid.UUID, error)
	// FindProjectOrgID returns the organization owning the project.
	FindProjectOrgID(ctx context.Context, projectID string) (*uuid.UUID, error)
	FindFederatedUsername(ctx context.Context, projectID, identifier string) (username string, ambiguous bool, err error)
	// ListAvailableUsers returns the organization's users who can be added to the project:
	// active in the organization, directly or only through an active group, and not yet a
	// direct member of the project. A user whose own organization membership is inactive is
	// not available even when a group would bring them in.
	ListAvailableUsers(ctx context.Context, orgID uuid.UUID, projectID string) ([]models.User, error)
}

type postgres struct {
	conn pgtx.Conn
}

// NewPostgres returns the Store backed by the memberships, membership_roles and users tables.
func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

func queryErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to query project memberships").WithErrf("projectmember.%s: %w", op, err)
}

// membershipsSQL yields one row per granted role; the inner join on membership_roles drops
// memberships without roles, as the TS DAL does.
const membershipsSQL = `
	SELECT m.id, m."scopeProjectId", m."createdAt",
	       u.id, u.username, u.email, u."firstName", u."lastName",
	       mr.id, mr.role, r.id, r.name, r.slug, mr."isTemporary", mr."temporaryMode", mr."temporaryRange",
	       mr."temporaryAccessStartTime", mr."temporaryAccessEndTime"
	FROM memberships m
	JOIN users u ON u.id = m."actorUserId"
	JOIN membership_roles mr ON mr."membershipId" = m.id
	LEFT JOIN roles r ON r.id = mr."customRoleId"
	WHERE m.scope = 'project' AND m."scopeProjectId" = @projectId AND u."isGhost" = false`

const inOrgSQL = ` AND m."scopeOrgId" = @orgId`

func (s *postgres) ListByProject(ctx context.Context, orgID uuid.UUID, projectID string) ([]models.Membership, error) {
	memberships, err := s.query(ctx, membershipsSQL+inOrgSQL, pgx.NamedArgs{"orgId": orgID, "projectId": projectID})
	if err != nil {
		return nil, queryErr("ListByProject", err)
	}
	return memberships, nil
}

func (s *postgres) FindByUser(ctx context.Context, orgID uuid.UUID, projectID string, userID uuid.UUID) (*models.Membership, error) {
	memberships, err := s.query(ctx, membershipsSQL+inOrgSQL+` AND m."actorUserId" = @userId`,
		pgx.NamedArgs{"orgId": orgID, "projectId": projectID, "userId": userID})
	if err != nil {
		return nil, queryErr("FindByUser", err)
	}
	if len(memberships) == 0 {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	return &memberships[0], nil
}

func (s *postgres) FindByUsername(ctx context.Context, projectID, username string) (*models.Membership, error) {
	memberships, err := s.query(ctx, membershipsSQL+` AND u.username = @username`,
		pgx.NamedArgs{"projectId": projectID, "username": username})
	if err != nil {
		return nil, queryErr("FindByUsername", err)
	}
	if len(memberships) == 0 {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	return &memberships[0], nil
}

// query folds the role rows of each membership into one Membership.
func (s *postgres) query(ctx context.Context, sql string, args pgx.NamedArgs) ([]models.Membership, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, sql+` ORDER BY m."createdAt", m.id, mr."createdAt", mr.id`, args)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	memberships := []models.Membership{}
	for rows.Next() {
		var m models.Membership
		var role models.Role
		if err := rows.Scan(&m.ID, &m.ProjectID, &m.CreatedAt,
			&m.User.ID, &m.User.Username, &m.User.Email, &m.User.FirstName, &m.User.LastName,
			&role.ID, &role.Role, &role.CustomRoleID, &role.CustomRoleName, &role.CustomRoleSlug, &role.IsTemporary,
			&role.TemporaryMode, &role.TemporaryRange, &role.TemporaryAccessStartTime, &role.TemporaryAccessEndTime); err != nil {
			return nil, err
		}
		if last := len(memberships) - 1; last >= 0 && memberships[last].ID == m.ID {
			memberships[last].Roles = append(memberships[last].Roles, role)
			continue
		}
		m.Roles = []models.Role{role}
		memberships = append(memberships, m)
	}
	return memberships, rows.Err()
}

func (s *postgres) FindMemberUserID(ctx context.Context, orgID, membershipID uuid.UUID) (*uuid.UUID, error) {
	var userID *uuid.UUID
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `
		SELECT "actorUserId" FROM memberships
		WHERE scope = 'project' AND id = @id AND "scopeOrgId" = @orgId LIMIT 1`,
		pgx.NamedArgs{"id": membershipID, "orgId": orgID}).Scan(&userID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	if err != nil {
		return nil, queryErr("FindMemberUserID", err)
	}
	return userID, nil
}

func (s *postgres) FindProjectOrgID(ctx context.Context, projectID string) (*uuid.UUID, error) {
	var orgID uuid.UUID
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT "orgId" FROM projects WHERE id = @id`,
		pgx.NamedArgs{"id": projectID}).Scan(&orgID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	if err != nil {
		return nil, queryErr("FindProjectOrgID", err)
	}
	return &orgID, nil
}

func (s *postgres) ListAvailableUsers(ctx context.Context, orgID uuid.UUID, projectID string) ([]models.User, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT u.id, u.username, u.email, u."firstName", u."lastName"
		FROM users u
		WHERE u."isGhost" = false
		  AND (
		    u.id IN (SELECT "actorUserId" FROM memberships
		             WHERE scope = 'organization' AND "scopeOrgId" = @orgId AND "actorUserId" IS NOT NULL AND "isActive" = true)
		    OR (
		      u.id IN (SELECT ugm."userId" FROM user_group_membership ugm
		               JOIN memberships gm ON gm."actorGroupId" = ugm."groupId"
		               WHERE gm.scope = 'organization' AND gm."scopeOrgId" = @orgId AND gm."isActive" = true)
		      AND u.id NOT IN (SELECT "actorUserId" FROM memberships
		                       WHERE scope = 'organization' AND "scopeOrgId" = @orgId AND "actorUserId" IS NOT NULL)
		    )
		  )
		  AND u.id NOT IN (SELECT "actorUserId" FROM memberships
		                   WHERE scope = 'project' AND "scopeProjectId" = @projectId AND "actorUserId" IS NOT NULL)
		ORDER BY u.username, u.id`, pgx.NamedArgs{"orgId": orgID, "projectId": projectID})
	if err != nil {
		return nil, queryErr("ListAvailableUsers", err)
	}
	defer rows.Close()

	users := []models.User{}
	for rows.Next() {
		var u models.User
		if err := rows.Scan(&u.ID, &u.Username, &u.Email, &u.FirstName, &u.LastName); err != nil {
			return nil, queryErr("ListAvailableUsers", err)
		}
		users = append(users, u)
	}
	if err := rows.Err(); err != nil {
		return nil, queryErr("ListAvailableUsers", err)
	}
	return users, nil
}
