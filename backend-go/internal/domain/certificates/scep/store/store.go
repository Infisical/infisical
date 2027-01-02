// Package store reads SCEP enrollment configurations for profiles and application bindings.
package store

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/certificates/scep/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Store interface {
	FindProfile(ctx context.Context, profileID uuid.UUID) (*models.Profile, error)
	FindApplicationBinding(ctx context.Context, applicationID, profileID uuid.UUID) (*models.ApplicationBinding, error)
	FindConfig(ctx context.Context, configID uuid.UUID) (*models.Config, error)
}

type Postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) *Postgres { return &Postgres{conn: conn} }

func (p *Postgres) FindProfile(ctx context.Context, profileID uuid.UUID) (*models.Profile, error) {
	var profile models.Profile
	err := p.conn.Reader(pgtx.Replica).QueryRow(ctx, `
		SELECT id, "projectId", "enrollmentType", "scepConfigId", "caId" FROM pki_certificate_profiles WHERE id = @id`,
		pgx.NamedArgs{"id": profileID}).Scan(&profile.ID, &profile.ProjectID, &profile.EnrollmentType, &profile.ConfigID, &profile.CaID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find certificate profile").WithErrf("scep.FindProfile(id=%s): %w", profileID, err)
	}
	return &profile, nil
}

func (p *Postgres) FindApplicationBinding(ctx context.Context, applicationID, profileID uuid.UUID) (*models.ApplicationBinding, error) {
	var binding models.ApplicationBinding
	err := p.conn.Reader(pgtx.Replica).QueryRow(ctx, `
		SELECT "scepConfigId" FROM pki_application_profiles WHERE "applicationId" = @app AND "profileId" = @profile LIMIT 1`,
		pgx.NamedArgs{"app": applicationID, "profile": profileID}).Scan(&binding.ConfigID)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find application profile").
			WithErrf("scep.FindApplicationBinding(app=%s, profile=%s): %w", applicationID, profileID, err)
	}
	return &binding, nil
}

func (p *Postgres) FindConfig(ctx context.Context, configID uuid.UUID) (*models.Config, error) {
	var config models.Config
	err := p.conn.Reader(pgtx.Replica).QueryRow(ctx, `
		SELECT id, "allowCertBasedRenewal", "includeCaCertInResponse", "raCertificate"
		FROM pki_scep_enrollment_configs WHERE id = @id`,
		pgx.NamedArgs{"id": configID}).Scan(&config.ID, &config.AllowCertBasedRenewal, &config.IncludeCACertInResponse, &config.RACertificate)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find SCEP configuration").WithErrf("scep.FindConfig(id=%s): %w", configID, err)
	}
	return &config, nil
}
