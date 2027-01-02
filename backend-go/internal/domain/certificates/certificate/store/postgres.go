package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/certificates/certificate/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct {
	conn pgtx.Conn
}

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

const columns = `c.id, c."createdAt", c."updatedAt", c."caId", c.status, c."serialNumber", c."friendlyName",
	c."commonName", c."notBefore", c."notAfter", c."revokedAt", c."revocationReason", c."altNames", c."caCertId",
	c."certificateTemplateId", c."keyUsages", c."extendedKeyUsages", c."projectId", c."pkiSubscriberId",
	c."profileId", c."renewBeforeDays", c."renewedFromCertificateId", c."renewedByCertificateId", c."renewalError",
	c."keyAlgorithm", c."signatureAlgorithm", c."subjectOrganization", c."subjectOrganizationalUnit",
	c."subjectCountry", c."subjectState", c."subjectLocality", c."subjectDomainComponents",
	c."fingerprintSha256", c."fingerprintSha1", c."isCA", c."pathLength", c.source, c."discoveryMetadata",
	c."externalMetadata", c."customExtensions", c."applicationId", c."keySource", c."hsmConnectorId",
	c."hsmKeyLabel", c."hsmKeyId", c."hsmPublicKeySpki", c."orderId", c."deletedAt", c."deletedByActorType",
	c."deletedByActorId", c."deletedByActorName", c."deletedVia", c."revokedByActorType", c."revokedByActorId",
	c."revokedByActorName", c."revokedVia"`

func scanTargets(r *models.Record) []any {
	return []any{&r.ID, &r.CreatedAt, &r.UpdatedAt, &r.CaID, &r.Status, &r.SerialNumber, &r.FriendlyName,
		&r.CommonName, &r.NotBefore, &r.NotAfter, &r.RevokedAt, &r.RevocationReason, &r.AltNames, &r.CaCertID,
		&r.CertificateTemplateID, &r.KeyUsages, &r.ExtendedKeyUsages, &r.ProjectID, &r.PkiSubscriberID,
		&r.ProfileID, &r.RenewBeforeDays, &r.RenewedFromCertificateID, &r.RenewedByCertificateID, &r.RenewalError,
		&r.KeyAlgorithm, &r.SignatureAlgorithm, &r.SubjectOrganization, &r.SubjectOrganizationalUnit,
		&r.SubjectCountry, &r.SubjectState, &r.SubjectLocality, &r.SubjectDomainComponents,
		&r.FingerprintSha256, &r.FingerprintSha1, &r.IsCA, &r.PathLength, &r.Source, &r.DiscoveryMetadata,
		&r.ExternalMetadata, &r.CustomExtensions, &r.ApplicationID, &r.KeySource, &r.HsmConnectorID,
		&r.HsmKeyLabel, &r.HsmKeyID, &r.HsmPublicKeySpki, &r.OrderID, &r.DeletedAt, &r.DeletedByActorType,
		&r.DeletedByActorID, &r.DeletedByActorName, &r.DeletedVia, &r.RevokedByActorType, &r.RevokedByActorID,
		&r.RevokedByActorName, &r.RevokedVia}
}

func dbErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to query certificates").WithErrf("certificate store %s: %w", op, err)
}

func (s *postgres) Create(ctx context.Context, cert *models.Certificate) (*models.Certificate, error) {
	r := cert.Record()
	_, err := s.conn.Writer().Exec(ctx, `
		INSERT INTO certificates (id, "caId", status, "serialNumber", "friendlyName", "commonName", "notBefore",
			"notAfter", "revokedAt", "revocationReason", "altNames", "caCertId", "keyUsages", "extendedKeyUsages",
			"projectId", "profileId", "renewBeforeDays", "renewedFromCertificateId", "keyAlgorithm",
			"signatureAlgorithm", "subjectOrganization", "subjectOrganizationalUnit", "subjectCountry",
			"subjectState", "subjectLocality", "subjectDomainComponents", "fingerprintSha256", "fingerprintSha1",
			"isCA", "pathLength", source, "externalMetadata", "applicationId", "keySource", "orderId")
		VALUES (@id, @caId, @status, @serialNumber, @friendlyName, @commonName, @notBefore, @notAfter,
			@revokedAt, @revocationReason, @altNames, @caCertId, @keyUsages, @extendedKeyUsages, @projectId,
			@profileId, @renewBeforeDays, @renewedFromCertificateId, @keyAlgorithm, @signatureAlgorithm,
			@subjectOrganization, @subjectOrganizationalUnit, @subjectCountry, @subjectState, @subjectLocality,
			@subjectDomainComponents, @fingerprintSha256, @fingerprintSha1, @isCA, @pathLength, @source,
			@externalMetadata, @applicationId, @keySource, @orderId)`,
		pgx.NamedArgs{
			"id": r.ID, "caId": r.CaID, "status": r.Status, "serialNumber": r.SerialNumber,
			"friendlyName": r.FriendlyName, "commonName": r.CommonName, "notBefore": r.NotBefore,
			"notAfter": r.NotAfter, "revokedAt": r.RevokedAt, "revocationReason": r.RevocationReason,
			"altNames": r.AltNames, "caCertId": r.CaCertID, "keyUsages": r.KeyUsages,
			"extendedKeyUsages": r.ExtendedKeyUsages, "projectId": r.ProjectID, "profileId": r.ProfileID,
			"renewBeforeDays": r.RenewBeforeDays, "renewedFromCertificateId": r.RenewedFromCertificateID,
			"keyAlgorithm": r.KeyAlgorithm, "signatureAlgorithm": r.SignatureAlgorithm,
			"subjectOrganization": r.SubjectOrganization, "subjectOrganizationalUnit": r.SubjectOrganizationalUnit,
			"subjectCountry": r.SubjectCountry, "subjectState": r.SubjectState, "subjectLocality": r.SubjectLocality,
			"subjectDomainComponents": r.SubjectDomainComponents, "fingerprintSha256": r.FingerprintSha256,
			"fingerprintSha1": r.FingerprintSha1, "isCA": r.IsCA, "pathLength": r.PathLength, "source": r.Source,
			"externalMetadata": r.ExternalMetadata, "applicationId": r.ApplicationID, "keySource": r.KeySource,
			"orderId": r.OrderID,
		})
	if err != nil {
		return nil, dbErr("Create", err)
	}
	// Read back from the primary: the replica may not have the row yet.
	return s.findOne(ctx, s.conn.Reader(pgtx.Primary), `SELECT `+columns+` FROM certificates c WHERE c.id = @id`, pgx.NamedArgs{"id": r.ID})
}

func (s *postgres) CreateBody(ctx context.Context, certID uuid.UUID, body models.Body) error {
	_, err := s.conn.Writer().Exec(ctx, `
		INSERT INTO certificate_bodies ("certId", "encryptedCertificate", "encryptedCertificateChain")
		VALUES (@certId, @cert, @chain)`,
		pgx.NamedArgs{"certId": certID, "cert": body.EncryptedCertificate, "chain": body.EncryptedCertificateChain})
	if err != nil {
		return dbErr("CreateBody", err)
	}
	return nil
}

func (s *postgres) CreateSecret(ctx context.Context, certID uuid.UUID, encryptedPrivateKey []byte) error {
	_, err := s.conn.Writer().Exec(ctx, `
		INSERT INTO certificate_secrets ("certId", "encryptedPrivateKey") VALUES (@certId, @key)`,
		pgx.NamedArgs{"certId": certID, "key": encryptedPrivateKey})
	if err != nil {
		return dbErr("CreateSecret", err)
	}
	return nil
}

func (s *postgres) findOne(ctx context.Context, q pg.Querier, sql string, args pgx.NamedArgs) (*models.Certificate, error) {
	var r models.Record
	err := q.QueryRow(ctx, sql, args).Scan(scanTargets(&r)...)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, dbErr("findOne", err)
	}
	return models.Restore(r), nil
}

func (s *postgres) FindByID(ctx context.Context, id uuid.UUID) (*models.Certificate, error) {
	return s.findOne(ctx, s.conn.Reader(pgtx.Replica), `SELECT `+columns+` FROM certificates c WHERE c.id = @id`, pgx.NamedArgs{"id": id})
}

func (s *postgres) FindBySerialNumberInOrg(ctx context.Context, orgID uuid.UUID, serialNumber string) (*models.Certificate, error) {
	return s.findOne(ctx, s.conn.Reader(pgtx.Replica), `
		SELECT `+columns+` FROM certificates c JOIN projects p ON p.id = c."projectId"
		WHERE p."orgId" = @orgId AND c."serialNumber" = @serialNumber
		ORDER BY c."deletedAt" DESC NULLS FIRST LIMIT 1`,
		pgx.NamedArgs{"orgId": orgID, "serialNumber": serialNumber})
}

// detailsQuery mirrors the TS findWithFullDetails: the originating request is the first request that
// produced the certificate.
const detailsQuery = `
	SELECT ` + columns + `, ca.name, p.slug,
		CASE WHEN c."caId" IS NULL THEN NULL WHEN ica.id IS NOT NULL THEN 'internal' ELSE 'external' END,
		app.name, cs."certId" IS NOT NULL,
		(
			(originating_request.csr IS NOT NULL OR EXISTS (
				SELECT 1 FROM certificate_bodies body WHERE body."certId" = c.id AND body."importedCsr" IS NOT NULL))
			AND COALESCE(originating_request."enrollmentType", 'api') = 'api'
			AND EXISTS (
				SELECT 1 FROM pki_certificate_profiles profile
				LEFT JOIN external_certificate_authorities external_ca ON external_ca."caId" = profile."caId"
				WHERE profile.id = c."profileId" AND profile."caId" IS NOT NULL
					AND (external_ca.type IS NULL OR external_ca.type NOT IN ('aws-acm-public-ca')))
		),
		COALESCE(originating_request."enrollmentType", p."enrollmentType",
			CASE WHEN c."caId" IS NULL AND c.source IN ('imported', 'discovered') THEN NULL ELSE 'api' END),
		COALESCE(originating_request."enrollmentType", 'api') <> 'api'
	FROM certificates c
	LEFT JOIN certificate_authorities ca ON ca.id = c."caId"
	LEFT JOIN pki_certificate_profiles p ON p.id = c."profileId"
	LEFT JOIN internal_certificate_authorities ica ON ica."caId" = ca.id
	LEFT JOIN pki_applications app ON app.id = c."applicationId"
	LEFT JOIN certificate_secrets cs ON cs."certId" = c.id
	LEFT JOIN LATERAL (
		SELECT originating.csr, originating."enrollmentType" FROM certificate_requests originating
		WHERE originating."certificateId" = c.id AND originating."createdAt" <= @latestCreatedAt
		ORDER BY originating."createdAt" ASC LIMIT 1
	) originating_request ON true`

// latestOriginatingRequestCreatedAt bounds the originating-request lookup. certificate_requests is
// partitioned by createdAt, so the bound must arrive as a value or Postgres opens every partition; it is a
// day ahead because a request's createdAt comes from the clock of the pod that wrote it.
func latestOriginatingRequestCreatedAt() time.Time { return time.Now().Add(24 * time.Hour) }

func scanDetails(row pgx.Row) (*models.Details, error) {
	var r models.Record
	var d models.Details
	var caType *string
	targets := append(scanTargets(&r), &d.CaName, &d.ProfileName, &caType, &d.ApplicationName, &d.HasPrivateKey,
		&d.CanRenewFromCsr, &d.EnrollmentType, &d.IsRenewedByClient)
	if err := row.Scan(targets...); err != nil {
		return nil, err
	}
	if caType != nil {
		t := models.CaType(*caType)
		d.CaType = &t
	}
	d.Certificate = models.Restore(r)
	return &d, nil
}

func (s *postgres) findDetails(ctx context.Context, where string, args pgx.NamedArgs) (*models.Details, error) {
	args["latestCreatedAt"] = latestOriginatingRequestCreatedAt()
	d, err := scanDetails(s.conn.Reader(pgtx.Replica).QueryRow(ctx, detailsQuery+where, args))
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, dbErr("findDetails", err)
	}
	return d, nil
}

func (s *postgres) FindDetailsByID(ctx context.Context, id uuid.UUID) (*models.Details, error) {
	return s.findDetails(ctx, ` WHERE c.id = @id LIMIT 1`, pgx.NamedArgs{"id": id})
}

func (s *postgres) FindDetailsBySerialNumberInOrg(ctx context.Context, orgID uuid.UUID, serialNumber string) (*models.Details, error) {
	return s.findDetails(ctx, `
		WHERE c."projectId" IN (SELECT id FROM projects WHERE "orgId" = @orgId) AND c."serialNumber" = @serialNumber
		ORDER BY c."deletedAt" DESC NULLS FIRST LIMIT 1`,
		pgx.NamedArgs{"orgId": orgID, "serialNumber": serialNumber})
}

func (s *postgres) FindBody(ctx context.Context, certID uuid.UUID) (*models.Body, error) {
	var b models.Body
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `
		SELECT "encryptedCertificate", "encryptedCertificateChain" FROM certificate_bodies WHERE "certId" = @certId LIMIT 1`,
		pgx.NamedArgs{"certId": certID}).Scan(&b.EncryptedCertificate, &b.EncryptedCertificateChain)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, dbErr("FindBody", err)
	}
	return &b, nil
}

func (s *postgres) FindEncryptedPrivateKey(ctx context.Context, certID uuid.UUID) ([]byte, error) {
	var key []byte
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `
		SELECT "encryptedPrivateKey" FROM certificate_secrets WHERE "certId" = @certId LIMIT 1`,
		pgx.NamedArgs{"certId": certID}).Scan(&key)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, dbErr("FindEncryptedPrivateKey", err)
	}
	return key, nil
}

func (s *postgres) ListMetadata(ctx context.Context, certID uuid.UUID) ([]models.MetadataEntry, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT key, COALESCE(value, '') FROM resource_metadata WHERE "certificateId" = @certId ORDER BY "createdAt", id`,
		pgx.NamedArgs{"certId": certID})
	if err != nil {
		return nil, dbErr("ListMetadata", err)
	}
	entries, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (models.MetadataEntry, error) {
		var e models.MetadataEntry
		err := row.Scan(&e.Key, &e.Value)
		return e, err
	})
	if err != nil {
		return nil, dbErr("ListMetadata", err)
	}
	return entries, nil
}

func (s *postgres) FindLatestRenewalOf(ctx context.Context, cert *models.Certificate) (*uuid.UUID, error) {
	var id uuid.UUID
	rec := cert.Record()
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `
		SELECT id FROM certificates
		WHERE "orderId" = @orderId AND status <> 'revoked' AND "deletedAt" IS NULL AND "notAfter" > NOW()
			AND ("createdAt", id) > (SELECT "createdAt", id FROM certificates WHERE id = @id)
		ORDER BY "createdAt" DESC, id DESC LIMIT 1`,
		pgx.NamedArgs{"orderId": rec.OrderID, "id": rec.ID}).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, dbErr("FindLatestRenewalOf", err)
	}
	return &id, nil
}

func (s *postgres) FindRequester(ctx context.Context, certID uuid.UUID) (*models.Requester, error) {
	var r models.Requester
	var actorID *uuid.UUID
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `
		SELECT "requestedByActorType", "requestedByActorId", "requestedByActorName", "requestedVia", "enrollmentType"
		FROM certificate_requests WHERE "certificateId" = @certId ORDER BY "createdAt" ASC LIMIT 1`,
		pgx.NamedArgs{"certId": certID}).Scan(&r.ActorType, &actorID, &r.ActorName, &r.Via, &r.EnrollmentType)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, dbErr("FindRequester", err)
	}
	if actorID != nil {
		id := actorID.String()
		r.ActorID = &id
	}
	return &r, nil
}
