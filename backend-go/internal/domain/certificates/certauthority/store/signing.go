package store

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/infisical/api/internal/domain/certificates/certauthority/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const signingConfigColumns = `id, "caId", type, "parentCaId", "appConnectionId", "destinationConfig"::text AS "destinationConfig",
	"lastExternalCertificateId", "createdAt", "updatedAt"`

type signingConfigRow struct {
	ID                        uuid.UUID  `db:"id"`
	CaID                      uuid.UUID  `db:"caId"`
	Type                      string     `db:"type"`
	ParentCaID                *uuid.UUID `db:"parentCaId"`
	AppConnectionID           *uuid.UUID `db:"appConnectionId"`
	DestinationConfig         *string    `db:"destinationConfig"`
	LastExternalCertificateID *string    `db:"lastExternalCertificateId"`
	CreatedAt                 time.Time  `db:"createdAt"`
	UpdatedAt                 time.Time  `db:"updatedAt"`
}

// destinationJSON is the destinationConfig column: the provider's fields, absent ones omitted.
type destinationJSON struct {
	ApplicationID     *string `json:"applicationId,omitempty"`
	IssuingTemplateID *string `json:"issuingTemplateId,omitempty"`
	Template          *string `json:"template,omitempty"`
	CaName            *string `json:"caName,omitempty"`
	ValidityPeriod    *int64  `json:"validityPeriod,omitempty"`
}

// EncodeDestination is the stored JSON of a destination, nil for none.
func EncodeDestination(d *models.Destination) ([]byte, error) {
	if d == nil {
		return nil, nil
	}
	return json.Marshal(destinationJSON{
		ApplicationID: d.ApplicationID, IssuingTemplateID: d.IssuingTemplateID, Template: d.Template,
		CaName: d.CaName, ValidityPeriod: d.ValidityPeriod,
	})
}

// decodeDestination reads a stored destination; a value no provider schema could hold reads as none.
func decodeDestination(raw *string) *models.Destination {
	if raw == nil || *raw == "null" {
		return nil
	}
	var d destinationJSON
	if err := json.Unmarshal([]byte(*raw), &d); err != nil {
		return nil
	}
	return &models.Destination{
		ApplicationID: d.ApplicationID, IssuingTemplateID: d.IssuingTemplateID, Template: d.Template,
		CaName: d.CaName, ValidityPeriod: d.ValidityPeriod,
	}
}

func (r *signingConfigRow) model() *models.SigningConfig {
	return models.RestoreSigningConfig(models.SigningConfigRecord{
		ID: r.ID, InternalCaID: r.CaID, Type: models.SigningConfigType(r.Type), ParentCaID: r.ParentCaID,
		AppConnectionID: r.AppConnectionID, Destination: decodeDestination(r.DestinationConfig),
		LastExternalCertificateID: r.LastExternalCertificateID, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
	})
}

func (s *postgres) querySigningConfig(ctx context.Context, q pgxQuerier, op, sql string, args pgx.NamedArgs) (*models.SigningConfig, error) {
	rows, err := q.Query(ctx, sql, args)
	if err != nil {
		return nil, dbErr(op, err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[signingConfigRow])
	if err != nil {
		return nil, dbErr(op, err)
	}
	if len(found) == 0 {
		return nil, nil //nolint:nilnil // missing config
	}
	return found[0].model(), nil
}

func (s *postgres) FindSigningConfig(ctx context.Context, from pgtx.ReadFrom, internalCaID uuid.UUID) (*models.SigningConfig, error) {
	return s.querySigningConfig(ctx, s.conn.Reader(from), "certauthority.FindSigningConfig",
		`SELECT `+signingConfigColumns+` FROM ca_signing_configs WHERE "caId" = @caId`, pgx.NamedArgs{"caId": internalCaID})
}

func signingArgs(cfg *models.SigningConfig) (pgx.NamedArgs, error) {
	rec := cfg.Record()
	destination, err := EncodeDestination(rec.Destination)
	if err != nil {
		return nil, err
	}
	var destinationArg *string
	if destination != nil {
		v := string(destination)
		destinationArg = &v
	}
	return pgx.NamedArgs{
		"id": rec.ID, "caId": rec.InternalCaID, "type": string(rec.Type), "parentCaId": rec.ParentCaID,
		"appConnectionId": rec.AppConnectionID, "destinationConfig": destinationArg,
		"lastExternalCertificateId": rec.LastExternalCertificateID,
	}, nil
}

func (s *postgres) CreateSigningConfig(ctx context.Context, cfg *models.SigningConfig) (*models.SigningConfig, error) {
	args, err := signingArgs(cfg)
	if err != nil {
		return nil, dbErr("certauthority.CreateSigningConfig", err)
	}
	created, err := s.querySigningConfig(ctx, s.conn.Writer(), "certauthority.CreateSigningConfig", `
		INSERT INTO ca_signing_configs ("caId", type, "parentCaId", "appConnectionId", "destinationConfig", "lastExternalCertificateId")
		VALUES (@caId, @type, @parentCaId, @appConnectionId, @destinationConfig::jsonb, @lastExternalCertificateId)
		RETURNING `+signingConfigColumns, args)
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) && pgErr.Code == "23505" {
		return nil, ErrSigningConfigExists
	}
	return created, err
}

func (s *postgres) SaveSigningConfig(ctx context.Context, cfg *models.SigningConfig) (*models.SigningConfig, error) {
	args, err := signingArgs(cfg)
	if err != nil {
		return nil, dbErr("certauthority.SaveSigningConfig", err)
	}
	return s.querySigningConfig(ctx, s.conn.Writer(), "certauthority.SaveSigningConfig", `
		UPDATE ca_signing_configs SET "parentCaId" = @parentCaId, "appConnectionId" = @appConnectionId,
			"destinationConfig" = @destinationConfig::jsonb, "lastExternalCertificateId" = @lastExternalCertificateId
		WHERE id = @id RETURNING `+signingConfigColumns, args)
}

func (s *postgres) DeleteSigningConfig(ctx context.Context, id uuid.UUID) error {
	if _, err := s.conn.Writer().Exec(ctx, `DELETE FROM ca_signing_configs WHERE id = @id`, pgx.NamedArgs{"id": id}); err != nil {
		return dbErr("certauthority.DeleteSigningConfig", err)
	}
	return nil
}

const autoRenewalColumns = `"autoRenewalEnabled", "autoRenewalDaysBeforeExpiry", "lastRenewalStatus", "lastRenewalMessage", "lastRenewalAt"`

type autoRenewalRow struct {
	Enabled          bool       `db:"autoRenewalEnabled"`
	DaysBeforeExpiry *int       `db:"autoRenewalDaysBeforeExpiry"`
	LastStatus       *string    `db:"lastRenewalStatus"`
	LastMessage      *string    `db:"lastRenewalMessage"`
	LastAt           *time.Time `db:"lastRenewalAt"`
}

func (s *postgres) queryAutoRenewal(ctx context.Context, q pgxQuerier, op, sql string, args pgx.NamedArgs) (*models.AutoRenewal, error) {
	rows, err := q.Query(ctx, sql, args)
	if err != nil {
		return nil, dbErr(op, err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[autoRenewalRow])
	if err != nil {
		return nil, dbErr(op, err)
	}
	if len(found) == 0 {
		return nil, nil //nolint:nilnil // missing internal CA
	}
	r := found[0]
	return models.RestoreAutoRenewal(models.AutoRenewalRecord{
		Enabled: r.Enabled, DaysBeforeExpiry: r.DaysBeforeExpiry, LastStatus: r.LastStatus, LastMessage: r.LastMessage, LastAt: r.LastAt,
	}), nil
}

func (s *postgres) FindAutoRenewal(ctx context.Context, from pgtx.ReadFrom, internalCaID uuid.UUID) (*models.AutoRenewal, error) {
	return s.queryAutoRenewal(ctx, s.conn.Reader(from), "certauthority.FindAutoRenewal",
		`SELECT `+autoRenewalColumns+` FROM internal_certificate_authorities WHERE id = @id`, pgx.NamedArgs{"id": internalCaID})
}

func (s *postgres) SaveAutoRenewal(ctx context.Context, internalCaID uuid.UUID, a *models.AutoRenewal) (*models.AutoRenewal, error) {
	rec := a.Record()
	return s.queryAutoRenewal(ctx, s.conn.Writer(), "certauthority.SaveAutoRenewal", `
		UPDATE internal_certificate_authorities SET "autoRenewalEnabled" = @enabled, "autoRenewalDaysBeforeExpiry" = @days,
			"lastRenewalStatus" = @status, "lastRenewalMessage" = @message, "lastRenewalAt" = @at
		WHERE id = @id RETURNING `+autoRenewalColumns, pgx.NamedArgs{
		"id": internalCaID, "enabled": rec.Enabled, "days": rec.DaysBeforeExpiry, "status": rec.LastStatus,
		"message": rec.LastMessage, "at": rec.LastAt,
	})
}
