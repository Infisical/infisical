package store

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/certificates/certificate/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func (s *postgres) FindByIDForShare(ctx context.Context, id uuid.UUID) (*models.Certificate, error) {
	return s.findOne(ctx, s.conn.Writer(), `SELECT `+columns+` FROM certificates c WHERE c.id = @id FOR SHARE`, pgx.NamedArgs{"id": id})
}

func (s *postgres) SetRenewBeforeDays(ctx context.Context, id uuid.UUID, days *int) error {
	_, err := s.conn.Writer().Exec(ctx, `UPDATE certificates SET "renewBeforeDays" = @days, "updatedAt" = NOW() WHERE id = @id`,
		pgx.NamedArgs{"id": id, "days": days})
	if err != nil {
		return dbErr("SetRenewBeforeDays", err)
	}
	return nil
}

func (s *postgres) ReplaceMetadata(ctx context.Context, certID, orgID uuid.UUID, entries []models.MetadataEntry) error {
	if _, err := s.conn.Writer().Exec(ctx, `DELETE FROM resource_metadata WHERE "certificateId" = @certId`,
		pgx.NamedArgs{"certId": certID}); err != nil {
		return dbErr("ReplaceMetadata", err)
	}
	if len(entries) == 0 {
		return nil
	}
	keys := make([]string, len(entries))
	values := make([]string, len(entries))
	for i, e := range entries {
		keys[i], values[i] = e.Key, e.Value
	}
	_, err := s.conn.Writer().Exec(ctx, `
		INSERT INTO resource_metadata (key, value, "certificateId", "orgId")
		SELECT k, v, @certId, @orgId FROM unnest(@keys::text[], @values::text[]) WITH ORDINALITY AS m(k, v, n) ORDER BY n`,
		pgx.NamedArgs{"certId": certID, "orgId": orgID, "keys": keys, "values": values})
	if err != nil {
		return dbErr("ReplaceMetadata", err)
	}
	return nil
}

func (s *postgres) FindOriginatingEnrollmentType(ctx context.Context, certID uuid.UUID) (*string, error) {
	var enrollmentType *string
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `
		SELECT "enrollmentType" FROM certificate_requests
		WHERE "certificateId" = @certId AND "createdAt" <= @latestCreatedAt ORDER BY "createdAt" ASC LIMIT 1`,
		pgx.NamedArgs{"certId": certID, "latestCreatedAt": latestOriginatingRequestCreatedAt()}).Scan(&enrollmentType)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, dbErr("FindOriginatingEnrollmentType", err)
	}
	return enrollmentType, nil
}

func (s *postgres) CanRenewFromCsr(ctx context.Context, certID uuid.UUID) (bool, error) {
	var can bool
	// Primary: the auto-renewal toggle must see a CSR stored moments ago.
	err := s.conn.Reader(pgtx.Primary).QueryRow(ctx, `
		SELECT (
			(originating_request.csr IS NOT NULL OR EXISTS (
				SELECT 1 FROM certificate_bodies body WHERE body."certId" = c.id AND body."importedCsr" IS NOT NULL))
			AND COALESCE(originating_request."enrollmentType", 'api') = 'api'
			AND EXISTS (
				SELECT 1 FROM pki_certificate_profiles profile
				LEFT JOIN external_certificate_authorities external_ca ON external_ca."caId" = profile."caId"
				WHERE profile.id = c."profileId" AND profile."caId" IS NOT NULL
					AND (external_ca.type IS NULL OR external_ca.type NOT IN ('aws-acm-public-ca')))
		)
		FROM certificates c
		LEFT JOIN LATERAL (
			SELECT originating.csr, originating."enrollmentType" FROM certificate_requests originating
			WHERE originating."certificateId" = c.id AND originating."createdAt" <= @latestCreatedAt
			ORDER BY originating."createdAt" ASC LIMIT 1
		) originating_request ON true
		WHERE c.id = @id`,
		pgx.NamedArgs{"id": certID, "latestCreatedAt": latestOriginatingRequestCreatedAt()}).Scan(&can)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, dbErr("CanRenewFromCsr", err)
	}
	return can, nil
}
