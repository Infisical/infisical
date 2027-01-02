package store

import (
	"context"
	"errors"
	"fmt"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/certificates/pkicollection/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

const collectionColumns = `id, "projectId", name, description, "createdAt", "updatedAt"`

const itemColumns = `id, "pkiCollectionId", "caId", "certId", "createdAt", "updatedAt"`

func dbErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to access PKI collection").WithErrf("pkicollection.%s: %w", op, err)
}

func scanCollection(op string, row pgx.Row) (*models.Collection, error) {
	var r models.CollectionRecord
	err := row.Scan(&r.ID, &r.ProjectID, &r.Name, &r.Description, &r.CreatedAt, &r.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, dbErr(op, err)
	}
	return models.RestoreCollection(r), nil
}

func scanItem(op string, row pgx.Row) (*models.Item, error) {
	var r models.ItemRecord
	err := row.Scan(&r.ID, &r.CollectionID, &r.CAID, &r.CertID, &r.CreatedAt, &r.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, dbErr(op, err)
	}
	it, err := models.RestoreItem(r)
	if err != nil {
		return nil, dbErr(op, err)
	}
	return it, nil
}

func (s *postgres) FindByID(ctx context.Context, id uuid.UUID) (*models.Collection, error) {
	return scanCollection("FindByID", s.conn.Reader(pgtx.Replica).QueryRow(ctx,
		`SELECT `+collectionColumns+` FROM pki_collections WHERE id = @id`, pgx.NamedArgs{"id": id}))
}

func (s *postgres) Create(ctx context.Context, c *models.Collection) (*models.Collection, error) {
	r := c.Record()
	return scanCollection("Create", s.conn.Writer().QueryRow(ctx,
		`INSERT INTO pki_collections ("projectId", name, description) VALUES (@projectId, @name, @description) RETURNING `+collectionColumns,
		pgx.NamedArgs{"projectId": r.ProjectID, "name": r.Name, "description": r.Description}))
}

func (s *postgres) Update(ctx context.Context, c *models.Collection) (*models.Collection, error) {
	r := c.Record()
	return scanCollection("Update", s.conn.Writer().QueryRow(ctx,
		`UPDATE pki_collections SET name = @name, description = @description, "updatedAt" = NOW() WHERE id = @id RETURNING `+collectionColumns,
		pgx.NamedArgs{"id": r.ID, "name": r.Name, "description": r.Description}))
}

func (s *postgres) Delete(ctx context.Context, id uuid.UUID) error {
	if _, err := s.conn.Writer().Exec(ctx, `DELETE FROM pki_collections WHERE id = @id`, pgx.NamedArgs{"id": id}); err != nil {
		return dbErr("Delete", err)
	}
	return nil
}

func (s *postgres) FindItem(ctx context.Context, collectionID, itemID uuid.UUID) (*models.Item, error) {
	return scanItem("FindItem", s.conn.Reader(pgtx.Replica).QueryRow(ctx,
		`SELECT `+itemColumns+` FROM pki_collection_items WHERE "pkiCollectionId" = @collectionId AND id = @id`,
		pgx.NamedArgs{"collectionId": collectionID, "id": itemID}))
}

func (s *postgres) FindItemFor(ctx context.Context, collectionID uuid.UUID, itemType models.ItemType, targetID uuid.UUID) (*models.Item, error) {
	column := `"certId"`
	if itemType == models.ItemTypeCA {
		column = `"caId"`
	}
	return scanItem("FindItemFor", s.conn.Reader(pgtx.Replica).QueryRow(ctx,
		`SELECT `+itemColumns+` FROM pki_collection_items WHERE "pkiCollectionId" = @collectionId AND `+column+` = @targetId LIMIT 1`,
		pgx.NamedArgs{"collectionId": collectionID, "targetId": targetID}))
}

func (s *postgres) CreateItem(ctx context.Context, it *models.Item) (*models.Item, error) {
	r := it.Record()
	return scanItem("CreateItem", s.conn.Writer().QueryRow(ctx,
		`INSERT INTO pki_collection_items ("pkiCollectionId", "caId", "certId") VALUES (@collectionId, @caId, @certId) RETURNING `+itemColumns,
		pgx.NamedArgs{"collectionId": r.CollectionID, "caId": r.CAID, "certId": r.CertID}))
}

func (s *postgres) DeleteItem(ctx context.Context, id uuid.UUID) error {
	if _, err := s.conn.Writer().Exec(ctx, `DELETE FROM pki_collection_items WHERE id = @id`, pgx.NamedArgs{"id": id}); err != nil {
		return dbErr("DeleteItem", err)
	}
	return nil
}

func (s *postgres) ListItems(ctx context.Context, collectionID uuid.UUID, f ItemFilter) ([]models.ListedItem, error) {
	q := `SELECT i.id, i."pkiCollectionId", i."caId", i."certId", i."createdAt", i."updatedAt",
		COALESCE(ica."notBefore", c."notBefore"), COALESCE(ica."notAfter", c."notAfter"), COALESCE(ica."friendlyName", c."friendlyName")
		FROM pki_collection_items i
		LEFT JOIN internal_certificate_authorities ica ON ica."caId" = i."caId"
		LEFT JOIN certificates c ON c.id = i."certId"
		WHERE i."pkiCollectionId" = @collectionId`
	args := pgx.NamedArgs{"collectionId": collectionID}
	if f.Type != nil {
		switch *f.Type {
		case models.ItemTypeCA:
			q += ` AND i."certId" IS NULL`
		case models.ItemTypeCertificate:
			q += ` AND i."caId" IS NULL`
		}
	}
	q += ` ORDER BY i."createdAt" DESC`
	if f.Limit > 0 {
		q += fmt.Sprintf(" LIMIT %d", f.Limit)
	}
	if f.Offset > 0 {
		q += fmt.Sprintf(" OFFSET %d", f.Offset)
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, q, args)
	if err != nil {
		return nil, dbErr("ListItems", err)
	}
	defer rows.Close()
	var out []models.ListedItem
	for rows.Next() {
		var r models.ItemRecord
		var li models.ListedItem
		if err := rows.Scan(&r.ID, &r.CollectionID, &r.CAID, &r.CertID, &r.CreatedAt, &r.UpdatedAt, &li.NotBefore, &li.NotAfter, &li.FriendlyName); err != nil {
			return nil, dbErr("ListItems", err)
		}
		if li.Item, err = models.RestoreItem(r); err != nil {
			return nil, dbErr("ListItems", err)
		}
		out = append(out, li)
	}
	if err := rows.Err(); err != nil {
		return nil, dbErr("ListItems", err)
	}
	return out, nil
}

func (s *postgres) CountItems(ctx context.Context, collectionID uuid.UUID) (int, error) {
	var n int
	if err := s.conn.Reader(pgtx.Replica).QueryRow(ctx,
		`SELECT COUNT(*) FROM pki_collection_items WHERE "pkiCollectionId" = @collectionId`,
		pgx.NamedArgs{"collectionId": collectionID}).Scan(&n); err != nil {
		return 0, dbErr("CountItems", err)
	}
	return n, nil
}
