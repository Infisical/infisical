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
	// ConsumeDynamicChallenge deletes an unexpired challenge with this hash and reports whether one existed.
	ConsumeDynamicChallenge(ctx context.Context, configID uuid.UUID, hashedChallenge string) (bool, error)
	FindTransaction(ctx context.Context, profileID uuid.UUID, transactionID string) (*models.Transaction, error)
}

type Postgres struct{ conn pgtx.Conn }

func NewPostgres(conn pgtx.Conn) *Postgres { return &Postgres{conn: conn} }

func (p *Postgres) FindProfile(ctx context.Context, profileID uuid.UUID) (*models.Profile, error) {
	var profile models.Profile
	err := p.conn.Reader(pgtx.Replica).QueryRow(ctx, `
		SELECT id, "projectId", slug, "enrollmentType", "scepConfigId", "caId" FROM pki_certificate_profiles WHERE id = @id`,
		pgx.NamedArgs{"id": profileID}).Scan(&profile.ID, &profile.ProjectID, &profile.Slug, &profile.EnrollmentType, &profile.ConfigID, &profile.CaID)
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
		SELECT id, "allowCertBasedRenewal", "includeCaCertInResponse", "raCertificate", "encryptedRaPrivateKey",
			"hashedChallengePassword", "challengeType"
		FROM pki_scep_enrollment_configs WHERE id = @id`,
		pgx.NamedArgs{"id": configID}).Scan(&config.ID, &config.AllowCertBasedRenewal, &config.IncludeCACertInResponse, &config.RACertificate,
		&config.EncryptedRAKey, &config.HashedChallengePassword, &config.ChallengeType)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find SCEP configuration").WithErrf("scep.FindConfig(id=%s): %w", configID, err)
	}
	return &config, nil
}

func (p *Postgres) ConsumeDynamicChallenge(ctx context.Context, configID uuid.UUID, hashedChallenge string) (bool, error) {
	tag, err := p.conn.Writer().Exec(ctx, `
		DELETE FROM pki_scep_dynamic_challenges
		WHERE "hashedChallenge" = @hash AND "scepConfigId" = @config AND "expiresAt" > now()`,
		pgx.NamedArgs{"hash": hashedChallenge, "config": configID})
	if err != nil {
		return false, errutil.DatabaseErr("Consume SCEP dynamic challenge by hash").WithErrf("scep.ConsumeDynamicChallenge(config=%s): %w", configID, err)
	}
	return tag.RowsAffected() > 0, nil
}

func (p *Postgres) FindTransaction(ctx context.Context, profileID uuid.UUID, transactionID string) (*models.Transaction, error) {
	var t models.Transaction
	err := p.conn.Reader(pgtx.Replica).QueryRow(ctx, `
		SELECT "signerCertDer", "certificateRequestId", "clientCipherOid", "expiresAt"
		FROM pki_scep_transactions WHERE "profileId" = @profile AND "transactionId" = @txn LIMIT 1`,
		pgx.NamedArgs{"profile": profileID, "txn": transactionID}).Scan(&t.SignerCertificateDER, &t.CertificateRequestID, &t.ClientCipherOID, &t.ExpiresAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errutil.DatabaseErr("Failed to find SCEP transaction").WithErrf("scep.FindTransaction(profile=%s): %w", profileID, err)
	}
	return &t, nil
}
