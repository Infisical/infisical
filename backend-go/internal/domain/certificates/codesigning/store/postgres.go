package store

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/certificates/codesigning/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"github.com/infisical/api/internal/platform/pg/sqlfilter"
)

type postgres struct {
	conn pgtx.Conn
}

// NewPostgres returns the Store backed by pki_signers and the tables it reads with it.
func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

const signerColumns = `s.id, s."projectId", s.name, s.description, s.status, s."certificateId", s."approvalPolicyId",
	s."lastSignedAt", s."createdAt", s."updatedAt", s."caId", s."commonName", s."certificateTtlDays",
	s."certificateRenewBeforeDays", s."certificateFailureReason", s."keyAlgorithm", s."externalCaConfig",
	s."nextAutoRenewalAt", p."orgId" AS "ownerOrgId"`

const hasOpenRequestColumn = `EXISTS (SELECT 1 FROM pki_signer_certificate_issuance_jobs j
	WHERE j."signerId" = s.id AND j.status = 'pending') AS "hasOpenCertificateRequest"`

type signerRow struct {
	ID                         uuid.UUID  `db:"id"`
	ProjectID                  string     `db:"projectId"`
	Name                       string     `db:"name"`
	Description                *string    `db:"description"`
	Status                     string     `db:"status"`
	CertificateID              *uuid.UUID `db:"certificateId"`
	ApprovalPolicyID           *uuid.UUID `db:"approvalPolicyId"`
	LastSignedAt               *time.Time `db:"lastSignedAt"`
	CreatedAt                  time.Time  `db:"createdAt"`
	UpdatedAt                  time.Time  `db:"updatedAt"`
	CaID                       *uuid.UUID `db:"caId"`
	CommonName                 *string    `db:"commonName"`
	CertificateTTLDays         *int       `db:"certificateTtlDays"`
	CertificateRenewBeforeDays *int       `db:"certificateRenewBeforeDays"`
	CertificateFailureReason   *string    `db:"certificateFailureReason"`
	KeyAlgorithm               string     `db:"keyAlgorithm"`
	ExternalCaConfig           []byte     `db:"externalCaConfig"`
	NextAutoRenewalAt          *time.Time `db:"nextAutoRenewalAt"`
	OwnerOrgID                 uuid.UUID  `db:"ownerOrgId"`
}

func (r *signerRow) model() *models.Signer {
	return models.Restore(&models.Record{
		ID: r.ID, ProjectID: r.ProjectID, Name: r.Name, Description: r.Description, Status: models.Status(r.Status),
		CertificateID: r.CertificateID, ApprovalPolicyID: r.ApprovalPolicyID, LastSignedAt: r.LastSignedAt,
		CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt, CaID: r.CaID, CommonName: r.CommonName,
		CertificateTTLDays: r.CertificateTTLDays, CertificateRenewBeforeDays: r.CertificateRenewBeforeDays,
		CertificateFailureReason: r.CertificateFailureReason, KeyAlgorithm: r.KeyAlgorithm,
		ExternalCaConfig: r.ExternalCaConfig, NextAutoRenewalAt: r.NextAutoRenewalAt, OwnerOrgID: r.OwnerOrgID,
	})
}

func dbErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to query signers").WithErrf("codesigning.%s: %w", op, err)
}

func (s *postgres) FindByID(ctx context.Context, id uuid.UUID) (*models.Signer, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT `+signerColumns+` FROM pki_signers s JOIN projects p ON p.id = s."projectId"
		WHERE s.id = @id`, pgx.NamedArgs{"id": id})
	if err != nil {
		return nil, dbErr("FindByID", err)
	}
	row, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[signerRow])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	if err != nil {
		return nil, dbErr("FindByID", err)
	}
	return row.model(), nil
}

type detailRow struct {
	signerRow
	CaType                    *string    `db:"caType"`
	CertCommonName            *string    `db:"certificateCommonName"`
	CertSerialNumber          *string    `db:"certificateSerialNumber"`
	CertNotAfter              *time.Time `db:"certificateNotAfter"`
	CertNotBefore             *time.Time `db:"certificateNotBefore"`
	CertKeyAlgorithm          *string    `db:"certificateKeyAlgorithm"`
	CertKeySource             *string    `db:"certificateKeySource"`
	CertHsmConnectorID        *string    `db:"certificateHsmConnectorId"`
	CertHsmKeyLabel           *string    `db:"certificateHsmKeyLabel"`
	CertExternalMetadata      []byte     `db:"certificateExternalMetadata"`
	CertStatus                *string    `db:"certificateStatus"`
	CertCaID                  *string    `db:"certificateCaId"`
	SignerCaName              *string    `db:"signerCaName"`
	SignerCaStatus            *string    `db:"signerCaStatus"`
	SignerCaType              *string    `db:"signerCaType"`
	ApprovalPolicyName        *string    `db:"approvalPolicyName"`
	HasOpenCertificateRequest bool       `db:"hasOpenCertificateRequest"`
}

func (s *postgres) FindDetail(ctx context.Context, id uuid.UUID) (*models.Detail, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT `+signerColumns+`,
			CASE WHEN ca.id IS NULL THEN NULL ELSE COALESCE(eca.type, 'internal') END AS "caType",
			c."commonName" AS "certificateCommonName", c."serialNumber" AS "certificateSerialNumber",
			c."notAfter" AS "certificateNotAfter", c."notBefore" AS "certificateNotBefore",
			c."keyAlgorithm" AS "certificateKeyAlgorithm", c."keySource" AS "certificateKeySource",
			c."hsmConnectorId"::text AS "certificateHsmConnectorId", c."hsmKeyLabel" AS "certificateHsmKeyLabel",
			c."externalMetadata" AS "certificateExternalMetadata", c.status AS "certificateStatus",
			c."caId"::text AS "certificateCaId",
			sca.name AS "signerCaName", sca.status AS "signerCaStatus",
			CASE WHEN sca.id IS NULL THEN NULL ELSE COALESCE(seca.type, 'internal') END AS "signerCaType",
			ap.name AS "approvalPolicyName", `+hasOpenRequestColumn+`
		FROM pki_signers s
		JOIN projects p ON p.id = s."projectId"
		LEFT JOIN certificates c ON c.id = s."certificateId"
		LEFT JOIN approval_policies ap ON ap.id = s."approvalPolicyId"
		LEFT JOIN certificate_authorities ca ON c."caId" = ca.id OR (s."certificateId" IS NULL AND s."caId" = ca.id)
		LEFT JOIN external_certificate_authorities eca ON eca."caId" = ca.id
		LEFT JOIN certificate_authorities sca ON sca.id = s."caId"
		LEFT JOIN external_certificate_authorities seca ON seca."caId" = sca.id
		WHERE s.id = @id
		LIMIT 1`, pgx.NamedArgs{"id": id})
	if err != nil {
		return nil, dbErr("FindDetail", err)
	}
	row, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[detailRow])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	if err != nil {
		return nil, dbErr("FindDetail", err)
	}
	detail := &models.Detail{
		Signer: row.model(),
		Certificate: models.CertificateDetail{
			CertificateSummary: models.CertificateSummary{
				CommonName: row.CertCommonName, SerialNumber: row.CertSerialNumber, NotAfter: row.CertNotAfter, Status: row.CertStatus,
			},
			NotBefore: row.CertNotBefore, KeyAlgorithm: row.CertKeyAlgorithm, KeySource: row.CertKeySource,
			HsmConnectorID: row.CertHsmConnectorID, HsmKeyLabel: row.CertHsmKeyLabel, CaID: row.CertCaID,
			ExternalMetadata: row.CertExternalMetadata,
		},
		CaType:                    row.CaType,
		ApprovalPolicyName:        row.ApprovalPolicyName,
		HasOpenCertificateRequest: row.HasOpenCertificateRequest,
	}
	if row.CaID != nil && row.SignerCaName != nil && row.SignerCaStatus != nil && row.SignerCaType != nil {
		detail.SignerCa = &models.Authority{ID: *row.CaID, Name: *row.SignerCaName, Status: *row.SignerCaStatus, Type: *row.SignerCaType}
	}
	return detail, nil
}

var orderColumns = map[OrderBy]string{
	OrderByName:                "s.name",
	OrderByCertificateNotAfter: `c."notAfter"`,
	OrderByLastSignedAt:        `s."lastSignedAt"`,
	OrderByCreatedAt:           `s."createdAt"`,
}

func listFilter(projectID string, q *ListQuery) (string, pgx.NamedArgs) {
	where := `s."projectId" = @projectId`
	args := pgx.NamedArgs{"projectId": projectID}
	if q.SignerIDs != nil {
		where += ` AND s.id = ANY(@signerIds)`
		args["signerIds"] = q.SignerIDs
	}
	if q.Search != "" {
		where += ` AND (s.name ILIKE @search OR c."commonName" ILIKE @search)`
		args["search"] = "%" + sqlfilter.EscapeLike(q.Search) + "%"
	}
	return where, args
}

type listRow struct {
	signerRow
	CertCommonName            *string    `db:"certificateCommonName"`
	CertSerialNumber          *string    `db:"certificateSerialNumber"`
	CertNotAfter              *time.Time `db:"certificateNotAfter"`
	CertStatus                *string    `db:"certificateStatus"`
	ApprovalPolicyName        *string    `db:"approvalPolicyName"`
	HasOpenCertificateRequest bool       `db:"hasOpenCertificateRequest"`
}

func (s *postgres) List(ctx context.Context, projectID string, q *ListQuery) ([]models.ListItem, error) {
	where, args := listFilter(projectID, q)
	column, ok := orderColumns[q.OrderBy]
	if !ok {
		column = orderColumns[OrderByCreatedAt]
	}
	direction := "ASC"
	if q.Descending {
		direction = "DESC"
	}
	args["offset"], args["limit"] = q.Offset, q.Limit
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, fmt.Sprintf(`
		SELECT `+signerColumns+`,
			c."commonName" AS "certificateCommonName", c."serialNumber" AS "certificateSerialNumber",
			c."notAfter" AS "certificateNotAfter", c.status AS "certificateStatus",
			ap.name AS "approvalPolicyName", `+hasOpenRequestColumn+`
		FROM pki_signers s
		JOIN projects p ON p.id = s."projectId"
		LEFT JOIN certificates c ON c.id = s."certificateId"
		LEFT JOIN approval_policies ap ON ap.id = s."approvalPolicyId"
		WHERE %s
		ORDER BY %s %s NULLS LAST, s.id %s
		OFFSET @offset LIMIT @limit`, where, column, direction, direction), args)
	if err != nil {
		return nil, dbErr("List", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[listRow])
	if err != nil {
		return nil, dbErr("List", err)
	}
	items := make([]models.ListItem, len(found))
	for i := range found {
		r := &found[i]
		items[i] = models.ListItem{
			Signer: r.model(),
			Certificate: models.CertificateSummary{
				CommonName: r.CertCommonName, SerialNumber: r.CertSerialNumber, NotAfter: r.CertNotAfter, Status: r.CertStatus,
			},
			ApprovalPolicyName:        r.ApprovalPolicyName,
			HasOpenCertificateRequest: r.HasOpenCertificateRequest,
		}
	}
	return items, nil
}

func (s *postgres) Count(ctx context.Context, projectID string, q *ListQuery) (int, error) {
	where, args := listFilter(projectID, q)
	var count int
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `
		SELECT COUNT(*) FROM pki_signers s LEFT JOIN certificates c ON c.id = s."certificateId"
		WHERE `+where, args).Scan(&count)
	if err != nil {
		return 0, dbErr("Count", err)
	}
	return count, nil
}

type issuanceRow struct {
	Status           string     `db:"status"`
	FailureReason    *string    `db:"failureReason"`
	KeySource        string     `db:"keySource"`
	KeyAlgorithm     string     `db:"keyAlgorithm"`
	HsmConnectorID   *uuid.UUID `db:"hsmConnectorId"`
	HsmKeyLabel      *string    `db:"hsmKeyLabel"`
	ExternalOrderRef []byte     `db:"externalOrderRef"`
}

func (s *postgres) LatestIssuanceRequest(ctx context.Context, signerID uuid.UUID) (*models.IssuanceRequest, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, `
		SELECT status, "failureReason", "keySource", "keyAlgorithm", "hsmConnectorId", "hsmKeyLabel", "externalOrderRef"
		FROM pki_signer_certificate_issuance_jobs WHERE "signerId" = @signerId
		ORDER BY "createdAt" DESC LIMIT 1`, pgx.NamedArgs{"signerId": signerID})
	if err != nil {
		return nil, dbErr("LatestIssuanceRequest", err)
	}
	row, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[issuanceRow])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	if err != nil {
		return nil, dbErr("LatestIssuanceRequest", err)
	}
	return &models.IssuanceRequest{
		Status: row.Status, FailureReason: row.FailureReason, KeySource: row.KeySource, KeyAlgorithm: row.KeyAlgorithm,
		HsmConnectorID: row.HsmConnectorID, HsmKeyLabel: row.HsmKeyLabel, ExternalOrderRef: row.ExternalOrderRef,
	}, nil
}

func (s *postgres) UnsettledRevocation(ctx context.Context, signerID uuid.UUID) (*models.Revocation, error) {
	var rev models.Revocation
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `
		SELECT status, "caRequestId", "failureReason" FROM pki_signer_certificate_revocations
		WHERE "signerId" = @signerId AND status IN ('submitting', 'awaiting_approval', 'failed')
		LIMIT 1`, pgx.NamedArgs{"signerId": signerID}).Scan(&rev.Status, &rev.CaRequestID, &rev.FailureReason)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	if err != nil {
		return nil, dbErr("UnsettledRevocation", err)
	}
	return &rev, nil
}

func (s *postgres) returning(ctx context.Context, op, query string, args pgx.NamedArgs) (*models.Signer, error) {
	rows, err := s.conn.Writer().Query(ctx, `
		WITH s AS (`+query+` RETURNING *)
		SELECT `+signerColumns+` FROM s JOIN projects p ON p.id = s."projectId"`, args)
	if err != nil {
		return nil, dbErr(op, err)
	}
	row, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[signerRow])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // nothing matched, see Store
	}
	if err != nil {
		return nil, dbErr(op, err)
	}
	return row.model(), nil
}

func (s *postgres) UpdateSettings(ctx context.Context, signer *models.Signer) (*models.Signer, error) {
	rec := signer.Record()
	return s.returning(ctx, "UpdateSettings", `
		UPDATE pki_signers SET name = @name, description = @description,
			"certificateRenewBeforeDays" = @renewBeforeDays, "updatedAt" = NOW()
		WHERE id = @id`, pgx.NamedArgs{
		"id": rec.ID, "name": rec.Name, "description": rec.Description, "renewBeforeDays": rec.CertificateRenewBeforeDays,
	})
}

func (s *postgres) UpdateStatusUnlessRevoked(ctx context.Context, signer *models.Signer) (*models.Signer, error) {
	rec := signer.Record()
	return s.returning(ctx, "UpdateStatusUnlessRevoked", `
		UPDATE pki_signers SET status = @status, "updatedAt" = NOW()
		WHERE id = @id AND status NOT IN ('revoked', 'revocation_pending')`,
		pgx.NamedArgs{"id": rec.ID, "status": string(rec.Status)})
}

const operationSelect = `
	SELECT o.id, o."signerId", o."projectId", o.status, o."signingAlgorithm", o."dataHash", o."actorType",
		o."actorId", o."actorName", o."approvalGrantId", o."clientMetadata", o."errorMessage", o."createdAt",
		u.email AS "userEmail", u.username AS "userUsername", u."firstName" AS "userFirstName",
		u."lastName" AS "userLastName", i.name AS "identityName", m.id AS "membershipId"
	FROM pki_signing_operations o
	LEFT JOIN users u ON o."actorId" = u.id AND o."actorType" = 'user'
	LEFT JOIN identities i ON o."actorId" = i.id AND o."actorType" = 'identity'
	LEFT JOIN memberships m ON m."actorUserId" = u.id AND m."scopeProjectId" = o."projectId" AND m.scope = 'project'`

type operationRow struct {
	ID               uuid.UUID  `db:"id"`
	SignerID         uuid.UUID  `db:"signerId"`
	ProjectID        string     `db:"projectId"`
	Status           string     `db:"status"`
	SigningAlgorithm string     `db:"signingAlgorithm"`
	DataHash         string     `db:"dataHash"`
	ActorType        string     `db:"actorType"`
	ActorID          uuid.UUID  `db:"actorId"`
	ActorName        *string    `db:"actorName"`
	ApprovalGrantID  *uuid.UUID `db:"approvalGrantId"`
	ClientMetadata   []byte     `db:"clientMetadata"`
	ErrorMessage     *string    `db:"errorMessage"`
	CreatedAt        time.Time  `db:"createdAt"`
	UserEmail        *string    `db:"userEmail"`
	UserUsername     *string    `db:"userUsername"`
	UserFirstName    *string    `db:"userFirstName"`
	UserLastName     *string    `db:"userLastName"`
	IdentityName     *string    `db:"identityName"`
	MembershipID     *uuid.UUID `db:"membershipId"`
}

func (r *operationRow) model() models.Operation {
	return models.Operation{
		ID: r.ID, SignerID: r.SignerID, ProjectID: r.ProjectID, Status: models.OperationStatus(r.Status),
		SigningAlgorithm: r.SigningAlgorithm, DataHash: r.DataHash, ActorType: r.ActorType, ActorID: r.ActorID,
		ActorName: r.ActorName, ApprovalGrantID: r.ApprovalGrantID, ClientMetadata: r.ClientMetadata,
		ErrorMessage: r.ErrorMessage, CreatedAt: r.CreatedAt,
		Actor: models.OperationActor{
			UserEmail: r.UserEmail, UserUsername: r.UserUsername, UserFirstName: r.UserFirstName,
			UserLastName: r.UserLastName, IdentityName: r.IdentityName, ProjectMembershipID: r.MembershipID,
		},
	}
}

func (s *postgres) ListOperations(ctx context.Context, signerID uuid.UUID, q *OperationQuery) ([]models.Operation, error) {
	where := `o."signerId" = @signerId`
	args := pgx.NamedArgs{"signerId": signerID, "offset": q.Offset, "limit": q.Limit}
	if q.Status != nil {
		where += ` AND o.status = @status`
		args["status"] = string(*q.Status)
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, operationSelect+`
		WHERE `+where+` ORDER BY o."createdAt" DESC OFFSET @offset LIMIT @limit`, args)
	if err != nil {
		return nil, dbErr("ListOperations", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[operationRow])
	if err != nil {
		return nil, dbErr("ListOperations", err)
	}
	ops := make([]models.Operation, len(found))
	for i := range found {
		ops[i] = found[i].model()
	}
	return ops, nil
}

func (s *postgres) CountOperations(ctx context.Context, signerID uuid.UUID, status *models.OperationStatus) (int, error) {
	where := `"signerId" = @signerId`
	args := pgx.NamedArgs{"signerId": signerID}
	if status != nil {
		where += ` AND status = @status`
		args["status"] = string(*status)
	}
	var count int
	if err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `SELECT COUNT(*) FROM pki_signing_operations WHERE `+where, args).Scan(&count); err != nil {
		return 0, dbErr("CountOperations", err)
	}
	return count, nil
}

func (s *postgres) FindOperation(ctx context.Context, id uuid.UUID) (*models.Operation, error) {
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, operationSelect+` WHERE o.id = @id LIMIT 1`, pgx.NamedArgs{"id": id})
	if err != nil {
		return nil, dbErr("FindOperation", err)
	}
	row, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByName[operationRow])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil //nolint:nilnil // absent row is not an error, see Store
	}
	if err != nil {
		return nil, dbErr("FindOperation", err)
	}
	op := row.model()
	return &op, nil
}
