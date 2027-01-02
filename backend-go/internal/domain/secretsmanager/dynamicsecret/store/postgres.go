package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/infisical/api/internal/domain/secretsmanager/dynamicsecret/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct {
	conn pgtx.Conn
}

// NewPostgres returns the Store backed by dynamic_secrets, dynamic_secret_leases and resource_metadata.
func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

const columns = `ds.id, ds.name, ds.version, ds.type, ds."defaultTTL", ds."maxTTL", ds."folderId", ds.status,
	ds."statusDetails", ds."createdAt", ds."updatedAt", ds."encryptedInput", ds."projectGatewayId", ds."gatewayId",
	ds."usernameTemplate", ds."gatewayV2Id", ds."gatewayPoolId", ds."revocationFailing",
	COALESCE((SELECT json_agg(json_build_object('id', m.id, 'key', m.key, 'value', COALESCE(m.value, '')) ORDER BY m."createdAt", m.id)
		FROM resource_metadata m WHERE m."dynamicSecretId" = ds.id), '[]'::json) AS metadata`

type metadataRow struct {
	ID    string `json:"id"`
	Key   string `json:"key"`
	Value string `json:"value"`
}

type row struct {
	ID                uuid.UUID     `db:"id"`
	Name              string        `db:"name"`
	Version           int           `db:"version"`
	Type              string        `db:"type"`
	DefaultTTL        string        `db:"defaultTTL"`
	MaxTTL            *string       `db:"maxTTL"`
	FolderID          uuid.UUID     `db:"folderId"`
	Status            *string       `db:"status"`
	StatusDetails     *string       `db:"statusDetails"`
	CreatedAt         time.Time     `db:"createdAt"`
	UpdatedAt         time.Time     `db:"updatedAt"`
	EncryptedInput    []byte        `db:"encryptedInput"`
	ProjectGatewayID  *uuid.UUID    `db:"projectGatewayId"`
	GatewayID         *uuid.UUID    `db:"gatewayId"`
	UsernameTemplate  *string       `db:"usernameTemplate"`
	GatewayV2ID       *uuid.UUID    `db:"gatewayV2Id"`
	GatewayPoolID     *uuid.UUID    `db:"gatewayPoolId"`
	RevocationFailing bool          `db:"revocationFailing"`
	Metadata          []metadataRow `db:"metadata"`
}

func (r *row) model() *models.DynamicSecret {
	metadata := make([]models.MetadataEntry, len(r.Metadata))
	for i, m := range r.Metadata {
		metadata[i] = models.MetadataEntry{ID: m.ID, Key: m.Key, Value: m.Value}
	}
	return models.Restore(models.Record{
		ID: r.ID, Name: r.Name, Version: r.Version, Type: models.ProviderType(r.Type), DefaultTTL: r.DefaultTTL,
		MaxTTL: r.MaxTTL, FolderID: r.FolderID, Status: r.Status, StatusDetails: r.StatusDetails,
		CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt, EncryptedInput: r.EncryptedInput,
		ProjectGatewayID: r.ProjectGatewayID, GatewayID: r.GatewayID, UsernameTemplate: r.UsernameTemplate,
		GatewayV2ID: r.GatewayV2ID, GatewayPoolID: r.GatewayPoolID, RevocationFailing: r.RevocationFailing,
		Metadata: metadata,
	})
}

func dbErr(op string, err error) error {
	if pgErr := (*pgconn.PgError)(nil); errors.As(err, &pgErr) && pgErr.ConstraintName == "dynamic_secrets_name_folderid_unique" {
		return ErrNameTaken
	}
	return errutil.DatabaseErr("Failed to query dynamic secrets").WithErrf("%s: %w", op, err)
}

func (s *postgres) query(ctx context.Context, reader pg.Querier, op, where string, args pgx.NamedArgs) ([]*models.DynamicSecret, error) {
	rows, err := reader.Query(ctx, `SELECT `+columns+` FROM dynamic_secrets ds `+where, args)
	if err != nil {
		return nil, dbErr(op, err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[row])
	if err != nil {
		return nil, dbErr(op, err)
	}
	out := make([]*models.DynamicSecret, len(found))
	for i := range found {
		out[i] = found[i].model()
	}
	return out, nil
}

func first(found []*models.DynamicSecret, err error) (*models.DynamicSecret, error) {
	if err != nil || len(found) == 0 {
		return nil, err
	}
	return found[0], nil
}

func (s *postgres) Create(ctx context.Context, orgID uuid.UUID, ds *models.DynamicSecret) (*models.DynamicSecret, error) {
	rec := ds.Record()
	_, err := s.conn.Writer().Exec(ctx, `
		INSERT INTO dynamic_secrets (id, name, version, type, "defaultTTL", "maxTTL", "folderId", "encryptedInput",
			"usernameTemplate", "gatewayV2Id", "gatewayPoolId")
		VALUES (@id, @name, @version, @type, @defaultTTL, @maxTTL, @folderId, @encryptedInput,
			@usernameTemplate, @gatewayV2Id, @gatewayPoolId)`, pgx.NamedArgs{
		"id": rec.ID, "name": rec.Name, "version": rec.Version, "type": string(rec.Type), "defaultTTL": rec.DefaultTTL,
		"maxTTL": rec.MaxTTL, "folderId": rec.FolderID, "encryptedInput": rec.EncryptedInput,
		"usernameTemplate": rec.UsernameTemplate, "gatewayV2Id": rec.GatewayV2ID, "gatewayPoolId": rec.GatewayPoolID,
	})
	if err != nil {
		return nil, dbErr("dynamicsecret.Create", err)
	}
	if err := s.insertMetadata(ctx, orgID, rec.ID, rec.Metadata); err != nil {
		return nil, err
	}
	// reads back the row just written, so it must see the primary
	return first(s.query(ctx, s.conn.Reader(pgtx.Primary), "dynamicsecret.Create", `WHERE ds.id = @id`, pgx.NamedArgs{"id": rec.ID}))
}

func (s *postgres) insertMetadata(ctx context.Context, orgID, id uuid.UUID, entries []models.MetadataEntry) error {
	for _, m := range entries {
		_, err := s.conn.Writer().Exec(ctx, `
			INSERT INTO resource_metadata (key, value, "orgId", "dynamicSecretId") VALUES (@key, @value, @orgId, @id)`,
			pgx.NamedArgs{"key": m.Key, "value": m.Value, "orgId": orgID, "id": id})
		if err != nil {
			return dbErr("dynamicsecret.insertMetadata", err)
		}
	}
	return nil
}

func (s *postgres) FindByID(ctx context.Context, id uuid.UUID) (*models.DynamicSecret, error) {
	return first(s.query(ctx, s.conn.Reader(pgtx.Replica), "dynamicsecret.FindByID", `WHERE ds.id = @id`, pgx.NamedArgs{"id": id}))
}

func (s *postgres) FindByName(ctx context.Context, folderID uuid.UUID, name string) (*models.DynamicSecret, error) {
	return first(s.query(ctx, s.conn.Reader(pgtx.Replica), "dynamicsecret.FindByName",
		`WHERE ds."folderId" = @folderId AND ds.name = @name LIMIT 1`, pgx.NamedArgs{"folderId": folderID, "name": name}))
}

func (s *postgres) ListByFolder(ctx context.Context, folderID uuid.UUID) ([]*models.DynamicSecret, error) {
	// The TS findWithMetadata has no ORDER BY, so it lists in insertion order until rows are updated;
	// creation order is that order made stable.
	return s.query(ctx, s.conn.Reader(pgtx.Replica), "dynamicsecret.ListByFolder",
		`WHERE ds."folderId" = @folderId ORDER BY ds."createdAt", ds.id`, pgx.NamedArgs{"folderId": folderID})
}

func (s *postgres) Save(ctx context.Context, ds *models.DynamicSecret) (*models.DynamicSecret, error) {
	rec := ds.Record()
	tag, err := s.conn.Writer().Exec(ctx, `
		UPDATE dynamic_secrets SET name = @name, "defaultTTL" = @defaultTTL, "maxTTL" = @maxTTL,
			"encryptedInput" = @encryptedInput, "usernameTemplate" = @usernameTemplate, "gatewayId" = @gatewayId,
			"gatewayV2Id" = @gatewayV2Id, "gatewayPoolId" = @gatewayPoolId, status = @status,
			"statusDetails" = @statusDetails, "updatedAt" = NOW()
		WHERE id = @id`, pgx.NamedArgs{
		"id": rec.ID, "name": rec.Name, "defaultTTL": rec.DefaultTTL, "maxTTL": rec.MaxTTL,
		"encryptedInput": rec.EncryptedInput, "usernameTemplate": rec.UsernameTemplate, "gatewayId": rec.GatewayID,
		"gatewayV2Id": rec.GatewayV2ID, "gatewayPoolId": rec.GatewayPoolID, "status": rec.Status,
		"statusDetails": rec.StatusDetails,
	})
	if err != nil {
		return nil, dbErr("dynamicsecret.Save", err)
	}
	if tag.RowsAffected() == 0 {
		return nil, nil
	}
	// reads back the row just written, so it must see the primary
	return first(s.query(ctx, s.conn.Reader(pgtx.Primary), "dynamicsecret.Save", `WHERE ds.id = @id`, pgx.NamedArgs{"id": rec.ID}))
}

func (s *postgres) ReplaceMetadata(ctx context.Context, orgID, id uuid.UUID, entries []models.MetadataEntry) error {
	if _, err := s.conn.Writer().Exec(ctx, `DELETE FROM resource_metadata WHERE "dynamicSecretId" = @id`, pgx.NamedArgs{"id": id}); err != nil {
		return dbErr("dynamicsecret.ReplaceMetadata", err)
	}
	return s.insertMetadata(ctx, orgID, id, entries)
}

func (s *postgres) Delete(ctx context.Context, id uuid.UUID) (*models.DynamicSecret, error) {
	// the row is returned as it was, metadata included, so it is read before the delete
	found, err := first(s.query(ctx, s.conn.Reader(pgtx.Primary), "dynamicsecret.Delete", `WHERE ds.id = @id`, pgx.NamedArgs{"id": id}))
	if err != nil || found == nil {
		return nil, err
	}
	if _, err := s.conn.Writer().Exec(ctx, `DELETE FROM dynamic_secrets WHERE id = @id`, pgx.NamedArgs{"id": id}); err != nil {
		return nil, dbErr("dynamicsecret.Delete", err)
	}
	return found, nil
}

func (s *postgres) SetRevocationFailing(ctx context.Context, id uuid.UUID, failing bool) (bool, error) {
	tag, err := s.conn.Writer().Exec(ctx, `
		UPDATE dynamic_secrets SET "revocationFailing" = @failing, "updatedAt" = NOW()
		WHERE id = @id AND "revocationFailing" = @previous`, pgx.NamedArgs{"id": id, "failing": failing, "previous": !failing})
	if err != nil {
		return false, dbErr("dynamicsecret.SetRevocationFailing", err)
	}
	return tag.RowsAffected() > 0, nil
}

const leaseColumns = `id, version, "externalEntityId", "expireAt", status, "statusDetails", "dynamicSecretId",
	"createdAt", "updatedAt", config, "encryptedLeaseData"`

type leaseRow struct {
	ID                 uuid.UUID `db:"id"`
	Version            int       `db:"version"`
	ExternalEntityID   string    `db:"externalEntityId"`
	ExpireAt           time.Time `db:"expireAt"`
	Status             *string   `db:"status"`
	StatusDetails      *string   `db:"statusDetails"`
	DynamicSecretID    uuid.UUID `db:"dynamicSecretId"`
	CreatedAt          time.Time `db:"createdAt"`
	UpdatedAt          time.Time `db:"updatedAt"`
	Config             []byte    `db:"config"`
	EncryptedLeaseData []byte    `db:"encryptedLeaseData"`
}

func (r *leaseRow) model() *models.Lease {
	return models.RestoreLease(models.LeaseRecord{
		ID: r.ID, Version: r.Version, ExternalEntityID: r.ExternalEntityID, ExpireAt: r.ExpireAt, Status: r.Status,
		StatusDetails: r.StatusDetails, DynamicSecretID: r.DynamicSecretID, CreatedAt: r.CreatedAt,
		UpdatedAt: r.UpdatedAt, Config: r.Config, EncryptedLeaseData: r.EncryptedLeaseData,
	})
}

func leaseDBErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to query dynamic secret leases").WithErrf("%s: %w", op, err)
}

func collectLeases(rows pgx.Rows, queryErr error, op string) ([]*models.Lease, error) {
	if queryErr != nil {
		return nil, leaseDBErr(op, queryErr)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[leaseRow])
	if err != nil {
		return nil, leaseDBErr(op, err)
	}
	out := make([]*models.Lease, len(found))
	for i := range found {
		out[i] = found[i].model()
	}
	return out, nil
}

func oneLease(rows pgx.Rows, queryErr error, op string) (*models.Lease, error) {
	found, err := collectLeases(rows, queryErr, op)
	if err != nil || len(found) == 0 {
		return nil, err
	}
	return found[0], nil
}

func (s *postgres) CreateLease(ctx context.Context, lease *models.Lease) (*models.Lease, error) {
	rec := lease.Record()
	rows, err := s.conn.Writer().Query(ctx, `
		INSERT INTO dynamic_secret_leases (id, version, "externalEntityId", "expireAt", "dynamicSecretId", config, "encryptedLeaseData")
		VALUES (@id, @version, @externalEntityId, @expireAt, @dynamicSecretId, @config, @encryptedLeaseData)
		RETURNING `+leaseColumns, pgx.NamedArgs{
		"id": rec.ID, "version": rec.Version, "externalEntityId": rec.ExternalEntityID, "expireAt": rec.ExpireAt,
		"dynamicSecretId": rec.DynamicSecretID, "config": jsonOrNil(rec.Config), "encryptedLeaseData": rec.EncryptedLeaseData,
	})
	return oneLease(rows, err, "dynamicsecret.CreateLease")
}

func jsonOrNil(raw []byte) any {
	if len(raw) == 0 {
		return nil
	}
	return string(raw)
}

func (s *postgres) FindLease(ctx context.Context, id uuid.UUID) (*models.Lease, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+leaseColumns+` FROM dynamic_secret_leases WHERE id = @id`, pgx.NamedArgs{"id": id})
	return oneLease(rows, err, "dynamicsecret.FindLease")
}

func (s *postgres) ListLeases(ctx context.Context, dynamicSecretID uuid.UUID) ([]*models.Lease, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx,
		`SELECT `+leaseColumns+` FROM dynamic_secret_leases WHERE "dynamicSecretId" = @id ORDER BY "createdAt", id`,
		pgx.NamedArgs{"id": dynamicSecretID})
	return collectLeases(rows, err, "dynamicsecret.ListLeases")
}

func (s *postgres) CountLeases(ctx context.Context, dynamicSecretID uuid.UUID) (int, error) {
	var count int
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx,
		`SELECT COUNT(*) FROM dynamic_secret_leases WHERE "dynamicSecretId" = @id`, pgx.NamedArgs{"id": dynamicSecretID}).Scan(&count)
	if err != nil {
		return 0, leaseDBErr("dynamicsecret.CountLeases", err)
	}
	return count, nil
}

func (s *postgres) SaveLease(ctx context.Context, lease *models.Lease) (*models.Lease, error) {
	rec := lease.Record()
	rows, err := s.conn.Writer().Query(ctx, `
		UPDATE dynamic_secret_leases SET "expireAt" = @expireAt, "externalEntityId" = @externalEntityId,
			status = @status, "statusDetails" = @statusDetails, "updatedAt" = NOW()
		WHERE id = @id RETURNING `+leaseColumns, pgx.NamedArgs{
		"id": rec.ID, "expireAt": rec.ExpireAt, "externalEntityId": rec.ExternalEntityID,
		"status": rec.Status, "statusDetails": rec.StatusDetails,
	})
	return oneLease(rows, err, "dynamicsecret.SaveLease")
}

func (s *postgres) DeleteLease(ctx context.Context, id uuid.UUID) (*models.Lease, error) {
	rows, err := s.conn.Writer().Query(ctx, `DELETE FROM dynamic_secret_leases WHERE id = @id RETURNING `+leaseColumns, pgx.NamedArgs{"id": id})
	return oneLease(rows, err, "dynamicsecret.DeleteLease")
}
