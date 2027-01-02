package store

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/infisical/api/internal/domain/certificates/pkiapplication/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/pg/sqlfilter"
)

type postgres struct {
	conn pgtx.Conn
}

// NewPostgres returns the Store backed by pki_applications and pki_application_profiles.
//
// It also reads and writes tables other domains own, as the TS DALs do: memberships and
// membership_roles (the creator's admin membership, the memberships of a deleted application),
// pki_certificate_profiles, pki_syncs and alerts.
// TODO(port): access-control, certificate-policies-profiles, pki-sync-alerts-discovery, alerting.
func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

const columns = `id, "projectId", name, description, "createdAt", "updatedAt"`

type row struct {
	ID          uuid.UUID `db:"id"`
	ProjectID   string    `db:"projectId"`
	Name        string    `db:"name"`
	Description *string   `db:"description"`
	CreatedAt   time.Time `db:"createdAt"`
	UpdatedAt   time.Time `db:"updatedAt"`
}

func (r row) record() models.Record {
	return models.Record{ID: r.ID, ProjectID: r.ProjectID, Name: r.Name, Description: r.Description, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt}
}

func dbErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to query pki applications").WithErrf("%s: %w", op, err)
}

func isUniqueViolation(err error) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == "23505"
}

func one(rows pgx.Rows, queryErr error, op string) (*models.Application, error) {
	if queryErr != nil {
		return nil, dbErr(op, queryErr)
	}
	r, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[row])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	if isUniqueViolation(err) {
		return nil, fmt.Errorf("%s: %w", op, ErrNameTaken)
	}
	if err != nil {
		return nil, dbErr(op, err)
	}
	return models.RestoreApplication(r.record()), nil
}

func (s *postgres) Create(ctx context.Context, app *models.Application) (*models.Application, error) {
	rec := app.Record()
	rows, err := s.conn.Writer().Query(ctx, `
		INSERT INTO pki_applications (id, "projectId", name, description)
		VALUES (@id, @projectId, @name, @description)
		RETURNING `+columns, pgx.NamedArgs{"id": rec.ID, "projectId": rec.ProjectID, "name": rec.Name, "description": rec.Description})
	return one(rows, err, "pkiapplication.Create")
}

func (s *postgres) FindByID(ctx context.Context, id uuid.UUID) (*models.Application, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+columns+` FROM pki_applications WHERE id = @id`, pgx.NamedArgs{"id": id})
	return one(rows, err, "pkiapplication.FindByID")
}

func (s *postgres) FindByName(ctx context.Context, projectID, name string) (*models.Application, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx,
		`SELECT `+columns+` FROM pki_applications WHERE "projectId" = @projectId AND name = @name LIMIT 1`,
		pgx.NamedArgs{"projectId": projectID, "name": name})
	return one(rows, err, "pkiapplication.FindByName")
}

var orderColumns = map[models.ListOrder]string{
	models.OrderByName:             `a.name`,
	models.OrderByProfileCount:     `"profileCount"`,
	models.OrderByMemberCount:      `"memberCount"`,
	models.OrderByCertificateCount: `"certificateCount"`,
	models.OrderByCreatedAt:        `a."createdAt"`,
}

func listConditions(projectID, search string, ids []uuid.UUID) (string, pgx.NamedArgs) {
	where := `a."projectId" = @projectId`
	args := pgx.NamedArgs{"projectId": projectID}
	if search != "" {
		where += ` AND (a.name ILIKE @search OR a.description ILIKE @search)`
		args["search"] = "%" + sqlfilter.EscapeLike(search) + "%"
	}
	if ids != nil {
		where += ` AND a.id = ANY(@ids)`
		args["ids"] = ids
	}
	return where, args
}

type listRow struct {
	row
	ProfileCount     int `db:"profileCount"`
	MemberCount      int `db:"memberCount"`
	CertificateCount int `db:"certificateCount"`
}

func (s *postgres) List(ctx context.Context, projectID string, filter models.ListFilter) ([]models.ListItem, error) {
	orderBy, ok := orderColumns[filter.OrderBy]
	if !ok {
		orderBy = orderColumns[models.OrderByCreatedAt]
	}
	direction := "DESC"
	if filter.OrderDirection == models.Ascending {
		direction = "ASC"
	}
	where, args := listConditions(projectID, filter.Search, filter.ApplicationIDs)
	args["limit"], args["offset"] = filter.Limit, filter.Offset
	args["resourceType"] = models.ResourceType
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT a.id, a."projectId", a.name, a.description, a."createdAt", a."updatedAt",
			COALESCE(pc.count, 0)::int AS "profileCount",
			COALESCE(mc.count, 0)::int AS "memberCount",
			COALESCE(cc.count, 0)::int AS "certificateCount"
		FROM pki_applications a
		LEFT JOIN (SELECT "applicationId", count(*) AS count FROM pki_application_profiles GROUP BY "applicationId") pc
			ON pc."applicationId" = a.id
		LEFT JOIN (SELECT "scopeResourceId", count(*) AS count FROM memberships
			WHERE scope = 'resource' AND "scopeProjectId" = @projectId AND "scopeResourceType" = @resourceType
			GROUP BY "scopeResourceId") mc ON mc."scopeResourceId" = a.id::text
		LEFT JOIN (SELECT "applicationId", count(*) AS count FROM certificates
			WHERE "applicationId" IS NOT NULL AND "deletedAt" IS NULL GROUP BY "applicationId") cc
			ON cc."applicationId" = a.id
		WHERE `+where+`
		ORDER BY `+orderBy+` `+direction+`, a.id `+direction+`
		LIMIT @limit OFFSET @offset`, args)
	if err != nil {
		return nil, dbErr("pkiapplication.List", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[listRow])
	if err != nil {
		return nil, dbErr("pkiapplication.List", err)
	}
	items := make([]models.ListItem, len(found))
	for i, r := range found {
		items[i] = models.ListItem{Application: r.record(), ProfileCount: r.ProfileCount, MemberCount: r.MemberCount, CertificateCount: r.CertificateCount}
	}
	return items, nil
}

func (s *postgres) Count(ctx context.Context, projectID, search string, applicationIDs []uuid.UUID) (int, error) {
	where, args := listConditions(projectID, search, applicationIDs)
	var count int
	if err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT count(*) FROM pki_applications a WHERE `+where, args).Scan(&count); err != nil {
		return 0, dbErr("pkiapplication.Count", err)
	}
	return count, nil
}

func (s *postgres) CountInOrgTree(ctx context.Context, orgID uuid.UUID) (int, error) {
	var count int
	// A cap check must see applications just committed.
	err := s.conn.Reader(pgtx.Primary).QueryRow(ctx, `
		SELECT count(id) FROM pki_applications WHERE "projectId" IN (
			SELECT id FROM projects WHERE type = 'certificate-manager' AND "deleteAfter" IS NULL
			AND "orgId" IN `+sqlfilter.OrgTreeIDs("@orgId")+`)`, pgx.NamedArgs{"orgId": orgID}).Scan(&count)
	if err != nil {
		return 0, dbErr("pkiapplication.CountInOrgTree", err)
	}
	return count, nil
}

func (s *postgres) Save(ctx context.Context, app *models.Application) (*models.Application, error) {
	rec := app.Record()
	rows, err := s.conn.Writer().Query(ctx, `
		UPDATE pki_applications SET name = @name, description = @description, "updatedAt" = now()
		WHERE id = @id RETURNING `+columns, pgx.NamedArgs{"id": rec.ID, "name": rec.Name, "description": rec.Description})
	return one(rows, err, "pkiapplication.Save")
}

func (s *postgres) Delete(ctx context.Context, id uuid.UUID) error {
	if _, err := s.conn.Writer().Exec(ctx, `DELETE FROM pki_applications WHERE id = @id`, pgx.NamedArgs{"id": id}); err != nil {
		return dbErr("pkiapplication.Delete", err)
	}
	return nil
}

func (s *postgres) LockForDelete(ctx context.Context, projectID string) error {
	if err := s.conn.LockID(ctx, keystore.PgLockDeletePkiApplication(projectID)); err != nil {
		return dbErr("pkiapplication.LockForDelete", err)
	}
	if err := s.conn.LockID(ctx, keystore.PgLockDeletePkiSync(projectID)); err != nil {
		return dbErr("pkiapplication.LockForDelete", err)
	}
	return nil
}

func (s *postgres) LockByID(ctx context.Context, id uuid.UUID) error {
	rows, err := s.conn.Writer().Query(ctx, `SELECT id FROM pki_applications WHERE id = @id FOR UPDATE`, pgx.NamedArgs{"id": id})
	if err != nil {
		return dbErr("pkiapplication.LockByID", err)
	}
	rows.Close()
	return rows.Err()
}

func (s *postgres) FindLiveIDs(ctx context.Context, projectID string, ids []string) ([]string, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	// Called while deleting an application, in its transaction.
	rows, err := s.conn.Reader(pgtx.Primary).Query(ctx,
		`SELECT id::text FROM pki_applications WHERE "projectId" = @projectId AND id = ANY(@ids::uuid[])`,
		pgx.NamedArgs{"projectId": projectID, "ids": ids})
	if err != nil {
		return nil, dbErr("pkiapplication.FindLiveIDs", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, dbErr("pkiapplication.FindLiveIDs", err)
	}
	return found, nil
}
