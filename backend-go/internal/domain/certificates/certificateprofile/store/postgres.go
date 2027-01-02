package store

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/certificates/certificateprofile/models"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type postgres struct {
	conn pgtx.Conn
}

func NewPostgres(conn pgtx.Conn) Store { return &postgres{conn: conn} }

func dbErr(op string, err error) error {
	return errutil.DatabaseErr("Failed to query certificate profiles").WithErrf("certificateprofile.%s: %w", op, err)
}

const profileColumns = `p.id, p."projectId", p."caId", p."certificatePolicyId", p.slug, p.description, p."enrollmentType",
	p."issuerType", p."estConfigId", p."apiConfigId", p."acmeConfigId", p."scepConfigId", p."externalConfigs", p.defaults,
	p."createdAt", p."updatedAt"`

type profileRow struct {
	rec            models.Record
	enrollmentType string
	issuerType     string
}

func (r *profileRow) targets() []any {
	return []any{
		&r.rec.ID, &r.rec.ProjectID, &r.rec.CAID, &r.rec.PolicyID, &r.rec.Slug, &r.rec.Description, &r.enrollmentType,
		&r.issuerType, &r.rec.ESTConfigID, &r.rec.APIConfigID, &r.rec.ACMEConfigID, &r.rec.SCEPConfigID,
		&r.rec.ExternalConfigs, &r.rec.Defaults, &r.rec.CreatedAt, &r.rec.UpdatedAt,
	}
}

func (r *profileRow) model() *models.Profile {
	r.rec.EnrollmentType = models.EnrollmentType(r.enrollmentType)
	r.rec.IssuerType = models.IssuerType(r.issuerType)
	return models.RestoreProfile(r.rec)
}

func (s *postgres) one(ctx context.Context, op string, row pgx.Row) (*models.Profile, error) {
	var r profileRow
	if err := row.Scan(r.targets()...); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, nil
		}
		return nil, dbErr(op, err)
	}
	return r.model(), nil
}

func (s *postgres) FindByID(ctx context.Context, id uuid.UUID) (*models.Profile, error) {
	return s.one(ctx, "FindByID", s.conn.Reader(pgtx.Replica).QueryRow(ctx,
		`SELECT `+profileColumns+` FROM pki_certificate_profiles p WHERE p.id = @id`, pgx.NamedArgs{"id": id}))
}

func (s *postgres) FindBySlug(ctx context.Context, projectID, slug string) (*models.Profile, error) {
	return s.one(ctx, "FindBySlug", s.conn.Reader(pgtx.Replica).QueryRow(ctx,
		`SELECT `+profileColumns+` FROM pki_certificate_profiles p WHERE p.slug = @slug AND p."projectId" = @projectId LIMIT 1`,
		pgx.NamedArgs{"slug": slug, "projectId": projectID}))
}

func (s *postgres) Delete(ctx context.Context, id uuid.UUID) (*models.Profile, error) {
	return s.one(ctx, "Delete", s.conn.Writer().QueryRow(ctx,
		`DELETE FROM pki_certificate_profiles p WHERE p.id = @id RETURNING `+profileColumns, pgx.NamedArgs{"id": id}))
}

const detailsSQL = `SELECT ` + profileColumns + `, pr."orgId",
	ca.id, ca."projectId", ca.status, ca.name, eca.id IS NOT NULL, eca.type,
	CASE WHEN eca.type = 'digicert' AND json_typeof(eca.configuration -> 'productNameId') = 'string'
		THEN eca.configuration ->> 'productNameId' END,
	ica."keyAlgorithm",
	pol.id, pol."projectId", pol.name, pol.description,
	est.id, est."disableBootstrapCaValidation", est."hashedPassphrase" IS NOT NULL, est."encryptedCaChain",
	api.id, api."autoRenew", api."renewBeforeDays",
	acme.id, acme."skipDnsOwnershipVerification", acme."skipEabBinding",
	scep.id, scep."raCertificate", scep."raCertExpiresAt", scep."includeCaCertInResponse", scep."allowCertBasedRenewal",
	scep."challengeType", scep."dynamicChallengeExpiryMinutes", scep."dynamicChallengeMaxPending"
FROM pki_certificate_profiles p
LEFT JOIN projects pr ON pr.id = p."projectId"
LEFT JOIN certificate_authorities ca ON ca.id = p."caId"
LEFT JOIN external_certificate_authorities eca ON eca."caId" = ca.id
LEFT JOIN internal_certificate_authorities ica ON ica."caId" = ca.id
LEFT JOIN pki_certificate_policies pol ON pol.id = p."certificatePolicyId"
LEFT JOIN pki_est_enrollment_configs est ON est.id = p."estConfigId"
LEFT JOIN pki_api_enrollment_configs api ON api.id = p."apiConfigId"
LEFT JOIN pki_acme_enrollment_configs acme ON acme.id = p."acmeConfigId"
LEFT JOIN pki_scep_enrollment_configs scep ON scep.id = p."scepConfigId"
`

func (s *postgres) FindDetails(ctx context.Context, id uuid.UUID) (*models.Details, error) {
	row := s.conn.Reader(pgtx.Replica).QueryRow(ctx, detailsSQL+`WHERE p.id = @id LIMIT 1`, pgx.NamedArgs{"id": id})
	d, err := scanDetails(row)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, dbErr("FindDetails", err)
	}
	return d, nil
}

func (s *postgres) List(ctx context.Context, f ListFilter) ([]*models.Details, error) {
	where := `WHERE p."projectId" = @projectId`
	args := pgx.NamedArgs{"projectId": f.ProjectID}
	if f.IDs != nil {
		where += ` AND p.id = ANY(@ids)`
		args["ids"] = f.IDs
	}
	if f.Search != "" {
		where += ` AND (p.slug ILIKE @search OR p.description ILIKE @search)`
		args["search"] = "%" + f.Search + "%"
	}
	if f.EnrollmentType != "" {
		where += ` AND p."enrollmentType" = @enrollmentType`
		args["enrollmentType"] = string(f.EnrollmentType)
	}
	if f.CAID != nil {
		where += ` AND p."caId" = @caId`
		args["caId"] = *f.CAID
	}
	if f.IssuerType != "" {
		where += ` AND p."issuerType" = @issuerType`
		args["issuerType"] = string(f.IssuerType)
	}
	rows, err := s.conn.Reader(pgtx.Replica).Query(ctx, detailsSQL+where+` ORDER BY p."createdAt" DESC`, args)
	if err != nil {
		return nil, dbErr("List", err)
	}
	defer rows.Close()
	var out []*models.Details
	for rows.Next() {
		d, err := scanDetails(rows)
		if err != nil {
			return nil, dbErr("List", err)
		}
		out = append(out, d)
	}
	if err := rows.Err(); err != nil {
		return nil, dbErr("List", err)
	}
	return out, nil
}

func scanDetails(row pgx.Row) (*models.Details, error) {
	var (
		r                                         profileRow
		orgID                                     *uuid.UUID
		caID                                      *uuid.UUID
		caProjectID, caStatus, caName             *string
		isExternal                                bool
		externalType, productNameID, keyAlgorithm *string
		polID                                     *uuid.UUID
		polProjectID, polName, polDescription     *string
		estID                                     *uuid.UUID
		estDisableValidation                      *bool
		estHasPassphrase                          bool
		estCAChain                                []byte
		apiID                                     *uuid.UUID
		apiAutoRenew                              *bool
		apiRenewBefore                            *int
		acmeID                                    *uuid.UUID
		acmeSkipDNS, acmeSkipEAB                  *bool
		scepID                                    *uuid.UUID
		scepRACert                                *string
		scepRAExpires                             *time.Time
		scepIncludeCA, scepAllowRenewal           *bool
		scepChallenge                             *string
		scepExpiryMinutes, scepMaxPending         *int
	)
	targets := append(r.targets(), &orgID,
		&caID, &caProjectID, &caStatus, &caName, &isExternal, &externalType, &productNameID, &keyAlgorithm,
		&polID, &polProjectID, &polName, &polDescription,
		&estID, &estDisableValidation, &estHasPassphrase, &estCAChain,
		&apiID, &apiAutoRenew, &apiRenewBefore,
		&acmeID, &acmeSkipDNS, &acmeSkipEAB,
		&scepID, &scepRACert, &scepRAExpires, &scepIncludeCA, &scepAllowRenewal, &scepChallenge, &scepExpiryMinutes, &scepMaxPending,
	)
	if err := row.Scan(targets...); err != nil {
		return nil, err
	}

	d := &models.Details{Profile: r.model()}
	if orgID != nil {
		d.OrgID = *orgID
	}
	if caID != nil {
		d.CA = &models.CA{
			ID: *caID, ProjectID: deref(caProjectID), Status: deref(caStatus), Name: deref(caName),
			IsExternal: isExternal, ExternalType: externalType, ProductNameID: productNameID, KeyAlgorithm: keyAlgorithm,
		}
	}
	if polID != nil && polProjectID != nil && polName != nil {
		d.Policy = &models.PolicySummary{ID: *polID, ProjectID: *polProjectID, Name: *polName, Description: polDescription}
	}
	// A profile whose EST config has no passphrase is shown without it, as the TS DAL does.
	if estID != nil && estHasPassphrase {
		d.EST = &models.ESTConfig{ID: *estID, DisableBootstrapCAValidation: isTrue(estDisableValidation), EncryptedCAChain: estCAChain}
	}
	if apiID != nil {
		d.API = &models.APIConfig{ID: *apiID, AutoRenew: isTrue(apiAutoRenew), RenewBeforeDays: apiRenewBefore}
	}
	if acmeID != nil {
		d.ACME = &models.ACMEConfig{ID: *acmeID, SkipDNSOwnershipVerification: isTrue(acmeSkipDNS), SkipEABBinding: isTrue(acmeSkipEAB)}
	}
	if scepID != nil {
		d.SCEP = &models.SCEPConfig{
			ID: *scepID, RACertificatePEM: deref(scepRACert), IncludeCACertInResponse: scepIncludeCA == nil || *scepIncludeCA,
			AllowCertBasedRenewal: scepAllowRenewal == nil || *scepAllowRenewal, ChallengeType: models.SCEPChallengeType(deref(scepChallenge)),
			DynamicChallengeExpiryMinutes: scepExpiryMinutes, DynamicChallengeMaxPending: scepMaxPending,
		}
		if scepRAExpires != nil {
			d.SCEP.RACertExpiresAt = *scepRAExpires
		}
	}
	return d, nil
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

func isTrue(b *bool) bool { return b != nil && *b }
