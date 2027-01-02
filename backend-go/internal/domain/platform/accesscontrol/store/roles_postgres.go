package store

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const (
	pgUniqueViolation     = "23505"
	pgForeignKeyViolation = "23503"
)

func pgCode(err error) string {
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		return pgErr.Code
	}
	return ""
}

// ErrRoleSlugTaken builds the refusal for a slug the owner already uses.
func ErrRoleSlugTaken(slug string) error {
	return errutil.BadRequest("Role with %s already exists", slug)
}

type rolesPostgres struct {
	conn pgtx.Conn
}

func NewRolesPostgres(conn pgtx.Conn) Roles { return &rolesPostgres{conn: conn} }

const roleColumns = `id, name, slug, description, permissions, "orgId", "projectId", "createdAt", "updatedAt"`

// ownerFilter is the WHERE fragment and arguments that narrow roles to one owner.
func ownerFilter(owner models.RoleOwner) (string, pgx.NamedArgs) {
	if owner.IsProject() {
		return `"projectId" = @projectId`, pgx.NamedArgs{"projectId": owner.ProjectID}
	}
	return `"orgId" = @orgId`, pgx.NamedArgs{"orgId": owner.OrgID}
}

func scanRole(row pgx.Row) (*models.Role, error) {
	var record models.RoleRecord
	var orgID *uuid.UUID
	var projectID *string
	err := row.Scan(&record.ID, &record.Name, &record.Slug, &record.Description, &record.Permissions,
		&orgID, &projectID, &record.CreatedAt, &record.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if orgID != nil {
		record.Owner.OrgID = *orgID
	}
	if projectID != nil {
		record.Owner.ProjectID = *projectID
	}
	return models.RestoreRole(record), nil
}

func (s *rolesPostgres) one(ctx context.Context, from pgtx.ReadFrom, name, where string, args pgx.NamedArgs) (*models.Role, error) {
	role, err := scanRole(s.conn.Reader(from).QueryRow(ctx, `SELECT `+roleColumns+` FROM roles WHERE `+where+` LIMIT 1`, args))
	if err != nil {
		return nil, errutil.DatabaseErr("%s", name).WithErr(err)
	}
	return role, nil
}

func (s *rolesPostgres) many(ctx context.Context, name, where string, args pgx.NamedArgs) ([]*models.Role, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+roleColumns+` FROM roles WHERE `+where+` ORDER BY slug ASC`, args)
	if err != nil {
		return nil, errutil.DatabaseErr("%s", name).WithErr(err)
	}
	defer rows.Close()
	var roles []*models.Role
	for rows.Next() {
		role, err := scanRole(rows)
		if err != nil {
			return nil, errutil.DatabaseErr("%s", name).WithErr(err)
		}
		roles = append(roles, role)
	}
	if err := rows.Err(); err != nil {
		return nil, errutil.DatabaseErr("%s", name).WithErr(err)
	}
	return roles, nil
}

func (s *rolesPostgres) count(ctx context.Context, from pgtx.ReadFrom, name, sql string, args pgx.NamedArgs) (int, error) {
	var count int
	if err := s.conn.Reader(from).QueryRow(ctx, sql, args).Scan(&count); err != nil {
		return 0, errutil.DatabaseErr("%s", name).WithErr(err)
	}
	return count, nil
}

func (s *rolesPostgres) FindByID(ctx context.Context, owner models.RoleOwner, id uuid.UUID, from pgtx.ReadFrom) (*models.Role, error) {
	where, args := ownerFilter(owner)
	args["id"] = id
	return s.one(ctx, from, "FindRoleById", `id = @id AND `+where, args)
}

func (s *rolesPostgres) FindProjectRole(ctx context.Context, id uuid.UUID) (*models.Role, error) {
	return s.one(ctx, pgtx.Replica, "FindProjectRole", `id = @id AND "projectId" IS NOT NULL`, pgx.NamedArgs{"id": id})
}

func (s *rolesPostgres) FindBySlug(ctx context.Context, owner models.RoleOwner, slug string) (*models.Role, error) {
	where, args := ownerFilter(owner)
	args["slug"] = slug
	return s.one(ctx, pgtx.Replica, "FindRoleBySlug", `slug = @slug AND `+where, args)
}

func (s *rolesPostgres) FindBySlugs(ctx context.Context, owner models.RoleOwner, slugs []string) ([]*models.Role, error) {
	if len(slugs) == 0 {
		return nil, nil
	}
	where, args := ownerFilter(owner)
	args["slugs"] = slugs
	return s.many(ctx, "Find roles by slug", `slug = ANY(@slugs) AND `+where, args)
}

func (s *rolesPostgres) ListByOwner(ctx context.Context, owner models.RoleOwner) ([]*models.Role, error) {
	where, args := ownerFilter(owner)
	return s.many(ctx, "ListRoles", where, args)
}

func (s *rolesPostgres) ListByProjects(ctx context.Context, projectIDs []string) ([]*models.Role, error) {
	if len(projectIDs) == 0 {
		return nil, nil
	}
	return s.many(ctx, "ListProjectRoles", `"projectId" = ANY(@projectIds)`, pgx.NamedArgs{"projectIds": projectIDs})
}

func (s *rolesPostgres) CountAssignments(ctx context.Context, roleID uuid.UUID) (int, error) {
	return s.count(ctx, pgtx.Replica, "CountRoleAssignments",
		`SELECT count(*) FROM membership_roles WHERE "customRoleId" = @roleId`, pgx.NamedArgs{"roleId": roleID})
}

func (s *rolesPostgres) CountOrgRolesInOrgTree(ctx context.Context, rootOrgID uuid.UUID, from pgtx.ReadFrom) (int, error) {
	// The given org may itself be a sub-org; its tree is its root's.
	return s.count(ctx, from, "CountOrgRolesInOrgTree", `
		SELECT count(*) FROM roles WHERE "orgId" IN (
			SELECT id FROM organizations
			WHERE id = (SELECT coalesce("rootOrgId", id) FROM organizations WHERE id = @orgId)
			   OR "rootOrgId" = (SELECT coalesce("rootOrgId", id) FROM organizations WHERE id = @orgId)
		)`, pgx.NamedArgs{"orgId": rootOrgID})
}

func (s *rolesPostgres) CountProjectRoles(ctx context.Context, projectID string, from pgtx.ReadFrom) (int, error) {
	return s.count(ctx, from, "CountProjectRoles",
		`SELECT count(*) FROM roles WHERE "projectId" = @projectId`, pgx.NamedArgs{"projectId": projectID})
}

func (s *rolesPostgres) Insert(ctx context.Context, role *models.Role) (*models.Role, error) {
	record := role.Record()
	args := pgx.NamedArgs{
		"id": record.ID, "name": record.Name, "slug": record.Slug, "description": record.Description,
		"permissions": string(record.Permissions), "orgId": nil, "projectId": nil,
		"createdAt": record.CreatedAt, "updatedAt": record.UpdatedAt,
	}
	if record.Owner.IsProject() {
		args["projectId"] = record.Owner.ProjectID
	} else {
		args["orgId"] = record.Owner.OrgID
	}
	stored, err := scanRole(s.conn.Writer().QueryRow(ctx, `
		INSERT INTO roles (`+roleColumns+`)
		VALUES (@id, @name, @slug, @description, @permissions::jsonb, @orgId, @projectId, @createdAt, @updatedAt)
		RETURNING `+roleColumns, args))
	if err != nil {
		if pgCode(err) == pgUniqueViolation {
			return nil, ErrRoleSlugTaken(record.Slug)
		}
		return nil, errutil.DatabaseErr("CreateRole").WithErr(err)
	}
	return stored, nil
}

func (s *rolesPostgres) Save(ctx context.Context, role *models.Role) (*models.Role, error) {
	record := role.Record()
	stored, err := scanRole(s.conn.Writer().QueryRow(ctx, `
		UPDATE roles SET name = @name, slug = @slug, description = @description, permissions = @permissions::jsonb
		WHERE id = @id RETURNING `+roleColumns, pgx.NamedArgs{
		"id": record.ID, "name": record.Name, "slug": record.Slug, "description": record.Description,
		"permissions": string(record.Permissions),
	}))
	if err != nil {
		if pgCode(err) == pgUniqueViolation {
			return nil, ErrRoleSlugTaken(record.Slug)
		}
		return nil, errutil.DatabaseErr("UpdateRole").WithErr(err)
	}
	if stored == nil {
		return nil, errutil.DatabaseErr("UpdateRole").WithErrf("role %s no longer exists", record.ID)
	}
	return stored, nil
}

// ErrRoleInUse is the refusal for deleting a role something still references.
func ErrRoleInUse() error {
	return errutil.BadRequest("Role is in use. Re-assign every membership and external group mapping that uses it, then delete this role.")
}

func (s *rolesPostgres) Delete(ctx context.Context, role *models.Role) error {
	_, err := s.conn.Writer().Exec(ctx, `DELETE FROM roles WHERE id = @id`, pgx.NamedArgs{"id": role.ID()})
	if err != nil {
		// An assignment or external group mapping added after the caller counted.
		if pgCode(err) == pgForeignKeyViolation {
			return ErrRoleInUse()
		}
		return errutil.DatabaseErr("DeleteRole").WithErr(err)
	}
	return nil
}
