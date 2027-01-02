package store

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/certificates/certificatetemplate/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

const templateColumns = `t.id::text, t."caId"::text, t."pkiCollectionId"::text, t.name, t."commonName",
	t."subjectAlternativeName", t.ttl, t."keyUsages", t."extendedKeyUsages", t."createdAt", t."updatedAt"`

const returningColumns = `id::text, "caId"::text, "pkiCollectionId"::text, name, "commonName",
	"subjectAlternativeName", ttl, "keyUsages", "extendedKeyUsages", "createdAt", "updatedAt", '', ''`

func dbErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to access certificate template").WithErrf("certificatetemplate.%s: %w", op, err)
}

func scanTemplate(row pgx.Row) (*models.Template, error) {
	var r models.Record
	err := row.Scan(&r.ID, &r.CAID, &r.PkiCollectionID, &r.Name, &r.CommonName, &r.SubjectAlternativeName, &r.TTL,
		&r.KeyUsages, &r.ExtendedKeyUsages, &r.CreatedAt, &r.UpdatedAt, &r.ProjectID, &r.CAName)
	if err != nil {
		return nil, err
	}
	return models.RestoreTemplate(r), nil
}

func one(op string, row pgx.Row) (*models.Template, error) {
	t, err := scanTemplate(row)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, dbErr(op, err)
	}
	return t, nil
}

func (s *postgres) FindByID(ctx context.Context, id string) (*models.Template, error) {
	// Templates of external CAs have no internal CA row, so the inner join hides them as the TS DAL does.
	return one("FindByID", s.conn.Reader(pgtx.Replica).QueryRow(ctx, `
		SELECT `+templateColumns+`, ca."projectId", ica."friendlyName"
		FROM certificate_templates t
		JOIN certificate_authorities ca ON ca.id = t."caId"
		JOIN projects p ON p.id = ca."projectId"
		JOIN internal_certificate_authorities ica ON ica."caId" = ca.id
		WHERE t.id = @id`, pgx.NamedArgs{"id": id}))
}

func (s *postgres) FindByName(ctx context.Context, projectID, name string) (*models.Template, error) {
	return one("FindByName", s.conn.Reader(pgtx.Replica).QueryRow(ctx, `
		SELECT `+templateColumns+`, ca."projectId", ca.name
		FROM certificate_templates t
		JOIN certificate_authorities ca ON ca.id = t."caId"
		WHERE t.name = @name AND ca."projectId" = @projectId
		LIMIT 1`, pgx.NamedArgs{"name": name, "projectId": projectID}))
}

func (s *postgres) List(ctx context.Context, projectID string, limit, offset int) ([]models.Template, int, error) {
	args := pgx.NamedArgs{"projectId": projectID}
	query := `
		SELECT ` + templateColumns + `, ca."projectId", ca.name, COUNT(*) OVER() AS count
		FROM certificate_templates t
		JOIN certificate_authorities ca ON ca.id = t."caId"
		WHERE ca."projectId" = @projectId`
	// A zero limit or offset is not applied, as knex skips falsy values.
	if limit > 0 {
		query += ` LIMIT @limit`
		args["limit"] = limit
	}
	if offset > 0 {
		query += ` OFFSET @offset`
		args["offset"] = offset
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, query, args)
	if err != nil {
		return nil, 0, dbErr("List", err)
	}
	defer rows.Close()
	var (
		out   []models.Template
		total int
	)
	for rows.Next() {
		var r models.Record
		if err := rows.Scan(&r.ID, &r.CAID, &r.PkiCollectionID, &r.Name, &r.CommonName, &r.SubjectAlternativeName, &r.TTL,
			&r.KeyUsages, &r.ExtendedKeyUsages, &r.CreatedAt, &r.UpdatedAt, &r.ProjectID, &r.CAName, &total); err != nil {
			return nil, 0, dbErr("List", err)
		}
		out = append(out, *models.RestoreTemplate(r))
	}
	if err := rows.Err(); err != nil {
		return nil, 0, dbErr("List", err)
	}
	return out, total, nil
}

func writeArgs(r models.Record) pgx.NamedArgs {
	return pgx.NamedArgs{
		"id": r.ID, "caId": r.CAID, "pkiCollectionId": r.PkiCollectionID, "name": r.Name, "commonName": r.CommonName,
		"subjectAlternativeName": r.SubjectAlternativeName, "ttl": r.TTL, "keyUsages": r.KeyUsages,
		"extendedKeyUsages": r.ExtendedKeyUsages,
	}
}

func (s *postgres) Create(ctx context.Context, t *models.Template) (*models.Template, error) {
	return one("Create", s.conn.Writer().QueryRow(ctx, `
		INSERT INTO certificate_templates ("caId", "pkiCollectionId", name, "commonName", "subjectAlternativeName", ttl, "keyUsages", "extendedKeyUsages")
		VALUES (@caId, @pkiCollectionId, @name, @commonName, @subjectAlternativeName, @ttl, @keyUsages, @extendedKeyUsages)
		RETURNING `+returningColumns, writeArgs(t.Record())))
}

func (s *postgres) Update(ctx context.Context, t *models.Template) (*models.Template, error) {
	return one("Update", s.conn.Writer().QueryRow(ctx, `
		UPDATE certificate_templates SET "caId" = @caId, "pkiCollectionId" = @pkiCollectionId, name = @name,
			"commonName" = @commonName, "subjectAlternativeName" = @subjectAlternativeName, ttl = @ttl,
			"keyUsages" = @keyUsages, "extendedKeyUsages" = @extendedKeyUsages, "updatedAt" = NOW()
		WHERE id = @id
		RETURNING `+returningColumns, writeArgs(t.Record())))
}

func (s *postgres) Delete(ctx context.Context, id string) (*models.Template, error) {
	return one("Delete", s.conn.Writer().QueryRow(ctx,
		`DELETE FROM certificate_templates WHERE id = @id RETURNING `+returningColumns, pgx.NamedArgs{"id": id}))
}
