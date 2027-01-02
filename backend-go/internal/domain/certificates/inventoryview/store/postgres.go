package store

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/infisical/api/internal/domain/certificates/inventoryview/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

const columns = `id, "projectId", "applicationId", name, filters, columns, "createdByUserId", "isShared", "createdAt", "updatedAt"`

func dbErr(op string, err error) error {
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == "23505" {
		return ErrDuplicateName
	}
	return errutil.DatabaseErr("Failed to access certificate inventory view").WithErrf("inventoryview.%s: %w", op, err)
}

func scan(row pgx.Row) (*models.View, error) {
	var r models.Record
	if err := row.Scan(&r.ID, &r.ProjectID, &r.ApplicationID, &r.Name, &r.Filters, &r.Columns, &r.CreatedByUserID,
		&r.IsShared, &r.CreatedAt, &r.UpdatedAt); err != nil {
		return nil, err
	}
	return models.RestoreView(r), nil
}

func scanOne(op string, row pgx.Row) (*models.View, error) {
	v, err := scan(row)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, dbErr(op, err)
	}
	return v, nil
}

func (s *postgres) FindByID(ctx context.Context, id uuid.UUID) (*models.View, error) {
	return scanOne("FindByID", s.conn.Reader(pgtx.Replica).QueryRow(ctx,
		`SELECT `+columns+` FROM certificate_inventory_views WHERE id = @id`, pgx.NamedArgs{"id": id}))
}

func (s *postgres) ListVisible(ctx context.Context, projectID string, userID uuid.UUID, applicationID *uuid.UUID) ([]*models.View, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx,
		`SELECT `+columns+` FROM certificate_inventory_views
		 WHERE "projectId" = @projectId
		   AND "applicationId" IS NOT DISTINCT FROM @applicationId
		   AND ("isShared" = true OR ("createdByUserId" = @userId AND "isShared" = false))
		 ORDER BY name ASC`,
		pgx.NamedArgs{"projectId": projectID, "applicationId": applicationID, "userId": userID})
	if err != nil {
		return nil, dbErr("ListVisible", err)
	}
	defer rows.Close()
	var out []*models.View
	for rows.Next() {
		v, err := scan(rows)
		if err != nil {
			return nil, dbErr("ListVisible", err)
		}
		out = append(out, v)
	}
	if err := rows.Err(); err != nil {
		return nil, dbErr("ListVisible", err)
	}
	return out, nil
}

func (s *postgres) Create(ctx context.Context, v *models.View) (*models.View, error) {
	r := v.Record()
	return scanOne("Create", s.conn.Writer().QueryRow(ctx,
		`INSERT INTO certificate_inventory_views (id, "projectId", "applicationId", name, filters, columns, "createdByUserId", "isShared")
		 VALUES (@id, @projectId, @applicationId, @name, @filters, @columns, @createdByUserId, @isShared) RETURNING `+columns,
		pgx.NamedArgs{"id": r.ID, "projectId": r.ProjectID, "applicationId": r.ApplicationID, "name": r.Name,
			"filters": string(r.Filters), "columns": nullableJSON(r.Columns), "createdByUserId": r.CreatedByUserID, "isShared": r.IsShared}))
}

func (s *postgres) Update(ctx context.Context, v *models.View) (*models.View, error) {
	r := v.Record()
	return scanOne("Update", s.conn.Writer().QueryRow(ctx,
		`UPDATE certificate_inventory_views SET name = @name, filters = @filters, columns = @columns, "isShared" = @isShared
		 WHERE id = @id RETURNING `+columns,
		pgx.NamedArgs{"id": r.ID, "name": r.Name, "filters": string(r.Filters), "columns": nullableJSON(r.Columns), "isShared": r.IsShared}))
}

func (s *postgres) Delete(ctx context.Context, id uuid.UUID) error {
	if _, err := s.conn.Writer().Exec(ctx, `DELETE FROM certificate_inventory_views WHERE id = @id`, pgx.NamedArgs{"id": id}); err != nil {
		return dbErr("Delete", err)
	}
	return nil
}

func nullableJSON(b []byte) *string {
	if b == nil {
		return nil
	}
	s := string(b)
	return &s
}
