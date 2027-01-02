package store

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/certificates/est/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type Postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) *Postgres { return &Postgres{conn: conn} }

func (p *Postgres) FindProfile(ctx context.Context, profileID uuid.UUID) (*models.Profile, error) {
	var profile models.Profile
	var configID *uuid.UUID
	var hashed *string
	var disable *bool
	var chain []byte
	err := p.conn.Reader(pgtx.Replica).QueryRow(ctx, `
		SELECT p.id, p."projectId", p."caId", p."enrollmentType", c.id, c."hashedPassphrase", c."disableBootstrapCaValidation", c."encryptedCaChain"
		FROM pki_certificate_profiles p
		LEFT JOIN pki_est_enrollment_configs c ON c.id = p."estConfigId"
		WHERE p.id = @id`, pgx.NamedArgs{"id": profileID}).
		Scan(&profile.ID, &profile.ProjectID, &profile.CaID, &profile.EnrollmentType, &configID, &hashed, &disable, &chain)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find certificate profile").WithErrf("est.FindProfile(id=%s): %w", profileID, err)
	}
	// The profile DAL only exposes a configuration whose passphrase is set.
	if configID != nil && hashed != nil && *hashed != "" {
		profile.Config = models.RestoreConfig(models.ConfigRecord{
			Enabled: true, HashedPassphrase: *hashed, DisableBootstrapValidation: disable != nil && *disable, EncryptedCAChain: chain,
		})
	}
	return &profile, nil
}

func (p *Postgres) FindApplicationBinding(ctx context.Context, applicationID, profileID uuid.UUID) (*models.ApplicationBinding, error) {
	var binding models.ApplicationBinding
	var hashed *string
	var disable *bool
	var chain []byte
	err := p.conn.Reader(pgtx.Replica).QueryRow(ctx, `
		SELECT ap."estConfigId", c."hashedPassphrase", c."disableBootstrapCaValidation", c."encryptedCaChain"
		FROM pki_application_profiles ap
		LEFT JOIN pki_est_enrollment_configs c ON c.id = ap."estConfigId"
		WHERE ap."applicationId" = @app AND ap."profileId" = @profile
		LIMIT 1`, pgx.NamedArgs{"app": applicationID, "profile": profileID}).
		Scan(&binding.ConfigID, &hashed, &disable, &chain)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find application profile").
			WithErrf("est.FindApplicationBinding(app=%s, profile=%s): %w", applicationID, profileID, err)
	}
	if hashed != nil {
		binding.Config = models.RestoreConfig(models.ConfigRecord{
			Enabled: true, HashedPassphrase: *hashed, DisableBootstrapValidation: disable != nil && *disable, EncryptedCAChain: chain,
		})
	}
	return &binding, nil
}

func (p *Postgres) FindTemplate(ctx context.Context, templateID uuid.UUID) (*models.Template, error) {
	var template models.Template
	var enabled *bool
	var hashed *string
	var disable *bool
	var chain []byte
	err := p.conn.Reader(pgtx.Replica).QueryRow(ctx, `
		SELECT t.id, ca."projectId", t."caId", c."isEnabled", c."hashedPassphrase", c."disableBootstrapCertValidation", c."encryptedCaChain"
		FROM certificate_templates t
		JOIN certificate_authorities ca ON ca.id = t."caId"
		LEFT JOIN certificate_template_est_configs c ON c."certificateTemplateId" = t.id
		WHERE t.id = @id
		LIMIT 1`, pgx.NamedArgs{"id": templateID}).
		Scan(&template.ID, &template.ProjectID, &template.CaID, &enabled, &hashed, &disable, &chain)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find certificate template").WithErrf("est.FindTemplate(id=%s): %w", templateID, err)
	}
	if hashed != nil {
		template.Config = models.RestoreConfig(models.ConfigRecord{
			Enabled: enabled != nil && *enabled, HashedPassphrase: *hashed, DisableBootstrapValidation: disable != nil && *disable, EncryptedCAChain: chain,
		})
	}
	return &template, nil
}
