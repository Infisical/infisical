package store

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/infisical/api/internal/domain/certificates/pkiapplication/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

var enrollmentColumns = map[string]string{
	models.EnrollmentMethodAPI:  `"apiConfigId"`,
	models.EnrollmentMethodEST:  `"estConfigId"`,
	models.EnrollmentMethodACME: `"acmeConfigId"`,
	models.EnrollmentMethodSCEP: `"scepConfigId"`,
}

var enrollmentTables = map[string]string{
	models.EnrollmentMethodAPI:  "pki_api_enrollment_configs",
	models.EnrollmentMethodEST:  "pki_est_enrollment_configs",
	models.EnrollmentMethodACME: "pki_acme_enrollment_configs",
	models.EnrollmentMethodSCEP: "pki_scep_enrollment_configs",
}

func enrollmentName(method string, names map[string]string) (string, error) {
	name, ok := names[method]
	if !ok {
		return "", fmt.Errorf("unknown enrollment method %q", method)
	}
	return name, nil
}

func (s *postgres) FindProfileLink(ctx context.Context, applicationID, profileID uuid.UUID) (*models.Profile, error) {
	rows, err := s.conn.Reader(pgtx.Primary).Query(ctx, `
		SELECT ap.id, ap."applicationId", ap."profileId", p.slug AS "profileSlug", p.description AS "profileDescription",
			ap."estConfigId", ap."apiConfigId", ap."acmeConfigId", ap."scepConfigId", ap."microsoftAutoenrollmentConfigId",
			ap."createdAt", ap."updatedAt"
		FROM pki_application_profiles ap
		JOIN pki_certificate_profiles p ON p.id = ap."profileId"
		WHERE ap."applicationId" = @applicationId AND ap."profileId" = @profileId`,
		pgx.NamedArgs{"applicationId": applicationID, "profileId": profileID})
	if err != nil {
		return nil, dbErr("pkiapplication.FindProfileLink", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[profileRow])
	if err != nil {
		return nil, dbErr("pkiapplication.FindProfileLink", err)
	}
	if len(found) == 0 {
		return nil, nil
	}
	link := models.Profile(found[0])
	return &link, nil
}

func (s *postgres) ProfileCAType(ctx context.Context, profileID uuid.UUID) (models.CAType, error) {
	var caType *string
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `
		SELECT ec.type FROM pki_certificate_profiles p
		LEFT JOIN external_certificate_authorities ec ON ec."caId" = p."caId"
		WHERE p.id = @profileId`, pgx.NamedArgs{"profileId": profileID}).Scan(&caType)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return "", dbErr("pkiapplication.ProfileCAType", err)
	}
	if caType == nil {
		return "internal", nil
	}
	return models.CAType(*caType), nil
}

func (s *postgres) SetProfileEnrollment(ctx context.Context, linkID uuid.UUID, method string, configID *uuid.UUID) error {
	column, err := enrollmentName(method, enrollmentColumns)
	if err != nil {
		return dbErr("pkiapplication.SetProfileEnrollment", err)
	}
	_, err = s.conn.Writer().Exec(ctx, `UPDATE pki_application_profiles SET `+column+` = @configId, "updatedAt" = now() WHERE id = @id`,
		pgx.NamedArgs{"id": linkID, "configId": configID})
	if err != nil {
		return dbErr("pkiapplication.SetProfileEnrollment", err)
	}
	return nil
}

func (s *postgres) DeleteEnrollment(ctx context.Context, method string, configID uuid.UUID) error {
	table, err := enrollmentName(method, enrollmentTables)
	if err != nil {
		return dbErr("pkiapplication.DeleteEnrollment", err)
	}
	if _, err := s.conn.Writer().Exec(ctx, `DELETE FROM `+table+` WHERE id = @id`, pgx.NamedArgs{"id": configID}); err != nil {
		return dbErr("pkiapplication.DeleteEnrollment", err)
	}
	return nil
}

func (s *postgres) insertID(ctx context.Context, op, query string, args pgx.NamedArgs) (uuid.UUID, error) {
	var id uuid.UUID
	if err := s.conn.Writer().QueryRow(ctx, query, args).Scan(&id); err != nil {
		return uuid.Nil, dbErr(op, err)
	}
	return id, nil
}

func (s *postgres) exec(ctx context.Context, op, query string, args pgx.NamedArgs) error {
	if _, err := s.conn.Writer().Exec(ctx, query, args); err != nil {
		return dbErr(op, err)
	}
	return nil
}

// FindAPIEnrollment reads the primary: it reads back a config just saved.
func (s *postgres) FindAPIEnrollment(ctx context.Context, id uuid.UUID) (*models.APIEnrollment, error) {
	var e models.APIEnrollment
	var autoRenew *bool
	err := s.conn.Reader(pgtx.Primary).QueryRow(ctx, `SELECT id, "autoRenew", "renewBeforeDays" FROM pki_api_enrollment_configs WHERE id = @id`,
		pgx.NamedArgs{"id": id}).Scan(&e.ID, &autoRenew, &e.RenewBeforeDays)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, dbErr("pkiapplication.FindAPIEnrollment", err)
	}
	e.AutoRenew = autoRenew != nil && *autoRenew
	return &e, nil
}

func (s *postgres) CreateAPIEnrollment(ctx context.Context, linkID uuid.UUID, e models.APIEnrollment) (uuid.UUID, error) {
	return s.insertID(ctx, "pkiapplication.CreateAPIEnrollment", `
		INSERT INTO pki_api_enrollment_configs ("autoRenew", "renewBeforeDays", "applicationProfileId")
		VALUES (@autoRenew, @renewBeforeDays, @linkId) RETURNING id`,
		pgx.NamedArgs{"autoRenew": e.AutoRenew, "renewBeforeDays": e.RenewBeforeDays, "linkId": linkID})
}

func (s *postgres) UpdateAPIEnrollment(ctx context.Context, e models.APIEnrollment) error {
	return s.exec(ctx, "pkiapplication.UpdateAPIEnrollment", `
		UPDATE pki_api_enrollment_configs SET "autoRenew" = @autoRenew, "renewBeforeDays" = @renewBeforeDays, "updatedAt" = now()
		WHERE id = @id`, pgx.NamedArgs{"id": e.ID, "autoRenew": e.AutoRenew, "renewBeforeDays": e.RenewBeforeDays})
}

func (s *postgres) CreateESTEnrollment(ctx context.Context, linkID uuid.UUID, e models.ESTEnrollment) (uuid.UUID, error) {
	return s.insertID(ctx, "pkiapplication.CreateESTEnrollment", `
		INSERT INTO pki_est_enrollment_configs ("disableBootstrapCaValidation", "hashedPassphrase", "encryptedCaChain", "applicationProfileId")
		VALUES (@disable, @hashed, @caChain, @linkId) RETURNING id`,
		pgx.NamedArgs{"disable": e.DisableBootstrapCAValidation, "hashed": e.HashedPassphrase, "caChain": e.EncryptedCAChain, "linkId": linkID})
}

func (s *postgres) UpdateESTEnrollment(ctx context.Context, e models.ESTEnrollment) error {
	return s.exec(ctx, "pkiapplication.UpdateESTEnrollment", `
		UPDATE pki_est_enrollment_configs SET "disableBootstrapCaValidation" = @disable, "hashedPassphrase" = @hashed,
			"encryptedCaChain" = CASE WHEN @keepChain THEN "encryptedCaChain" ELSE @caChain END, "updatedAt" = now()
		WHERE id = @id`,
		pgx.NamedArgs{"id": e.ID, "disable": e.DisableBootstrapCAValidation, "hashed": e.HashedPassphrase, "keepChain": e.KeepCAChain, "caChain": e.EncryptedCAChain})
}

func (s *postgres) FindACMEEnrollment(ctx context.Context, id uuid.UUID) (*models.ACMEEnrollment, error) {
	var e models.ACMEEnrollment
	err := s.conn.Reader(pgtx.Replica).QueryRow(ctx, `
		SELECT id, "skipDnsOwnershipVerification", "skipEabBinding", "encryptedEabSecret" FROM pki_acme_enrollment_configs WHERE id = @id`,
		pgx.NamedArgs{"id": id}).Scan(&e.ID, &e.SkipDNSOwnershipVerification, &e.SkipEabBinding, &e.EncryptedEabSecret)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, dbErr("pkiapplication.FindACMEEnrollment", err)
	}
	return &e, nil
}

func (s *postgres) CreateACMEEnrollment(ctx context.Context, linkID uuid.UUID, e models.ACMEEnrollment) (uuid.UUID, error) {
	return s.insertID(ctx, "pkiapplication.CreateACMEEnrollment", `
		INSERT INTO pki_acme_enrollment_configs ("skipDnsOwnershipVerification", "skipEabBinding", "encryptedEabSecret", "applicationProfileId")
		VALUES (@skipDns, @skipEab, @secret, @linkId) RETURNING id`,
		pgx.NamedArgs{"skipDns": e.SkipDNSOwnershipVerification, "skipEab": e.SkipEabBinding, "secret": e.EncryptedEabSecret, "linkId": linkID})
}

func (s *postgres) UpdateACMEEnrollment(ctx context.Context, e models.ACMEEnrollment) error {
	return s.exec(ctx, "pkiapplication.UpdateACMEEnrollment", `
		UPDATE pki_acme_enrollment_configs SET "skipDnsOwnershipVerification" = @skipDns, "skipEabBinding" = @skipEab, "updatedAt" = now()
		WHERE id = @id`, pgx.NamedArgs{"id": e.ID, "skipDns": e.SkipDNSOwnershipVerification, "skipEab": e.SkipEabBinding})
}

func (s *postgres) SetACMEEabSecret(ctx context.Context, id uuid.UUID, encryptedEabSecret []byte) error {
	return s.exec(ctx, "pkiapplication.SetACMEEabSecret", `
		UPDATE pki_acme_enrollment_configs SET "encryptedEabSecret" = @secret, "updatedAt" = now() WHERE id = @id`,
		pgx.NamedArgs{"id": id, "secret": encryptedEabSecret})
}

type scepRow struct {
	ID                            uuid.UUID  `db:"id"`
	ChallengeType                 string     `db:"challengeType"`
	HashedChallengePassword       *string    `db:"hashedChallengePassword"`
	IncludeCACertInResponse       bool       `db:"includeCaCertInResponse"`
	AllowCertBasedRenewal         bool       `db:"allowCertBasedRenewal"`
	SignRAWithCA                  bool       `db:"signRaWithCa"`
	DynamicChallengeExpiryMinutes *int       `db:"dynamicChallengeExpiryMinutes"`
	DynamicChallengeMaxPending    *int       `db:"dynamicChallengeMaxPending"`
	ValidationConnectionID        *uuid.UUID `db:"validationConnectionId"`
	RACertificate                 string     `db:"raCertificate"`
	RACertExpiresAt               time.Time  `db:"raCertExpiresAt"`
	EncryptedRAPrivateKey         []byte     `db:"encryptedRaPrivateKey"`
}

func (s *postgres) FindSCEPEnrollment(ctx context.Context, id uuid.UUID) (*models.SCEPEnrollment, error) {
	rows, err := s.conn.Reader(pgtx.Primary).Query(ctx, `
		SELECT id, "challengeType", "hashedChallengePassword", "includeCaCertInResponse", "allowCertBasedRenewal",
			"signRaWithCa", "dynamicChallengeExpiryMinutes", "dynamicChallengeMaxPending", "validationConnectionId",
			"raCertificate", "raCertExpiresAt", "encryptedRaPrivateKey"
		FROM pki_scep_enrollment_configs WHERE id = @id`, pgx.NamedArgs{"id": id})
	if err != nil {
		return nil, dbErr("pkiapplication.FindSCEPEnrollment", err)
	}
	found, err := pgx.CollectRows(rows, pgx.RowToStructByName[scepRow])
	if err != nil {
		return nil, dbErr("pkiapplication.FindSCEPEnrollment", err)
	}
	if len(found) == 0 {
		return nil, nil
	}
	r := found[0]
	return &models.SCEPEnrollment{
		ID: r.ID, ChallengeType: models.ScepChallengeType(r.ChallengeType), HashedChallengePassword: r.HashedChallengePassword,
		IncludeCACertInResponse: r.IncludeCACertInResponse, AllowCertBasedRenewal: r.AllowCertBasedRenewal, SignRAWithCA: r.SignRAWithCA,
		DynamicChallengeExpiryMinutes: r.DynamicChallengeExpiryMinutes, DynamicChallengeMaxPending: r.DynamicChallengeMaxPending,
		ValidationConnectionID: r.ValidationConnectionID, RACertificate: r.RACertificate, RACertExpiresAt: r.RACertExpiresAt,
		EncryptedRAPrivateKey: r.EncryptedRAPrivateKey,
	}, nil
}

func scepArgs(e models.SCEPEnrollment) pgx.NamedArgs {
	return pgx.NamedArgs{
		"id": e.ID, "challengeType": string(e.ChallengeType), "hashed": e.HashedChallengePassword,
		"includeCaCert": e.IncludeCACertInResponse, "certRenewal": e.AllowCertBasedRenewal, "signRa": e.SignRAWithCA,
		"expiry": e.DynamicChallengeExpiryMinutes, "maxPending": e.DynamicChallengeMaxPending, "connectionId": e.ValidationConnectionID,
	}
}

func (s *postgres) CreateSCEPEnrollment(ctx context.Context, linkID uuid.UUID, e models.SCEPEnrollment) (uuid.UUID, error) {
	args := scepArgs(e)
	args["linkId"], args["raCert"], args["raExpiresAt"], args["raKey"] = linkID, e.RACertificate, e.RACertExpiresAt, e.EncryptedRAPrivateKey
	return s.insertID(ctx, "pkiapplication.CreateSCEPEnrollment", `
		INSERT INTO pki_scep_enrollment_configs ("encryptedRaPrivateKey", "raCertificate", "raCertExpiresAt", "hashedChallengePassword",
			"challengeType", "includeCaCertInResponse", "allowCertBasedRenewal", "signRaWithCa", "dynamicChallengeExpiryMinutes",
			"dynamicChallengeMaxPending", "validationConnectionId", "applicationProfileId")
		VALUES (@raKey, @raCert, @raExpiresAt, @hashed, @challengeType, @includeCaCert, @certRenewal, @signRa, @expiry,
			@maxPending, @connectionId, @linkId) RETURNING id`, args)
}

func (s *postgres) UpdateSCEPEnrollment(ctx context.Context, e models.SCEPEnrollment) error {
	return s.exec(ctx, "pkiapplication.UpdateSCEPEnrollment", `
		UPDATE pki_scep_enrollment_configs SET "hashedChallengePassword" = @hashed, "challengeType" = @challengeType,
			"includeCaCertInResponse" = @includeCaCert, "allowCertBasedRenewal" = @certRenewal, "signRaWithCa" = @signRa,
			"dynamicChallengeExpiryMinutes" = @expiry, "dynamicChallengeMaxPending" = @maxPending,
			"validationConnectionId" = @connectionId, "updatedAt" = now()
		WHERE id = @id`, scepArgs(e))
}
