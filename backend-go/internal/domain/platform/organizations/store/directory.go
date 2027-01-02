package store

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/platform/organizations/models"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const directoryColumns = `id, name, slug`
const namesColumns = `id, name, "rootOrgId"`
const mfaColumns = `id, "enforceMfa", "allowedMfaMethods", "ssoMfaTrust"`
const treeRoot = `(SELECT COALESCE("rootOrgId", id) FROM organizations WHERE id = @id)`

func readRows[T any](ctx context.Context, conn pg.Querier, op, query string, args pgx.NamedArgs, scan pgx.RowToFunc[T]) ([]T, error) {
	rows, err := conn.Query(ctx, query, args)
	if err != nil {
		return nil, queryFailed(op, err)
	}
	result, err := pgx.AppendRows(make([]T, 0), rows, scan)
	if err != nil {
		return nil, queryFailed(op, err)
	}
	return result, nil
}

func readRow[T any](ctx context.Context, conn pg.Querier, op, query string, args pgx.NamedArgs, scan pgx.RowToFunc[T]) (*T, error) {
	rows, err := conn.Query(ctx, query, args)
	if err != nil {
		return nil, queryFailed(op, err)
	}
	result, err := pgx.CollectOneRow(rows, scan)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	if err != nil {
		return nil, queryFailed(op, err)
	}
	return &result, nil
}

func readOrganization(ctx context.Context, conn pg.Querier, op, query string, args pgx.NamedArgs) (*models.Organization, error) {
	row, err := readRow(ctx, conn, op, query, args, pgx.RowToStructByName[organizationRow])
	if row == nil || err != nil {
		return nil, err
	}
	return models.Restore(models.Record(*row)), nil
}

func (s *postgres) FindRootOrganization(ctx context.Context, id uuid.UUID) (*models.Organization, error) {
	return readOrganization(ctx, s.conn.Reader(pgtx.Replica), "organizations.FindRootOrganization",
		`SELECT `+organizationColumns+` FROM organizations WHERE id = @id AND "rootOrgId" IS NULL LIMIT 1`, pgx.NamedArgs{"id": id})
}

func (s *postgres) FindRootOrganizationBySlug(ctx context.Context, slug string) (*models.Organization, error) {
	return readOrganization(ctx, s.conn.Reader(pgtx.Replica), "organizations.FindRootOrganizationBySlug",
		`SELECT `+organizationColumns+` FROM organizations WHERE slug = @slug AND "rootOrgId" IS NULL LIMIT 1`, pgx.NamedArgs{"slug": slug})
}

func (s *postgres) FindSubOrganization(ctx context.Context, rootID, id uuid.UUID) (*models.Organization, error) {
	return readOrganization(ctx, s.conn.Reader(pgtx.Replica), "organizations.FindSubOrganization",
		`SELECT `+organizationColumns+` FROM organizations WHERE "rootOrgId" = @root AND id = @id LIMIT 1`, pgx.NamedArgs{"root": rootID, "id": id})
}

func (s *postgres) FindSubOrganizationBySlug(ctx context.Context, parentID uuid.UUID, slug string) (*models.Organization, error) {
	return readOrganization(ctx, s.conn.Reader(pgtx.Replica), "organizations.FindSubOrganizationBySlug",
		`SELECT `+organizationColumns+` FROM organizations WHERE "parentOrgId" = @parent AND slug = @slug LIMIT 1`, pgx.NamedArgs{"parent": parentID, "slug": slug})
}

func (s *postgres) FindSubOrganizationInRootBySlug(ctx context.Context, rootID uuid.UUID, slug string) (*models.Organization, error) {
	return readOrganization(ctx, s.conn.Reader(pgtx.Replica), "organizations.FindSubOrganizationInRootBySlug",
		`SELECT `+organizationColumns+` FROM organizations WHERE "rootOrgId" = @root AND slug = @slug LIMIT 1`, pgx.NamedArgs{"root": rootID, "slug": slug})
}

func (s *postgres) FindOrganizationBySlug(ctx context.Context, slug string) (*models.DirectoryEntry, error) {
	return readRow(ctx, s.conn.Reader(pgtx.Replica), "organizations.FindOrganizationBySlug",
		`SELECT `+directoryColumns+` FROM organizations WHERE slug = @slug LIMIT 1`, pgx.NamedArgs{"slug": slug}, pgx.RowToStructByPos[models.DirectoryEntry])
}

func (s *postgres) ListOrganizations(ctx context.Context, ids []uuid.UUID, from pgtx.ReadFrom) ([]models.DirectoryEntry, error) {
	if len(ids) == 0 {
		return []models.DirectoryEntry{}, nil
	}
	return readRows(ctx, s.conn.Reader(from), "organizations.ListOrganizations",
		`SELECT `+directoryColumns+` FROM organizations WHERE id = ANY(@ids)`, pgx.NamedArgs{"ids": ids}, pgx.RowToStructByPos[models.DirectoryEntry])
}

func (s *postgres) FindCreatedAt(ctx context.Context, id uuid.UUID) (*time.Time, error) {
	return readRow(ctx, s.conn.Reader(pgtx.Replica), "organizations.FindCreatedAt",
		`SELECT "createdAt" FROM organizations WHERE id = @id`, pgx.NamedArgs{"id": id}, pgx.RowTo[time.Time])
}

func (s *postgres) FindRootMfaSettings(ctx context.Context, id uuid.UUID) (*models.MfaSettings, error) {
	return readRow(ctx, s.conn.Reader(pgtx.Replica), "organizations.FindRootMfaSettings",
		`SELECT `+mfaColumns+` FROM organizations WHERE id = `+treeRoot, pgx.NamedArgs{"id": id}, pgx.RowToStructByPos[models.MfaSettings])
}

func (s *postgres) FindOrganizationSettings(ctx context.Context, id uuid.UUID) (*models.Settings, error) {
	return readRow(ctx, s.conn.Reader(pgtx.Replica), "organizations.FindOrganizationSettings",
		`SELECT id, name, "rootOrgId", "mcpEnabled", NULLIF("userTokenExpiration", ''), "enforceMfa", "allowedMfaMethods",
			"ssoMfaTrust", "requireGatewayPools" FROM organizations WHERE id = @id`,
		pgx.NamedArgs{"id": id}, pgx.RowToStructByPos[models.Settings])
}

func (s *postgres) FindAiSettings(ctx context.Context, id uuid.UUID) (*models.AiSettings, error) {
	return readRow(ctx, s.conn.Reader(pgtx.Replica), "organizations.FindAiSettings",
		`SELECT "aiConnectionId", "aiModel" FROM organizations WHERE id = @id`, pgx.NamedArgs{"id": id}, pgx.RowToStructByPos[models.AiSettings])
}

func (s *postgres) UpdateAiSettings(ctx context.Context, id uuid.UUID, settings models.AiSettings) (bool, error) {
	result, err := s.conn.Writer().Exec(ctx, `UPDATE organizations SET "aiConnectionId" = @connection, "aiModel" = @model WHERE id = @id`,
		pgx.NamedArgs{"id": id, "connection": settings.ConnectionID, "model": settings.Model})
	if err != nil {
		return false, queryFailed("organizations.UpdateAiSettings", err)
	}
	return result.RowsAffected() > 0, nil
}

func (s *postgres) ListMfaEnforcingRoots(ctx context.Context, ids []uuid.UUID) ([]models.MfaSettings, error) {
	if len(ids) == 0 {
		return []models.MfaSettings{}, nil
	}
	return readRows(ctx, s.conn.Reader(pgtx.Replica), "organizations.ListMfaEnforcingRoots",
		`SELECT `+mfaColumns+` FROM organizations WHERE "enforceMfa"
			AND id IN (SELECT COALESCE("rootOrgId", id) FROM organizations WHERE id = ANY(@ids))`,
		pgx.NamedArgs{"ids": ids}, pgx.RowToStructByPos[models.MfaSettings])
}

func (s *postgres) FindUserTokenExpiration(ctx context.Context, id uuid.UUID) (*string, error) {
	value, err := readRow(ctx, s.conn.Reader(pgtx.Replica), "organizations.FindUserTokenExpiration",
		`SELECT NULLIF("userTokenExpiration", '') FROM organizations WHERE id = @id`, pgx.NamedArgs{"id": id}, pgx.RowTo[*string])
	if value == nil || err != nil {
		return nil, err
	}
	return *value, nil
}

func (s *postgres) ListOrgNames(ctx context.Context, ids []uuid.UUID, from pgtx.ReadFrom) ([]models.OrganizationName, error) {
	if len(ids) == 0 {
		return []models.OrganizationName{}, nil
	}
	return readRows(ctx, s.conn.Reader(from), "organizations.ListOrgNames",
		`SELECT `+namesColumns+` FROM organizations WHERE id = ANY(@ids)`, pgx.NamedArgs{"ids": ids}, pgx.RowToStructByPos[models.OrganizationName])
}

func (s *postgres) ListOrgTreeNames(ctx context.Context, id uuid.UUID) ([]models.OrganizationName, error) {
	return readRows(ctx, s.conn.Reader(pgtx.Replica), "organizations.ListOrgTreeNames",
		`WITH root AS (SELECT COALESCE("rootOrgId", id) AS id FROM organizations WHERE id = @id)
		 SELECT o.id, o.name, o."rootOrgId" FROM organizations o JOIN root r ON o.id = r.id OR o."rootOrgId" = r.id`,
		pgx.NamedArgs{"id": id}, pgx.RowToStructByPos[models.OrganizationName])
}

func (s *postgres) ListAllOrgNames(ctx context.Context) ([]models.OrganizationName, error) {
	return readRows(ctx, s.conn.Reader(pgtx.Replica), "organizations.ListAllOrgNames",
		`SELECT `+namesColumns+` FROM organizations`, nil, pgx.RowToStructByPos[models.OrganizationName])
}

func (s *postgres) ListRootOrgTrees(ctx context.Context, ids []uuid.UUID, from pgtx.ReadFrom) ([]models.OrgTree, error) {
	if len(ids) == 0 {
		return []models.OrgTree{}, nil
	}
	return readRows(ctx, s.conn.Reader(from), "organizations.ListRootOrgTrees",
		`SELECT r.id, r.name, ARRAY[r.id] || ARRAY(SELECT id FROM organizations WHERE "rootOrgId" = r.id)
		  FROM organizations r WHERE r."rootOrgId" IS NULL AND r.id = ANY(@ids)`,
		pgx.NamedArgs{"ids": ids}, pgx.RowToStructByPos[models.OrgTree])
}

var likeEscaper = strings.NewReplacer("\\", "\\\\", "%", "\\%", "_", "\\_")

func likeContains(s string) string { return "%" + likeEscaper.Replace(s) + "%" }

func (s *postgres) ListRootOrganizations(ctx context.Context, q models.RootOrganizationsQuery) (models.OrganizationPage, error) {
	const op = "organizations.ListRootOrganizations"
	const filter = ` FROM organizations WHERE "rootOrgId" IS NULL AND (@search = '%%' OR name ILIKE @search OR slug ILIKE @search)`
	conn := s.conn.Reader(pgtx.Replica)
	args := pgx.NamedArgs{"search": likeContains(q.Search)}
	var page models.OrganizationPage
	if err := conn.QueryRow(ctx, `SELECT count(*)`+filter, args).Scan(&page.TotalCount); err != nil {
		return page, queryFailed(op, err)
	}
	args["limit"], args["offset"] = q.Limit, q.Offset
	var err error
	page.Organizations, err = readRows(ctx, conn, op, `SELECT `+directoryColumns+filter+` ORDER BY name LIMIT @limit OFFSET @offset`,
		args, pgx.RowToStructByPos[models.DirectoryEntry])
	return page, err
}

func (s *postgres) CountSubOrganizations(ctx context.Context, rootID uuid.UUID) (int, error) {
	var count int
	// The count guards sub-organization creation and must see committed writes.
	err := s.conn.Reader(pgtx.Primary).QueryRow(ctx, `SELECT count(*) FROM organizations WHERE "rootOrgId" = @root`,
		pgx.NamedArgs{"root": rootID}).Scan(&count)
	if err != nil {
		return 0, queryFailed("organizations.CountSubOrganizations", err)
	}
	return count, nil
}

func (s *postgres) ListSubOrganizations(ctx context.Context, q models.SubOrgQuery, orgIDs []uuid.UUID) (models.SubOrgPage, error) {
	const op = "organizations.ListSubOrganizations"
	const filter = ` FROM organizations WHERE "rootOrgId" = @root
		AND (@ids::uuid[] IS NULL OR id = ANY(@ids)) AND name ILIKE @search`
	conn := s.conn.Reader(pgtx.Replica)
	args := pgx.NamedArgs{"root": q.RootOrgID, "ids": orgIDs, "search": likeContains(q.Search)}
	var page models.SubOrgPage
	if err := conn.QueryRow(ctx, `SELECT count(*)`+filter, args).Scan(&page.TotalCount); err != nil {
		return page, queryFailed(op, err)
	}
	direction := "ASC"
	if q.Order == models.SubOrgDescending {
		direction = "DESC"
	}
	args["limit"], args["offset"] = q.PageSize(), q.Offset
	rows, err := readRows(ctx, conn, op, `SELECT `+organizationColumns+filter+` ORDER BY name `+direction+` LIMIT @limit OFFSET @offset`,
		args, pgx.RowToStructByName[organizationRow])
	if err != nil {
		return page, err
	}
	page.SubOrgs = make([]*models.Organization, 0, len(rows))
	for i := range rows {
		page.SubOrgs = append(page.SubOrgs, models.Restore(models.Record(rows[i])))
	}
	return page, nil
}

func (s *postgres) RenameSubOrganization(ctx context.Context, id uuid.UUID, changes models.SubOrgRename) (*models.Organization, error) {
	const op = "organizations.RenameSubOrganization"
	if changes.Name == nil && changes.Slug == nil {
		return nil, queryFailed(op, errors.New("no changes for sub-organization"))
	}
	return readOrganization(ctx, s.conn.Writer(), op,
		`UPDATE organizations SET name = COALESCE(@name, name), slug = COALESCE(@slug, slug)
		 WHERE id = @id AND "rootOrgId" IS NOT NULL RETURNING `+organizationColumns,
		pgx.NamedArgs{"id": id, "name": changes.Name, "slug": changes.Slug})
}
