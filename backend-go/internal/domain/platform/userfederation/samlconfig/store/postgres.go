package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/infisical/api/internal/domain/platform/userfederation/samlconfig/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

const columns = `id, "orgId", "authProvider", "isActive", "enableGroupSync", "mfaSignalAttribute", "mfaAuthnContexts",
	"mfaAttributeValues", "encryptedSamlEntryPoint", "encryptedSamlIssuer", "encryptedSamlCertificate", "lastUsed", "createdAt", "updatedAt"`

type row struct {
	ID                       uuid.UUID  `db:"id"`
	OrgID                    uuid.UUID  `db:"orgId"`
	AuthProvider             string     `db:"authProvider"`
	IsActive                 bool       `db:"isActive"`
	EnableGroupSync          bool       `db:"enableGroupSync"`
	MfaSignalAttribute       *string    `db:"mfaSignalAttribute"`
	MfaAuthnContexts         []string   `db:"mfaAuthnContexts"`
	MfaAttributeValues       []string   `db:"mfaAttributeValues"`
	EncryptedSamlEntryPoint  []byte     `db:"encryptedSamlEntryPoint"`
	EncryptedSamlIssuer      []byte     `db:"encryptedSamlIssuer"`
	EncryptedSamlCertificate []byte     `db:"encryptedSamlCertificate"`
	LastUsed                 *time.Time `db:"lastUsed"`
	CreatedAt                time.Time  `db:"createdAt"`
	UpdatedAt                time.Time  `db:"updatedAt"`
}

func dbErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to query SAML configuration").WithErrf("samlconfig.%s: %w", op, err)
}

// one returns the single row of a query, or (nil, nil) when it has none.
func one(rows pgx.Rows, queryErr error, op string) (*models.Config, error) {
	if queryErr != nil {
		return nil, dbErr(op, queryErr)
	}
	r, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[row])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, dbErr(op, err)
	}
	return models.Restore(&models.Record{
		ID: r.ID, OrgID: r.OrgID, AuthProvider: models.Provider(r.AuthProvider), IsActive: r.IsActive,
		EnableGroupSync: r.EnableGroupSync, MfaSignalAttribute: r.MfaSignalAttribute, MfaAuthnContexts: r.MfaAuthnContexts,
		MfaAttributeValues: r.MfaAttributeValues, EncryptedSamlEntryPoint: r.EncryptedSamlEntryPoint,
		EncryptedSamlIssuer: r.EncryptedSamlIssuer, EncryptedSamlCertificate: r.EncryptedSamlCertificate,
		LastUsed: r.LastUsed, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
	}), nil
}

func (s *postgres) find(ctx context.Context, op, where string, args pgx.NamedArgs, from pgtx.ReadFrom) (*models.Config, error) {
	rows, err := s.conn.Reader(from).Query(ctx, `SELECT `+columns+` FROM saml_configs WHERE `+where+` LIMIT 1`, args)
	return one(rows, err, op)
}

func (s *postgres) FindByID(ctx context.Context, id uuid.UUID, from pgtx.ReadFrom) (*models.Config, error) {
	return s.find(ctx, "FindByID", `id = @id`, pgx.NamedArgs{"id": id}, from)
}

func (s *postgres) FindByOrgID(ctx context.Context, orgID uuid.UUID, from pgtx.ReadFrom) (*models.Config, error) {
	return s.find(ctx, "FindByOrgID", `"orgId" = @orgId`, pgx.NamedArgs{"orgId": orgID}, from)
}

func (s *postgres) FindActiveByOrgID(ctx context.Context, orgID uuid.UUID, from pgtx.ReadFrom) (*models.Config, error) {
	return s.find(ctx, "FindActiveByOrgID", `"orgId" = @orgId AND "isActive" = true`, pgx.NamedArgs{"orgId": orgID}, from)
}

func settingsArgs(rec *models.Record) pgx.NamedArgs {
	return pgx.NamedArgs{
		"id": rec.ID, "orgId": rec.OrgID, "authProvider": string(rec.AuthProvider), "isActive": rec.IsActive,
		"enableGroupSync": rec.EnableGroupSync, "mfaSignalAttribute": rec.MfaSignalAttribute,
		"mfaAuthnContexts": rec.MfaAuthnContexts, "mfaAttributeValues": rec.MfaAttributeValues,
		"entryPoint": rec.EncryptedSamlEntryPoint, "issuer": rec.EncryptedSamlIssuer, "certificate": rec.EncryptedSamlCertificate,
		"lastUsed": rec.LastUsed, "createdAt": rec.CreatedAt, "updatedAt": rec.UpdatedAt,
	}
}

func (s *postgres) Insert(ctx context.Context, config *models.Config) (*models.Config, error) {
	rec := config.Record()
	rows, err := s.conn.Writer().Query(ctx, `
		INSERT INTO saml_configs (`+columns+`)
		VALUES (@id, @orgId, @authProvider, @isActive, @enableGroupSync, @mfaSignalAttribute, @mfaAuthnContexts,
			@mfaAttributeValues, @entryPoint, @issuer, @certificate, @lastUsed, @createdAt, @updatedAt)
		RETURNING `+columns, settingsArgs(rec))
	saved, err := one(rows, err, "Insert")
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == "23505" {
		return nil, AlreadyExists(rec.OrgID)
	}
	return saved, err
}

func (s *postgres) SaveConfiguration(ctx context.Context, config *models.Config) (*models.Config, error) {
	args := settingsArgs(config.Record())
	args["resetLastUsed"] = config.IsLastUsedReset()
	rows, err := s.conn.Writer().Query(ctx, `
		UPDATE saml_configs SET
			"authProvider" = @authProvider, "isActive" = @isActive, "enableGroupSync" = @enableGroupSync,
			"mfaSignalAttribute" = @mfaSignalAttribute, "mfaAuthnContexts" = @mfaAuthnContexts,
			"mfaAttributeValues" = @mfaAttributeValues, "encryptedSamlEntryPoint" = @entryPoint,
			"encryptedSamlIssuer" = @issuer, "encryptedSamlCertificate" = @certificate,
			"lastUsed" = CASE WHEN @resetLastUsed::boolean THEN NULL ELSE "lastUsed" END
		WHERE id = @id RETURNING `+columns, args)
	return one(rows, err, "SaveConfiguration")
}

func (s *postgres) SaveLastUsed(ctx context.Context, config *models.Config) error {
	rec := config.Record()
	_, err := s.conn.Writer().Exec(ctx, `UPDATE saml_configs SET "lastUsed" = @lastUsed WHERE id = @id`,
		pgx.NamedArgs{"id": rec.ID, "lastUsed": rec.LastUsed})
	if err != nil {
		return dbErr("SaveLastUsed", err)
	}
	return nil
}

func (s *postgres) Delete(ctx context.Context, id uuid.UUID) (*models.Config, error) {
	rows, err := s.conn.Writer().Query(ctx, `DELETE FROM saml_configs WHERE id = @id RETURNING `+columns, pgx.NamedArgs{"id": id})
	return one(rows, err, "Delete")
}
