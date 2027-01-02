package store

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/certificates/codesigning/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// TODO(port): certificates. Read through that unit's certificate store once it is ported.
func (s *postgres) FindCertificateMaterial(ctx context.Context, certificateID uuid.UUID) (*models.CertificateMaterial, error) {
	m := models.CertificateMaterial{CertificateID: certificateID}
	var keySource string
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `
		SELECT c."keySource", c."keyAlgorithm", c."notAfter", c."hsmConnectorId", c."hsmKeyLabel", c."hsmKeyId",
			(SELECT cs."encryptedPrivateKey" FROM certificate_secrets cs WHERE cs."certId" = c.id LIMIT 1),
			(SELECT cb."encryptedCertificate" FROM certificate_bodies cb WHERE cb."certId" = c.id LIMIT 1)
		FROM certificates c WHERE c.id = @id`, pgx.NamedArgs{"id": certificateID}).Scan(
		&keySource, &m.KeyAlgorithm, &m.NotAfter, &m.HsmConnectorID, &m.HsmKeyLabel, &m.HsmKeyID,
		&m.EncryptedPrivateKey, &m.EncryptedCertificate)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	if err != nil {
		return nil, dbErr("FindCertificateMaterial", err)
	}
	m.KeySource = models.KeySource(keySource)
	return &m, nil
}
