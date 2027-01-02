package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/certificates/certauthority/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func collectOne[T any](rows pgx.Rows, queryErr error, op string) (*T, error) {
	if queryErr != nil {
		return nil, dbErr(op, queryErr)
	}
	v, err := pgx.CollectExactlyOneRow(rows, pgx.RowToAddrOfStructByNameLax[T])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	if err != nil {
		return nil, dbErr(op, err)
	}
	return v, nil
}

const secretColumns = `id, "createdAt", "updatedAt", "caId", "encryptedPrivateKey", "keySource", "hsmConnectorId",
	"appConnectionId", "externalKeyId", "publicKeySpki", "postQuantumExternalKeyId"`

func (s *postgres) CreateSecret(ctx context.Context, sec *models.Secret) (*models.Secret, error) {
	rows, err := s.conn.Writer().Query(ctx, `
		INSERT INTO certificate_authority_secret ("caId", "encryptedPrivateKey", "keySource", "hsmConnectorId",
			"appConnectionId", "externalKeyId", "publicKeySpki", "postQuantumExternalKeyId")
		VALUES (@caId, @encryptedPrivateKey, @keySource, @hsmConnectorId, @appConnectionId, @externalKeyId,
			@publicKeySpki, @postQuantumExternalKeyId)
		RETURNING `+secretColumns, pgx.NamedArgs{
		"caId": sec.CaID, "encryptedPrivateKey": sec.EncryptedPrivateKey, "keySource": string(sec.KeySource),
		"hsmConnectorId": sec.HsmConnectorID, "appConnectionId": sec.AppConnectionID, "externalKeyId": sec.ExternalKeyID,
		"publicKeySpki": sec.PublicKeySpki, "postQuantumExternalKeyId": sec.PostQuantumExternalKeyID,
	})
	return collectOne[models.Secret](rows, err, "certauthority.CreateSecret")
}

func (s *postgres) FindSecret(ctx context.Context, from pgtx.ReadFrom, caID uuid.UUID) (*models.Secret, error) {
	rows, err := s.conn.Reader(from).Query(ctx,
		`SELECT `+secretColumns+` FROM certificate_authority_secret WHERE "caId" = @caId ORDER BY "createdAt" ASC LIMIT 1`,
		pgx.NamedArgs{"caId": caID})
	return collectOne[models.Secret](rows, err, "certauthority.FindSecret")
}

const certColumns = `id, "createdAt", "updatedAt", "caId", "encryptedCertificate", "encryptedCertificateChain", version, "caSecretId"`

func (s *postgres) CreateCert(ctx context.Context, c *models.Cert) (*models.Cert, error) {
	rows, err := s.conn.Writer().Query(ctx, `
		INSERT INTO certificate_authority_certs ("caId", "encryptedCertificate", "encryptedCertificateChain", version, "caSecretId")
		VALUES (@caId, @cert, @chain, @version, @caSecretId) RETURNING `+certColumns, pgx.NamedArgs{
		"caId": c.CaID, "cert": c.EncryptedCertificate, "chain": c.EncryptedCertificateChain, "version": c.Version,
		"caSecretId": c.CaSecretID,
	})
	return collectOne[models.Cert](rows, err, "certauthority.CreateCert")
}

func (s *postgres) FindCert(ctx context.Context, from pgtx.ReadFrom, id uuid.UUID) (*models.Cert, error) {
	rows, err := s.conn.Reader(from).Query(ctx, `SELECT `+certColumns+` FROM certificate_authority_certs WHERE id = @id`,
		pgx.NamedArgs{"id": id})
	return collectOne[models.Cert](rows, err, "certauthority.FindCert")
}

func (s *postgres) ListCerts(ctx context.Context, caID uuid.UUID) ([]*models.Cert, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx,
		`SELECT `+certColumns+` FROM certificate_authority_certs WHERE "caId" = @caId ORDER BY version ASC`,
		pgx.NamedArgs{"caId": caID})
	if err != nil {
		return nil, dbErr("certauthority.ListCerts", err)
	}
	certs, err := pgx.CollectRows(rows, pgx.RowToAddrOfStructByNameLax[models.Cert])
	if err != nil {
		return nil, dbErr("certauthority.ListCerts", err)
	}
	return certs, nil
}

const crlColumns = `id, "createdAt", "updatedAt", "caId", "encryptedCrl", "caSecretId", "thisUpdate", "nextUpdate", "crlNumber"`

func (s *postgres) CreateCrl(ctx context.Context, c *models.Crl) (*models.Crl, error) {
	rows, err := s.conn.Writer().Query(ctx, `
		INSERT INTO certificate_authority_crl ("caId", "encryptedCrl", "caSecretId", "thisUpdate", "nextUpdate", "crlNumber")
		VALUES (@caId, @crl, @caSecretId, @thisUpdate, @nextUpdate, @crlNumber) RETURNING `+crlColumns, pgx.NamedArgs{
		"caId": c.CaID, "crl": c.EncryptedCrl, "caSecretId": c.CaSecretID, "thisUpdate": c.ThisUpdate,
		"nextUpdate": c.NextUpdate, "crlNumber": c.CrlNumber,
	})
	return collectOne[models.Crl](rows, err, "certauthority.CreateCrl")
}

func (s *postgres) FindCrl(ctx context.Context, from pgtx.ReadFrom, caID uuid.UUID) (*models.Crl, error) {
	rows, err := s.conn.Reader(from).Query(ctx, `SELECT `+crlColumns+` FROM certificate_authority_crl WHERE "caId" = @caId`,
		pgx.NamedArgs{"caId": caID})
	return collectOne[models.Crl](rows, err, "certauthority.FindCrl")
}

func (s *postgres) FindCrlByID(ctx context.Context, id uuid.UUID) (*models.Crl, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `SELECT `+crlColumns+` FROM certificate_authority_crl WHERE id = @id`,
		pgx.NamedArgs{"id": id})
	return collectOne[models.Crl](rows, err, "certauthority.FindCrlByID")
}

func (s *postgres) ReplaceCrl(ctx context.Context, c *models.Crl, expectedNumber int64) (bool, error) {
	tag, err := s.conn.Writer().Exec(ctx, `
		UPDATE certificate_authority_crl SET "encryptedCrl" = @crl, "thisUpdate" = @thisUpdate, "nextUpdate" = @nextUpdate,
			"crlNumber" = @crlNumber, "updatedAt" = now()
		WHERE id = @id AND "crlNumber" = @expected`, pgx.NamedArgs{
		"id": c.ID, "crl": c.EncryptedCrl, "thisUpdate": c.ThisUpdate, "nextUpdate": c.NextUpdate,
		"crlNumber": c.CrlNumber, "expected": expectedNumber,
	})
	if err != nil {
		return false, dbErr("certauthority.ReplaceCrl", err)
	}
	return tag.RowsAffected() > 0, nil
}

const crossSignedColumns = `id, "caId", "encryptedCertificate", "encryptedCertificateChain", issuer, "serialNumber",
	"publicKeyFingerprint", "notBefore", "notAfter", "maxPathLength", "createdAt", "updatedAt"`

func (s *postgres) FindCrossSigned(ctx context.Context, caID uuid.UUID) (*models.CrossSignedCert, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx,
		`SELECT `+crossSignedColumns+` FROM certificate_authority_cross_signed_certs WHERE "caId" = @caId`,
		pgx.NamedArgs{"caId": caID})
	return collectOne[models.CrossSignedCert](rows, err, "certauthority.FindCrossSigned")
}

func (s *postgres) SaveCrossSigned(ctx context.Context, c *models.CrossSignedCert) (*models.CrossSignedCert, error) {
	rows, err := s.conn.Writer().Query(ctx, `
		INSERT INTO certificate_authority_cross_signed_certs ("caId", "encryptedCertificate", "encryptedCertificateChain",
			issuer, "serialNumber", "publicKeyFingerprint", "notBefore", "notAfter", "maxPathLength")
		VALUES (@caId, @cert, @chain, @issuer, @serial, @fingerprint, @notBefore, @notAfter, @maxPathLength)
		ON CONFLICT ("caId") DO UPDATE SET "encryptedCertificate" = EXCLUDED."encryptedCertificate",
			"encryptedCertificateChain" = EXCLUDED."encryptedCertificateChain", issuer = EXCLUDED.issuer,
			"serialNumber" = EXCLUDED."serialNumber", "publicKeyFingerprint" = EXCLUDED."publicKeyFingerprint",
			"notBefore" = EXCLUDED."notBefore", "notAfter" = EXCLUDED."notAfter",
			"maxPathLength" = EXCLUDED."maxPathLength", "updatedAt" = now()
		RETURNING `+crossSignedColumns, pgx.NamedArgs{
		"caId": c.CaID, "cert": c.EncryptedCertificate, "chain": c.EncryptedCertificateChain, "issuer": c.Issuer,
		"serial": c.SerialNumber, "fingerprint": c.PublicKeyFingerprint, "notBefore": c.NotBefore,
		"notAfter": c.NotAfter, "maxPathLength": c.MaxPathLength,
	})
	return collectOne[models.CrossSignedCert](rows, err, "certauthority.SaveCrossSigned")
}

func (s *postgres) DeleteCrossSigned(ctx context.Context, caID uuid.UUID) (*models.CrossSignedCert, error) {
	rows, err := s.conn.Writer().Query(ctx,
		`DELETE FROM certificate_authority_cross_signed_certs WHERE "caId" = @caId RETURNING `+crossSignedColumns,
		pgx.NamedArgs{"caId": caID})
	return collectOne[models.CrossSignedCert](rows, err, "certauthority.DeleteCrossSigned")
}

const caHierarchyCTE = `WITH RECURSIVE ca_hierarchy AS (
		SELECT "caId", "parentCaId", 0 AS depth FROM internal_certificate_authorities WHERE "caId" = @caId
		UNION
		SELECT ica."caId", ica."parentCaId", ca_hierarchy.depth + 1
		FROM internal_certificate_authorities ica JOIN ca_hierarchy ON ca_hierarchy."parentCaId" = ica."caId"
		WHERE ca_hierarchy.depth < @maxDepth
	)`

const crossSignedColumnsQualified = `c.id, c."caId", c."encryptedCertificate", c."encryptedCertificateChain", c.issuer,
	c."serialNumber", c."publicKeyFingerprint", c."notBefore", c."notAfter", c."maxPathLength", c."createdAt", c."updatedAt"`

func (s *postgres) FindValidCrossSignedInHierarchy(ctx context.Context, caID uuid.UUID, fingerprints []string, now time.Time) ([]*models.CrossSignedCert, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, caHierarchyCTE+`
		SELECT `+crossSignedColumnsQualified+`
		FROM certificate_authority_cross_signed_certs c JOIN ca_hierarchy ON ca_hierarchy."caId" = c."caId"
		WHERE c."notAfter" > @now AND c."notBefore" <= @now AND c."publicKeyFingerprint" = ANY(@fingerprints)`,
		pgx.NamedArgs{"caId": caID, "maxDepth": MaxCaHierarchyDepth, "now": now, "fingerprints": fingerprints})
	if err != nil {
		return nil, dbErr("certauthority.FindValidCrossSignedInHierarchy", err)
	}
	out, err := pgx.CollectRows(rows, pgx.RowToAddrOfStructByNameLax[models.CrossSignedCert])
	if err != nil {
		return nil, dbErr("certauthority.FindValidCrossSignedInHierarchy", err)
	}
	return out, nil
}

func (s *postgres) LockHierarchyAndFindUnexpiredCrossSigned(ctx context.Context, caID uuid.UUID, now time.Time) ([]models.CrossSignedInHierarchy, error) {
	w := s.conn.Writer()
	args := pgx.NamedArgs{"caId": caID, "maxDepth": MaxCaHierarchyDepth, "now": now}
	if _, err := w.Exec(ctx, caHierarchyCTE+`
		SELECT id FROM certificate_authorities WHERE id IN (SELECT "caId" FROM ca_hierarchy) ORDER BY id FOR UPDATE`, args); err != nil {
		return nil, dbErr("certauthority.LockHierarchyAndFindUnexpiredCrossSigned", err)
	}
	rows, err := w.Query(ctx, caHierarchyCTE+`
		SELECT `+crossSignedColumnsQualified+`, ca_hierarchy.depth, ca.name AS "caName"
		FROM certificate_authority_cross_signed_certs c
		JOIN ca_hierarchy ON ca_hierarchy."caId" = c."caId"
		JOIN certificate_authorities ca ON ca.id = c."caId"
		WHERE c."notAfter" > @now`, args)
	if err != nil {
		return nil, dbErr("certauthority.LockHierarchyAndFindUnexpiredCrossSigned", err)
	}
	type row struct {
		models.CrossSignedCert
		Depth  int    `db:"depth"`
		CaName string `db:"caName"`
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByNameLax[row])
	if err != nil {
		return nil, dbErr("certauthority.LockHierarchyAndFindUnexpiredCrossSigned", err)
	}
	out := make([]models.CrossSignedInHierarchy, len(found))
	for i, r := range found {
		out[i] = models.CrossSignedInHierarchy{Cert: r.CrossSignedCert, Depth: r.Depth, CaName: r.CaName}
	}
	return out, nil
}

func (s *postgres) LockCA(ctx context.Context, caID uuid.UUID) error {
	if _, err := s.conn.Writer().Exec(ctx, `SELECT id FROM certificate_authorities WHERE id = @id FOR UPDATE`, pgx.NamedArgs{"id": caID}); err != nil {
		return dbErr("certauthority.LockCA", err)
	}
	return nil
}

func (s *postgres) FindMaxSubCaDepth(ctx context.Context, from pgtx.ReadFrom, caID uuid.UUID) (int, error) {
	var depth int
	err := s.conn.Reader(from).QueryRow(ctx, `
		WITH RECURSIVE sub_cas AS (
			SELECT "caId", 1 AS depth FROM internal_certificate_authorities WHERE "parentCaId" = @caId
			UNION
			SELECT ica."caId", sub_cas.depth + 1
			FROM internal_certificate_authorities ica JOIN sub_cas ON sub_cas."caId" = ica."parentCaId"
			WHERE sub_cas.depth < @maxDepth
		)
		SELECT COALESCE(MAX(depth), 0) FROM sub_cas`, pgx.NamedArgs{"caId": caID, "maxDepth": MaxCaHierarchyDepth}).Scan(&depth)
	if err != nil {
		return 0, dbErr("certauthority.FindMaxSubCaDepth", err)
	}
	return depth, nil
}
