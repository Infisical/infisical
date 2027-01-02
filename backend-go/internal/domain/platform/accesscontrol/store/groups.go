package store

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// ErrGroupNameOrSlugTaken is what Insert and Save return when another group of the org uses the name or slug.
func ErrGroupNameOrSlugTaken() error {
	return errutil.BadRequest("This name or slug is already in use by another group in your organization. Please choose a different one.")
}

// OwnGroupsQuery narrows an org's own groups; nil fields do not filter. The name is matched exactly.
type OwnGroupsQuery struct {
	OrgID uuid.UUID
	Name  *string
	ID    *uuid.UUID
}

// Groups stores the groups an org owns. It reads the groups table alone, so a root org's group linked
// into a sub-org is not one of the sub-org's. Lookups return (nil, nil) when absent.
type Groups interface {
	Insert(ctx context.Context, group *models.Group) (*models.Group, error)
	Save(ctx context.Context, group *models.Group) (*models.Group, error)
	// FindByIDForUpdate locks the row, so a rename decided on it is not lost to a concurrent one.
	FindByIDForUpdate(ctx context.Context, id uuid.UUID) (*models.Group, error)
	FindOwnedByOrg(ctx context.Context, orgID, id uuid.UUID) (*models.Group, error)
	FindOwnedByOrgByName(ctx context.Context, orgID uuid.UUID, name string) (*models.Group, error)
	// ListOwnedByOrg orders by id so pages neither skip nor repeat. A limit of 0 means no limit.
	ListOwnedByOrg(ctx context.Context, query OwnGroupsQuery, offset, limit int) ([]*models.Group, error)
	CountOwnedByOrg(ctx context.Context, query OwnGroupsQuery) (int, error)
	// CountInOrgTree counts the groups of the org's root and every org under it.
	CountInOrgTree(ctx context.Context, orgID uuid.UUID, from pgtx.ReadFrom) (int, error)
}

type groupsPostgres struct {
	conn pgtx.Conn
}

func NewGroupsPostgres(conn pgtx.Conn) Groups { return &groupsPostgres{conn: conn} }

const groupColumns = `id, "orgId", name, slug, "createdAt", "updatedAt"`

func scanGroup(row pgx.Row) (*models.Group, error) {
	var record models.GroupRecord
	err := row.Scan(&record.ID, &record.OrgID, &record.Name, &record.Slug, &record.CreatedAt, &record.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return models.RestoreGroup(record), nil
}

func (s *groupsPostgres) write(ctx context.Context, name, sql string, group *models.Group) (*models.Group, error) {
	record := group.Record()
	stored, err := scanGroup(s.conn.Writer().QueryRow(ctx, sql+` RETURNING `+groupColumns,
		pgx.NamedArgs{"id": record.ID, "orgId": record.OrgID, "name": record.Name, "slug": record.Slug}))
	if err != nil {
		if pgCode(err) == pgUniqueViolation {
			return nil, ErrGroupNameOrSlugTaken()
		}
		return nil, errutil.DatabaseErr("%s", name).WithErr(err)
	}
	if stored == nil {
		return nil, errutil.DatabaseErr("%s", name).WithErrf("group %s no longer exists", record.ID)
	}
	return stored, nil
}

func (s *groupsPostgres) Insert(ctx context.Context, group *models.Group) (*models.Group, error) {
	return s.write(ctx, "CreateGroup", `INSERT INTO groups (id, "orgId", name, slug) VALUES (@id, @orgId, @name, @slug)`, group)
}

func (s *groupsPostgres) Save(ctx context.Context, group *models.Group) (*models.Group, error) {
	return s.write(ctx, "UpdateGroup", `UPDATE groups SET name = @name, slug = @slug WHERE id = @id`, group)
}

func (s *groupsPostgres) one(ctx context.Context, q pg.Querier, name, sql string, args pgx.NamedArgs) (*models.Group, error) {
	group, err := scanGroup(q.QueryRow(ctx, `SELECT `+groupColumns+` FROM groups WHERE `+sql, args))
	if err != nil {
		return nil, errutil.DatabaseErr("%s", name).WithErr(err)
	}
	return group, nil
}

func (s *groupsPostgres) FindByIDForUpdate(ctx context.Context, id uuid.UUID) (*models.Group, error) {
	return s.one(ctx, s.conn.Writer(), "FindGroupByIdForUpdate", `id = @id FOR UPDATE`, pgx.NamedArgs{"id": id})
}

func (s *groupsPostgres) FindOwnedByOrg(ctx context.Context, orgID, id uuid.UUID) (*models.Group, error) {
	return s.one(ctx, s.conn.Reader(pgtx.Replica), "FindGroupOwnedByOrg", `id = @id AND "orgId" = @orgId LIMIT 1`,
		pgx.NamedArgs{"id": id, "orgId": orgID})
}

func (s *groupsPostgres) FindOwnedByOrgByName(ctx context.Context, orgID uuid.UUID, name string) (*models.Group, error) {
	return s.one(ctx, s.conn.Reader(pgtx.Replica), "FindGroupOwnedByOrgByName", `name = @name AND "orgId" = @orgId LIMIT 1`,
		pgx.NamedArgs{"name": name, "orgId": orgID})
}

func ownedByOrg(query OwnGroupsQuery) (string, pgx.NamedArgs) {
	where, args := `"orgId" = @orgId`, pgx.NamedArgs{"orgId": query.OrgID}
	if query.Name != nil {
		where += ` AND name = @name`
		args["name"] = *query.Name
	}
	if query.ID != nil {
		where += ` AND id = @id`
		args["id"] = *query.ID
	}
	return where, args
}

func (s *groupsPostgres) ListOwnedByOrg(ctx context.Context, query OwnGroupsQuery, offset, limit int) ([]*models.Group, error) {
	where, args := ownedByOrg(query)
	sql := `SELECT ` + groupColumns + ` FROM groups WHERE ` + where + ` ORDER BY id ASC`
	if limit > 0 {
		sql += ` LIMIT @limit`
		args["limit"] = limit
	}
	if offset > 0 {
		sql += ` OFFSET @offset`
		args["offset"] = offset
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, sql, args)
	if err != nil {
		return nil, errutil.DatabaseErr("ListGroupsOwnedByOrg").WithErr(err)
	}
	defer rows.Close()
	var groups []*models.Group
	for rows.Next() {
		group, err := scanGroup(rows)
		if err != nil {
			return nil, errutil.DatabaseErr("ListGroupsOwnedByOrg").WithErr(err)
		}
		groups = append(groups, group)
	}
	if err := rows.Err(); err != nil {
		return nil, errutil.DatabaseErr("ListGroupsOwnedByOrg").WithErr(err)
	}
	return groups, nil
}

func (s *groupsPostgres) CountOwnedByOrg(ctx context.Context, query OwnGroupsQuery) (int, error) {
	where, args := ownedByOrg(query)
	var count int
	if err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT count(*) FROM groups WHERE `+where, args).Scan(&count); err != nil {
		return 0, errutil.DatabaseErr("CountGroupsOwnedByOrg").WithErr(err)
	}
	return count, nil
}

func (s *groupsPostgres) CountInOrgTree(ctx context.Context, orgID uuid.UUID, from pgtx.ReadFrom) (int, error) {
	var count int
	err := s.conn.Reader(from).QueryRow(ctx, `
		SELECT count(*) FROM groups WHERE "orgId" IN (
			SELECT id FROM organizations
			WHERE id = (SELECT coalesce("rootOrgId", id) FROM organizations WHERE id = @orgId)
			   OR "rootOrgId" = (SELECT coalesce("rootOrgId", id) FROM organizations WHERE id = @orgId)
		)`, pgx.NamedArgs{"orgId": orgID}).Scan(&count)
	if err != nil {
		return 0, errutil.DatabaseErr("CountGroupsInOrgTree").WithErr(err)
	}
	return count, nil
}
